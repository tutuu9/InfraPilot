//! The window: what it can ask for, the tray icon and the way the program ends.

use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{
        Arc, Mutex, MutexGuard, PoisonError,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
    time::Duration,
};

use anyhow::Context;
use serde::Serialize;
use serde_json::{Value, json};
use tauri::{
    AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent,
    ipc::{Channel, InvokeResponseBody},
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    webview::Cookie,
};

use crate::{
    agent::{self, Found},
    alerts::{self, Alert, Watch},
    api::Api,
    control::{Control, Runner},
    history::{self, Entry, History, Remote},
    notify,
    servers::{self, Server},
    ssh::{self, HostKeys, SignIn, Target},
    terminal::{Purpose, Terminals},
    tunnel::Tunnel,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Phase {
    Off,
    Starting,
    On,
    Stopping,
    Failed,
}

struct Desktop {
    control: Control,
    api: Api,
    /// An unreadable list is shown as an error and never overwritten.
    servers: Mutex<Result<Vec<Server>, String>>,
    /// The same goes for the commands of the terminals.
    history: Mutex<Result<History, String>>,
    tunnels: Mutex<HashMap<String, Tunnel>>,
    monitoring: Mutex<(Phase, String)>,
    runner: Mutex<Option<Runner>>,
    /// The password was changed in the dashboard. It is asked for instead of being tried again and again.
    needs_password: AtomicBool,
    /// Servers on which something is being installed or removed.
    busy: Mutex<HashSet<String>>,
    seen_keys: Mutex<HashMap<String, HostKeys>>,
    terminals: Terminals,
}

type Shared = Arc<Desktop>;
type Answer<T> = Result<T, String>;

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Runs slow work, like everything that uses ssh or docker, away from the threads that serve the window.
async fn work<T: Send + 'static>(
    desktop: State<'_, Shared>,
    act: impl FnOnce(&Shared) -> anyhow::Result<T> + Send + 'static,
) -> Answer<T> {
    let desktop = desktop.inner().clone();
    tauri::async_runtime::spawn_blocking(move || act(&desktop))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| format!("{error:#}"))
}

struct Busy<'a>(&'a Desktop, String);

impl Drop for Busy<'_> {
    fn drop(&mut self) {
        lock(&self.0.busy).remove(&self.1);
    }
}

impl Desktop {
    fn servers(&self) -> anyhow::Result<Vec<Server>> {
        lock(&self.servers).clone().map_err(anyhow::Error::msg)
    }

    fn server(&self, id: &str) -> anyhow::Result<Server> {
        self.servers()?
            .into_iter()
            .find(|server| server.id == id)
            .context("this server is not in the list any more")
    }

    fn change(
        &self,
        act: impl FnOnce(&mut Vec<Server>) -> anyhow::Result<()>,
    ) -> anyhow::Result<()> {
        let mut list = lock(&self.servers);
        let mut next = list.clone().map_err(anyhow::Error::msg)?;
        act(&mut next)?;
        servers::save(self.control.dir(), &next)?;
        *list = Ok(next);
        Ok(())
    }

    fn change_one(&self, id: &str, act: impl FnOnce(&mut Server)) -> anyhow::Result<()> {
        self.change(|servers| {
            act(servers
                .iter_mut()
                .find(|server| server.id == id)
                .context("this server is not in the list any more")?);
            Ok(())
        })
    }

    fn change_history<T>(&self, act: impl FnOnce(&mut History) -> T) -> anyhow::Result<T> {
        let mut history = lock(&self.history);
        let mut next = history.clone().map_err(anyhow::Error::msg)?;
        let result = act(&mut next);
        if history.as_ref() != Ok(&next) {
            next.save(self.control.dir())?;
            *history = Ok(next);
        }
        Ok(result)
    }

    fn reserve(&self, id: &str) -> anyhow::Result<Busy<'_>> {
        anyhow::ensure!(
            lock(&self.busy).insert(id.to_owned()),
            "something is already being changed on this server"
        );
        Ok(Busy(self, id.to_owned()))
    }

    fn phase(&self) -> Phase {
        lock(&self.monitoring).0
    }

    fn set_phase(&self, phase: Phase, detail: impl Into<String>) {
        *lock(&self.monitoring) = (phase, detail.into());
    }

    /// Whether the control plane can be asked. Signs in again when the session has ended.
    fn signed_in(&self) -> bool {
        if self.phase() != Phase::On || self.needs_password.load(Ordering::Relaxed) {
            return false;
        }
        if self.api.signed_in() {
            return true;
        }
        let answer = self
            .control
            .password()
            .and_then(|password| self.api.sign_in(&password));
        if matches!(answer, Ok(false)) {
            self.needs_password.store(true, Ordering::Relaxed);
        }
        matches!(answer, Ok(true))
    }

    fn need_monitoring(&self) -> anyhow::Result<()> {
        anyhow::ensure!(self.signed_in(), "start monitoring first");
        Ok(())
    }

    fn start(self: &Arc<Self>) {
        {
            let mut state = lock(&self.monitoring);
            if !matches!(state.0, Phase::Off | Phase::Failed) {
                return;
            }
            *state = (Phase::Starting, String::new());
        }
        let desktop = self.clone();
        thread::spawn(move || {
            let result = desktop
                .control
                .start(&|text| desktop.set_phase(Phase::Starting, text));
            if let Err(error) = result {
                desktop.set_phase(Phase::Failed, format!("{error:#}"));
                return;
            }
            *lock(&desktop.runner) = desktop.control.start_runner();
            for server in desktop.servers().unwrap_or_default() {
                if server.agent.is_some() {
                    desktop.open_tunnel(&server);
                }
            }
            desktop.set_phase(Phase::On, "");
        });
    }

    fn stop(&self) -> anyhow::Result<()> {
        self.set_phase(Phase::Stopping, "");
        lock(&self.tunnels).clear();
        lock(&self.runner).take();
        match self.control.stop() {
            Ok(()) => self.set_phase(Phase::Off, ""),
            Err(error) => {
                self.set_phase(Phase::Failed, format!("{error:#}"));
                return Err(error);
            }
        }
        Ok(())
    }

    fn open_tunnel(&self, server: &Server) {
        let tunnel = Tunnel::open(&server.target, self.control.agent_port());
        lock(&self.tunnels).insert(server.id.clone(), tunnel);
    }

    fn close_tunnel(&self, id: &str) {
        // Taken out first: closing waits for ssh, and the list must not be locked meanwhile.
        let tunnel = lock(&self.tunnels).remove(id);
        drop(tunnel);
    }
}

// ---- what the window can ask for

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Row {
    id: String,
    name: String,
    custom_name: Option<String>,
    address: String,
    key: Option<PathBuf>,
    monitored: bool,
    busy: bool,
    /// State of the tunnel, while monitoring is on.
    link: Option<String>,
    /// What the control plane knows, as it says it.
    live: Option<Value>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Overview {
    version: &'static str,
    phase: Phase,
    detail: String,
    needs_password: bool,
    servers: Vec<Row>,
}

#[tauri::command]
async fn overview(desktop: State<'_, Shared>) -> Answer<Overview> {
    work(desktop, |desktop| {
        let servers = desktop.servers()?;
        let live: Vec<Value> = if desktop.signed_in() {
            let answer = desktop.api.get("/api/servers").ok();
            answer
                .and_then(|value| value.as_array().cloned())
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        let busy = lock(&desktop.busy).clone();
        let tunnels = lock(&desktop.tunnels);
        let rows = servers
            .into_iter()
            .map(|server| {
                let live = server
                    .agent
                    .as_ref()
                    .and_then(|agent| live.iter().find(|entry| entry["id"] == *agent.server))
                    .cloned();
                let name = server
                    .name
                    .clone()
                    .or_else(|| Some(live.as_ref()?["name"].as_str()?.to_owned()))
                    .unwrap_or_else(|| server.target.host().to_owned());
                Row {
                    name,
                    custom_name: server.name,
                    address: server.target.to_string(),
                    key: server.target.key,
                    monitored: server.agent.is_some(),
                    busy: busy.contains(&server.id),
                    link: tunnels.get(&server.id).map(Tunnel::state),
                    live,
                    id: server.id,
                }
            })
            .collect();
        drop(tunnels);
        let (phase, detail) = lock(&desktop.monitoring).clone();
        Ok(Overview {
            version: env!("CARGO_PKG_VERSION"),
            phase,
            detail,
            needs_password: phase == Phase::On && desktop.needs_password.load(Ordering::Relaxed),
            servers: rows,
        })
    })
    .await
}

/// Host, containers and open alerts of a monitored server.
#[tauri::command]
async fn details(desktop: State<'_, Shared>, id: String) -> Answer<Value> {
    work(desktop, move |desktop| {
        desktop.need_monitoring()?;
        let server = desktop.server(&id)?;
        let server = server.agent.context("this server is not monitored")?.server;
        let api = &desktop.api;
        Ok(json!({
            "server": api.get(&format!("/api/servers/{server}"))?,
            "services": api.get(&format!("/api/servers/{server}/services"))?,
            "alerts": api.get(&format!("/api/alerts?serverId={server}"))?,
        }))
    })
    .await
}

#[tauri::command]
async fn ssh_choices(desktop: State<'_, Shared>) -> Answer<ssh::Choices> {
    work(desktop, |_| {
        let home = std::env::home_dir().context("this account has no home folder")?;
        Ok(ssh::choices(&home.join(".ssh")))
    })
    .await
}

fn target(address: &str, key: Option<PathBuf>) -> anyhow::Result<Target> {
    let mut target = Target::parse(address)?;
    if let Some(key) = key {
        anyhow::ensure!(key.is_file(), "there is no key file {}", key.display());
        target.key = Some(key);
    }
    Ok(target)
}

#[derive(Serialize)]
#[serde(tag = "result", rename_all = "lowercase")]
enum Checked {
    Ready,
    Unknown { fingerprints: Vec<String> },
    Changed,
    Refused,
    Failed { reason: String },
}

/// Tries to sign in. Nothing is saved and nothing is changed anywhere.
#[tauri::command]
async fn check_server(
    desktop: State<'_, Shared>,
    address: String,
    key: Option<PathBuf>,
) -> Answer<Checked> {
    work(desktop, move |desktop| {
        let target = target(&address, key)?;
        Ok(match target.sign_in()? {
            SignIn::Done => Checked::Ready,
            SignIn::ChangedHost => Checked::Changed,
            SignIn::Refused => Checked::Refused,
            SignIn::Failed(reason) => Checked::Failed { reason },
            SignIn::UnknownHost => {
                let keys = target.host_keys(desktop.control.dir())?;
                let fingerprints = keys.fingerprints.clone();
                lock(&desktop.seen_keys).insert(target.to_string(), keys);
                Checked::Unknown { fingerprints }
            }
        })
    })
    .await
}

/// Accepts the keys that `check_server` has just shown, not whatever the server shows now.
#[tauri::command]
async fn trust_host(desktop: State<'_, Shared>, address: String) -> Answer<()> {
    work(desktop, move |desktop| {
        let target = Target::parse(&address)?;
        let keys = lock(&desktop.seen_keys)
            .remove(&target.to_string())
            .context("check the server again")?;
        target.trust(&keys)
    })
    .await
}

fn clean(name: Option<String>) -> Option<String> {
    let name: String = name?.trim().chars().take(60).collect();
    (!name.is_empty()).then_some(name)
}

#[tauri::command]
async fn add_server(
    desktop: State<'_, Shared>,
    address: String,
    key: Option<PathBuf>,
    name: Option<String>,
) -> Answer<String> {
    work(desktop, move |desktop| {
        let target = target(&address, key)?;
        let id = servers::new_id();
        desktop.change(|servers| {
            let known = servers.iter().any(|server| {
                server.target.login == target.login && server.target.port == target.port
            });
            anyhow::ensure!(!known, "{target} is already in the list");
            servers.push(Server {
                id: id.clone(),
                name: clean(name),
                target,
                agent: None,
            });
            Ok(())
        })?;
        Ok(id)
    })
    .await
}

#[tauri::command]
async fn edit_server(
    desktop: State<'_, Shared>,
    id: String,
    address: String,
    key: Option<PathBuf>,
    name: Option<String>,
) -> Answer<()> {
    work(desktop, move |desktop| {
        let _busy = desktop.reserve(&id)?;
        let target = target(&address, key)?;
        let moved = desktop.server(&id)?.target != target;
        desktop.change_one(&id, |server| {
            server.name = clean(name);
            server.target = target;
        })?;
        let server = desktop.server(&id)?;
        if moved && server.agent.is_some() && desktop.phase() == Phase::On {
            desktop.close_tunnel(&id);
            desktop.open_tunnel(&server);
        }
        Ok(())
    })
    .await
}

/// Takes a server off the list, with the commands kept for it. Nothing happens on the server itself.
#[tauri::command]
async fn forget_server(desktop: State<'_, Shared>, id: String) -> Answer<()> {
    work(desktop, move |desktop| {
        let _busy = desktop.reserve(&id)?;
        let server = desktop.server(&id)?;
        if let Some(agent) = &server.agent
            && desktop.signed_in()
        {
            // Otherwise it would be reported as silent from now on.
            desktop.api.revoke_agent(&agent.server)?;
        }
        desktop.close_tunnel(&id);
        desktop.change(|servers| {
            servers.retain(|server| server.id != id);
            Ok(())
        })?;
        desktop.change_history(|history| history.forget(&id, None))
    })
    .await
}

/// Looks at a server and says what is there. Changes nothing.
#[tauri::command]
async fn inspect_server(desktop: State<'_, Shared>, id: String) -> Answer<Found> {
    work(desktop, move |desktop| {
        agent::look(&desktop.server(&id)?.target)
    })
    .await
}

fn progress<'a>(app: &'a AppHandle, id: &'a str) -> impl Fn(&str) + 'a {
    move |text| {
        app.emit_to("main", "progress", json!({ "id": id, "text": text }))
            .ok();
    }
}

/// `replace` is what the person agreed to: an agent that appeared since then is not overwritten.
#[tauri::command]
async fn install_agent(
    app: AppHandle,
    desktop: State<'_, Shared>,
    id: String,
    logs: bool,
    websites: String,
    replace: bool,
) -> Answer<()> {
    work(desktop, move |desktop| {
        desktop.need_monitoring()?;
        let _busy = desktop.reserve(&id)?;
        let progress = progress(&app, &id);
        let server = desktop.server(&id)?;
        progress("Looking at the server");
        let found = agent::look(&server.target)?;
        anyhow::ensure!(
            !found.existing || replace,
            "there is an agent on this server by now. Look at the plan again"
        );
        let settings = agent::settings(&found, logs, &websites)?;
        progress("Opening the tunnel");
        desktop.close_tunnel(&id);
        let tunnel = Tunnel::open(&server.target, desktop.control.agent_port());
        tunnel.wait_until_open(Duration::from_secs(40))?;
        let agent = agent::install(&server.target, &found, &settings, &desktop.api, &progress)?;
        lock(&desktop.tunnels).insert(id.clone(), tunnel);
        desktop.change_one(&id, |server| server.agent = Some(agent.clone()))?;
        progress("Waiting for the first data");
        agent::wait_for_data(&desktop.api, &agent.server)
    })
    .await
}

#[tauri::command]
async fn update_agent(app: AppHandle, desktop: State<'_, Shared>, id: String) -> Answer<()> {
    work(desktop, move |desktop| {
        desktop.need_monitoring()?;
        let _busy = desktop.reserve(&id)?;
        let progress = progress(&app, &id);
        let server = desktop.server(&id)?;
        progress("Looking at the server");
        let found = agent::look(&server.target)?;
        anyhow::ensure!(
            found.existing && server.agent.is_some(),
            "there is no agent on this server"
        );
        agent::update(&server.target, &found, &progress)
    })
    .await
}

#[tauri::command]
async fn remove_agent(app: AppHandle, desktop: State<'_, Shared>, id: String) -> Answer<()> {
    work(desktop, move |desktop| {
        desktop.need_monitoring()?;
        let _busy = desktop.reserve(&id)?;
        let server = desktop.server(&id)?;
        let agent = server.agent.context("this server is not monitored")?;
        progress(&app, &id)("Removing the agent");
        agent::remove(&server.target, &agent)?;
        desktop.api.revoke_agent(&agent.server)?;
        desktop.close_tunnel(&id);
        desktop.change_one(&id, |server| server.agent = None)
    })
    .await
}

#[tauri::command]
async fn start_monitoring(desktop: State<'_, Shared>) -> Answer<()> {
    work(desktop, |desktop| {
        desktop.control.want(true)?;
        desktop.start();
        Ok(())
    })
    .await
}

#[tauri::command]
async fn stop_monitoring(desktop: State<'_, Shared>) -> Answer<()> {
    work(desktop, |desktop| {
        anyhow::ensure!(
            desktop.phase() == Phase::On,
            "monitoring is not running yet"
        );
        anyhow::ensure!(
            lock(&desktop.busy).is_empty(),
            "wait until the work on the servers is finished"
        );
        desktop.control.want(false)?;
        desktop.stop()
    })
    .await
}

#[tauri::command]
async fn sign_in(desktop: State<'_, Shared>, password: String) -> Answer<bool> {
    work(desktop, move |desktop| {
        let right = desktop.api.sign_in(&password)?;
        if right {
            desktop.needs_password.store(false, Ordering::Relaxed);
        }
        Ok(right)
    })
    .await
}

/// The dashboard in a window of its own. It is a web page: it can call nothing of this program.
#[tauri::command]
async fn open_dashboard(
    app: AppHandle,
    window: WebviewWindow,
    desktop: State<'_, Shared>,
    id: Option<String>,
) -> Answer<()> {
    let path = match id {
        Some(id) => {
            let server = desktop.server(&id).map_err(|e| e.to_string())?;
            let agent = server.agent.ok_or("this server is not monitored")?;
            format!("/servers/{}", agent.server)
        }
        None => "/".into(),
    };
    if desktop.phase() != Phase::On {
        return Err("start monitoring first".into());
    }
    let fail = |error: tauri::Error| error.to_string();
    let origin: url::Url = desktop
        .control
        .url()
        .parse()
        .map_err(|error: url::ParseError| error.to_string())?;
    if let Some(session) = desktop.api.session()
        && let Ok(mut cookie) = Cookie::parse(session)
    {
        // The windows share their cookies, so nobody has to sign in a second time.
        cookie.set_domain("localhost");
        window.set_cookie(cookie).map_err(fail)?;
    }
    let address = origin
        .join(&path)
        .map_err(|error: url::ParseError| error.to_string())?;
    if let Some(dashboard) = app.get_webview_window("dashboard") {
        dashboard.navigate(address).map_err(fail)?;
        return front(&dashboard).map_err(fail);
    }
    WebviewWindowBuilder::new(&app, "dashboard", WebviewUrl::External(address))
        .title("InfraPilot dashboard")
        .inner_size(1280.0, 860.0)
        .data_directory(desktop.control.dir().join("window"))
        .on_navigation(move |to| to.origin() == origin.origin())
        .build()
        .map_err(fail)?;
    Ok(())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn open_terminal(
    desktop: State<'_, Shared>,
    id: String,
    server: String,
    purpose: Purpose,
    cols: u16,
    rows: u16,
    output: Channel<InvokeResponseBody>,
) -> Answer<()> {
    work(desktop, move |desktop| {
        let server = desktop.server(&server)?;
        let docker = server
            .agent
            .as_ref()
            .map_or("docker", |agent| agent.docker.as_str());
        desktop
            .terminals
            .open(id, &server.target, docker, &purpose, (cols, rows), output)
    })
    .await
}

/// Not `async`: keys have to arrive in the order they were typed.
#[tauri::command]
fn write_terminal(desktop: State<'_, Shared>, id: String, text: String) {
    desktop.terminals.write(&id, text);
}

#[tauri::command]
fn ack_terminal(desktop: State<'_, Shared>, id: String, bytes: usize) {
    desktop.terminals.drawn(&id, bytes);
}

#[tauri::command]
async fn resize_terminal(
    desktop: State<'_, Shared>,
    id: String,
    cols: u16,
    rows: u16,
) -> Answer<()> {
    work(desktop, move |desktop| {
        desktop.terminals.resize(&id, cols, rows)
    })
    .await
}

#[tauri::command]
fn close_terminal(desktop: State<'_, Shared>, id: String) {
    desktop.terminals.close(&id);
}

/// The commands that were run in the terminals of this program, the newest first.
#[tauri::command]
async fn history(desktop: State<'_, Shared>, id: String) -> Answer<Vec<Entry>> {
    work(desktop, move |desktop| {
        let history = lock(&desktop.history);
        let history = history.as_ref().map_err(|e| anyhow::anyhow!("{e}"))?;
        Ok(history.of(&id))
    })
    .await
}

/// Says whether the command was kept: one with a secret in it is not.
#[tauri::command]
async fn remember_command(
    desktop: State<'_, Shared>,
    id: String,
    text: String,
    container: Option<String>,
) -> Answer<bool> {
    work(desktop, move |desktop| {
        let server = desktop.server(&id)?;
        desktop.change_history(|history| history.add(&server.id, &text, container))
    })
    .await
}

/// Forgets one command, or all of a server when none is named.
#[tauri::command]
async fn forget_commands(
    desktop: State<'_, Shared>,
    id: String,
    text: Option<String>,
) -> Answer<()> {
    work(desktop, move |desktop| {
        desktop.change_history(|history| history.forget(&id, text.as_deref()))
    })
    .await
}

/// What the shell on the server remembers. Only read and never stored here.
#[tauri::command]
async fn server_history(desktop: State<'_, Shared>, id: String) -> Answer<Remote> {
    work(desktop, move |desktop| {
        history::of_server(&desktop.server(&id)?.target)
    })
    .await
}

#[tauri::command]
async fn hide_window(app: AppHandle) -> Answer<()> {
    for window in app.webview_windows().values() {
        window.hide().map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[tauri::command]
async fn quit(app: AppHandle) {
    leave(&app);
}

// ---- the program

/// Stops what runs in the background and ends. Monitoring starts again with the next start.
fn leave(app: &AppHandle) {
    let app = app.clone();
    thread::spawn(move || {
        let desktop = app.state::<Shared>().inner().clone();
        if desktop.phase() != Phase::Off {
            app.emit_to("main", "leaving", ()).ok();
            let (stopped, wait) = mpsc::channel();
            thread::spawn(move || {
                // Stopping next to a start that is still under way would leave containers behind.
                while matches!(desktop.phase(), Phase::Starting | Phase::Stopping) {
                    thread::sleep(Duration::from_millis(200));
                }
                if desktop.phase() != Phase::Off {
                    desktop.stop().ok();
                }
                stopped.send(()).ok();
            });
            // A Docker that hangs must not keep the program from closing.
            wait.recv_timeout(Duration::from_secs(60)).ok();
        }
        app.exit(0);
    });
}

fn front(window: &WebviewWindow) -> tauri::Result<()> {
    window.show()?;
    window.unminimize()?;
    window.set_focus()
}

fn show(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        front(&window).ok();
    }
}

const TRAY: &str = "tray";

/// Says what changes on the servers, also while the window is hidden.
fn watch_alerts(app: &AppHandle, desktop: &Shared) {
    let (app, desktop) = (app.clone(), desktop.clone());
    let name = app.config().identifier.clone();
    notify::register(&name, desktop.control.dir()).ok();
    thread::spawn(move || {
        let mut watch = Watch::default();
        loop {
            thread::sleep(Duration::from_secs(10));
            let say = |text: &str| {
                if let Some(tray) = app.tray_by_id(TRAY) {
                    tray.set_tooltip(Some(text)).ok();
                }
            };
            if desktop.phase() != Phase::On {
                // What opens until monitoring is on again is old by then.
                watch = Watch::default();
                say("InfraPilot: monitoring is off");
                continue;
            }
            if !desktop.signed_in() {
                continue;
            }
            let open: Option<Vec<Alert>> = desktop
                .api
                .get("/api/alerts")
                .ok()
                .and_then(|answer| serde_json::from_value(answer).ok());
            // No answer is no news either: nothing was resolved by it.
            let Some(open) = open else { continue };
            say(&alerts::summary(&open));
            for note in watch.news(open) {
                let id = note.server.as_deref().and_then(|server| {
                    let servers = desktop.servers().ok()?;
                    let found = servers
                        .into_iter()
                        .find(|own| own.agent.as_ref().is_some_and(|a| a.server == server))?;
                    Some(found.id)
                });
                let app = app.clone();
                notify::show(&name, &note, move || {
                    show(&app);
                    app.emit_to("main", "show", &id).ok();
                })
                .ok();
            }
        }
    });
}

fn setup(app: &tauri::App, desktop: &Shared) -> Result<(), Box<dyn std::error::Error>> {
    WebviewWindowBuilder::new(app, "main", WebviewUrl::default())
        .title("InfraPilot")
        .inner_size(1240.0, 800.0)
        .min_inner_size(880.0, 560.0)
        .data_directory(desktop.control.dir().join("window"))
        // F5 would reload the page and with it lose every open terminal.
        .browser_accelerator_keys(false)
        // For pasting into a terminal with the right mouse button.
        .enable_clipboard_access()
        .build()?;

    let open = MenuItem::with_id(app, "open", "Open InfraPilot", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Stop and quit", true, None::<&str>)?;
    let mut tray = TrayIconBuilder::with_id(TRAY)
        .tooltip("InfraPilot")
        .menu(&Menu::with_items(app, &[&open, &quit])?)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "quit" => leave(app),
            _ => show(app),
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;

    watch_alerts(app.handle(), desktop);
    if desktop.control.wanted() {
        desktop.start();
    }
    Ok(())
}

/// Ties ssh, node and docker to this program, so that none of them stays behind if it is killed.
fn keep_children_together() -> anyhow::Result<()> {
    let mut limits = win32job::ExtendedLimitInfo::new();
    limits.limit_kill_on_job_close().limit_breakaway_ok();
    let job = win32job::Job::create_with_limit_info(&limits)?;
    job.assign_current_process()?;
    // Closing the handle would end this program; Windows closes it when the program ends.
    std::mem::forget(job);
    Ok(())
}

pub fn run() -> anyhow::Result<()> {
    keep_children_together().ok();
    let control = Control::new()?;
    let list = servers::load(control.dir()).and_then(|list| {
        // Entries of version 0.1 get their id here, and it has to stay the same from now on.
        servers::save(control.dir(), &list)?;
        Ok(list)
    });
    let desktop: Shared = Arc::new(Desktop {
        api: Api::new(control.url()),
        history: Mutex::new(History::load(control.dir()).map_err(|error| format!("{error:#}"))),
        control,
        servers: Mutex::new(list.map_err(|error| format!("{error:#}"))),
        tunnels: Mutex::default(),
        monitoring: Mutex::new((Phase::Off, String::new())),
        runner: Mutex::default(),
        needs_password: AtomicBool::new(false),
        busy: Mutex::default(),
        seen_keys: Mutex::default(),
        terminals: Terminals::default(),
    });

    let mut builder = tauri::Builder::default();
    // A second installation next to the first has its own folder and may run at the same time.
    if std::env::var_os("INFRAPILOT_HOME").is_none() {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| show(app)));
    }
    builder
        .manage(desktop.clone())
        .invoke_handler(tauri::generate_handler![
            overview,
            details,
            ssh_choices,
            check_server,
            trust_host,
            add_server,
            edit_server,
            forget_server,
            inspect_server,
            install_agent,
            update_agent,
            remove_agent,
            start_monitoring,
            stop_monitoring,
            sign_in,
            open_dashboard,
            open_terminal,
            write_terminal,
            ack_terminal,
            resize_terminal,
            close_terminal,
            history,
            remember_command,
            forget_commands,
            server_history,
            hide_window,
            quit,
        ])
        .on_window_event(|window, event| {
            let WindowEvent::CloseRequested { api, .. } = event else {
                return;
            };
            if window.label() != "main" {
                return;
            }
            let app = window.app_handle();
            let desktop = app.state::<Shared>();
            if matches!(desktop.phase(), Phase::Off | Phase::Failed)
                && desktop.terminals.count() == 0
            {
                // Something may be left of a start that failed.
                leave(app);
                return;
            }
            // Monitoring would end or a terminal would close: the window asks first.
            api.prevent_close();
            window.emit_to("main", "closing", ()).ok();
        })
        .setup(move |app| setup(app, &desktop))
        .run(tauri::generate_context!())
        .context("the window did not open")
}
