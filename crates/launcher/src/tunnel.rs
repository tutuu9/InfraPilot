//! Keeps one SSH connection per server open, so that its agent can reach the control plane on this computer.

use std::{
    process::{Child, Stdio},
    sync::{
        Arc, Mutex, PoisonError,
        atomic::{AtomicBool, Ordering},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use crate::remote::Target;

/// Where the agent finds the control plane on its server. Bound to loopback there.
pub const REMOTE_PORT: u16 = 18_470;

pub struct Tunnel {
    stop: Arc<AtomicBool>,
    state: Arc<Mutex<String>>,
    worker: Option<JoinHandle<()>>,
}

fn set(state: &Mutex<String>, text: impl Into<String>) {
    *state.lock().unwrap_or_else(PoisonError::into_inner) = text.into();
}

impl Tunnel {
    pub fn open(target: &Target, agent_port: u16) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let state = Arc::new(Mutex::new("connecting".to_owned()));
        let worker = {
            let (stop, state, target) = (stop.clone(), state.clone(), target.clone());
            thread::spawn(move || keep_open(&target, agent_port, &stop, &state))
        };
        Self {
            stop,
            state,
            worker: Some(worker),
        }
    }

    pub fn state(&self) -> String {
        self.state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    pub fn wait_until_open(&self, limit: Duration) -> anyhow::Result<()> {
        let deadline = Instant::now() + limit;
        while self.state() != "connected" {
            anyhow::ensure!(
                Instant::now() < deadline,
                "the SSH tunnel is not open: {}",
                self.state()
            );
            thread::sleep(Duration::from_millis(200));
        }
        Ok(())
    }
}

impl Drop for Tunnel {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(worker) = self.worker.take() {
            worker.join().ok();
        }
    }
}

fn keep_open(target: &Target, agent_port: u16, stop: &AtomicBool, state: &Mutex<String>) {
    let mut pause = 2;
    while !stop.load(Ordering::Relaxed) {
        let started = Instant::now();
        let child = target
            .ssh()
            .args(["-N", "-T", "-o", "ExitOnForwardFailure=yes"])
            .args(["-o", "ServerAliveInterval=15"])
            .args(["-o", "ServerAliveCountMax=3"])
            .arg("-R")
            .arg(format!("127.0.0.1:{REMOTE_PORT}:127.0.0.1:{agent_port}"))
            .arg(target.login())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn();
        let reason = match child {
            Ok(child) => watch(child, started, stop, state),
            Err(error) => error.to_string(),
        };
        if stop.load(Ordering::Relaxed) {
            return;
        }
        pause = if started.elapsed() > Duration::from_secs(60) {
            2
        } else {
            (pause * 2).min(60)
        };
        set(state, format!("not connected, trying again ({reason})"));
        let until = Instant::now() + Duration::from_secs(pause);
        while Instant::now() < until && !stop.load(Ordering::Relaxed) {
            thread::sleep(Duration::from_millis(200));
        }
    }
}

/// Returns why the connection ended.
fn watch(mut child: Child, started: Instant, stop: &AtomicBool, state: &Mutex<String>) -> String {
    loop {
        if stop.load(Ordering::Relaxed) {
            child.kill().ok();
            child.wait().ok();
            return String::new();
        }
        match child.try_wait() {
            Ok(None) => {}
            _ => break,
        }
        // With ExitOnForwardFailure, ssh is gone by now if it could not sign in or open the port.
        if started.elapsed() > Duration::from_secs(8) {
            set(state, "connected");
        }
        thread::sleep(Duration::from_millis(200));
    }
    let mut text = String::new();
    if let Some(mut stderr) = child.stderr.take() {
        std::io::Read::read_to_string(&mut stderr, &mut text).ok();
    }
    last_line(&text)
}

pub fn last_line(text: &str) -> String {
    text.lines()
        .map(str::trim)
        .rfind(|line| !line.is_empty())
        .unwrap_or("ssh ended without a message")
        .to_owned()
}
