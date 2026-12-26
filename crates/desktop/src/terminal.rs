//! Terminals: the system's own ssh behind a pseudo console, shown by the window.

use std::{
    collections::HashMap,
    io::{Read, Write},
    sync::{
        Arc, Condvar, Mutex, PoisonError,
        mpsc::{self, Sender},
    },
    thread,
    time::Duration,
};

use anyhow::Context;
use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde::Deserialize;
use tauri::ipc::{Channel, InvokeResponseBody};

use crate::ssh::{Target, program};

/// Output the window has not drawn yet. Beyond this the server has to wait, so a flood cannot freeze it.
const MAX_WAITING: usize = 1 << 20;

/// What runs in the terminal. The window can only choose from these, not send a command of its own.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Purpose {
    Shell,
    Logs { container: String },
    Inside { container: String },
}

impl Purpose {
    fn command(&self, docker: &str) -> anyhow::Result<Option<String>> {
        let safe = |name: &str| -> anyhow::Result<String> {
            // Names come from the server and become part of a command there.
            let known = name.starts_with(|c: char| c.is_ascii_alphanumeric())
                && name
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || "_.-".contains(c));
            anyhow::ensure!(known, "this is not the name of a container");
            Ok(name.to_owned())
        };
        Ok(match self {
            Self::Shell => None,
            Self::Logs { container } => Some(format!(
                "{docker} logs --follow --tail 200 {}",
                safe(container)?
            )),
            Self::Inside { container } => {
                Some(format!("{docker} exec -it {} sh", safe(container)?))
            }
        })
    }
}

#[derive(Default)]
struct Flow {
    waiting: Mutex<(usize, bool)>,
    drawn: Condvar,
}

impl Flow {
    fn sent(&self, bytes: usize) {
        let mut state = self.waiting.lock().unwrap_or_else(PoisonError::into_inner);
        state.0 += bytes;
        while state.0 > MAX_WAITING && !state.1 {
            state = self
                .drawn
                .wait(state)
                .unwrap_or_else(PoisonError::into_inner);
        }
    }
    fn drawn(&self, bytes: usize) {
        let mut state = self.waiting.lock().unwrap_or_else(PoisonError::into_inner);
        state.0 = state.0.saturating_sub(bytes);
        self.drawn.notify_all();
    }
    fn close(&self) {
        let mut state = self.waiting.lock().unwrap_or_else(PoisonError::into_inner);
        state.1 = true;
        self.drawn.notify_all();
    }
}

struct Terminal {
    master: Box<dyn MasterPty + Send>,
    /// Keys on their way to the server, in the order they were typed.
    keys: Sender<String>,
    killer: Box<dyn ChildKiller + Send + Sync>,
    flow: Arc<Flow>,
}

#[derive(Default, Clone)]
pub struct Terminals(Arc<Mutex<HashMap<String, Terminal>>>);

const fn size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        rows: if rows == 0 { 1 } else { rows },
        cols: if cols == 0 { 1 } else { cols },
        pixel_width: 0,
        pixel_height: 0,
    }
}

impl Terminals {
    fn with<T>(&self, id: &str, act: impl FnOnce(&mut Terminal) -> T) -> Option<T> {
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get_mut(id)
            .map(act)
    }

    pub fn count(&self) -> usize {
        self.0.lock().unwrap_or_else(PoisonError::into_inner).len()
    }

    /// Output goes to `window` as bytes; the end is announced with the exit code as JSON.
    pub fn open(
        &self,
        id: String,
        target: &Target,
        docker: &str,
        purpose: &Purpose,
        (cols, rows): (u16, u16),
        window: Channel<InvokeResponseBody>,
    ) -> anyhow::Result<()> {
        let mut command = CommandBuilder::new(program("ssh"));
        // Unlike everywhere else ssh may ask here: a person sits in front of it.
        command.args(target.options());
        command.args([
            "-o",
            "ConnectTimeout=20",
            "-o",
            "ServerAliveInterval=30",
            "-t",
        ]);
        command.arg(&target.login);
        if let Some(remote) = purpose.command(docker)? {
            command.arg(remote);
        }
        command.env("TERM", "xterm-256color");
        if let Some(home) = std::env::home_dir() {
            command.cwd(home);
        }

        let pair = native_pty_system().openpty(size(cols, rows))?;
        let mut child = pair
            .slave
            .spawn_command(command)
            .context("cannot run ssh")?;
        drop(pair.slave);
        let mut reader = pair.master.try_clone_reader()?;
        let flow = Arc::new(Flow::default());
        let mut writer = pair.master.take_writer()?;
        let (keys, typed) = mpsc::channel::<String>();
        // A thread of its own: a server that does not read must not hold up the window.
        thread::spawn(move || {
            for text in typed {
                if writer.write_all(text.as_bytes()).is_err() || writer.flush().is_err() {
                    break;
                }
            }
        });
        let terminal = Terminal {
            keys,
            master: pair.master,
            killer: child.clone_killer(),
            flow: flow.clone(),
        };
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(id.clone(), terminal);

        let output = window.clone();
        let reading = thread::spawn(move || {
            let mut buffer = [0; 16 * 1024];
            while let Ok(read @ 1..) = reader.read(&mut buffer) {
                let bytes = InvokeResponseBody::Raw(buffer[..read].to_vec());
                if output.send(bytes).is_err() {
                    break;
                }
                flow.sent(read);
            }
        });
        let terminals = self.clone();
        thread::spawn(move || {
            let code = child.wait().map_or(1, |status| status.exit_code());
            // The last output is still on its way; the console only reports its end once it is closed.
            thread::sleep(Duration::from_millis(150));
            let ended = terminals
                .0
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .remove(&id);
            drop(ended);
            reading.join().ok();
            window
                .send(InvokeResponseBody::Json(format!("{{\"code\":{code}}}")))
                .ok();
        });
        Ok(())
    }

    pub fn write(&self, id: &str, text: String) {
        self.with(id, |terminal| terminal.keys.send(text).ok());
    }

    pub fn drawn(&self, id: &str, bytes: usize) {
        self.with(id, |terminal| terminal.flow.drawn(bytes));
    }

    pub fn resize(&self, id: &str, cols: u16, rows: u16) -> anyhow::Result<()> {
        self.with(id, |terminal| terminal.master.resize(size(cols, rows)))
            .unwrap_or(Ok(()))
    }

    pub fn close(&self, id: &str) {
        self.with(id, |terminal| {
            terminal.flow.close();
            terminal.killer.kill().ok();
        });
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn a_container_name_cannot_carry_a_command() {
        let logs = |name: &str| Purpose::Logs {
            container: name.into(),
        };
        assert_eq!(
            logs("feloza-api-1")
                .command("sudo -n docker")
                .unwrap()
                .unwrap(),
            "sudo -n docker logs --follow --tail 200 feloza-api-1"
        );
        for bad in ["", "-f", "a;reboot", "a b", "$(id)", "a\nb", "`id`"] {
            assert!(logs(bad).command("docker").is_err(), "{bad}");
        }
        assert_eq!(Purpose::Shell.command("docker").unwrap(), None);
    }

    #[test]
    fn a_flood_waits_until_it_is_drawn_or_the_terminal_closes() {
        for release in [Flow::close, |flow: &Flow| flow.drawn(MAX_WAITING)] {
            let flow = Arc::new(Flow::default());
            let sender = {
                let flow = flow.clone();
                thread::spawn(move || flow.sent(MAX_WAITING + 1))
            };
            thread::sleep(Duration::from_millis(50));
            assert!(!sender.is_finished());
            release(&flow);
            sender.join().unwrap();
        }
    }
}
