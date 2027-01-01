//! The control plane on this computer: its folder, secrets, images and containers.

use std::{
    fs,
    path::{Path, PathBuf},
    process::{Child, Command, Output, Stdio},
    thread,
    time::{Duration, Instant},
};

use anyhow::{Context, bail};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};

use crate::process::{command, independent};

pub const OWNER: &str = "owner@infrapilot.local";
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

const COMPOSE: &str = include_str!("../../../deploy/compose.yml");
const DESKTOP: &str = include_str!("../../../deploy/desktop/compose.yml");
const CADDYFILE: &str = include_str!("../../../deploy/desktop/Caddyfile");

/// Image, Dockerfile, target.
const IMAGES: [(&str, &str, Option<&str>); 4] = [
    ("api", "apps/api/Dockerfile", None),
    ("web", "apps/web/Dockerfile", None),
    ("agent", "crates/Dockerfile", Some("agent")),
    ("docker-guard", "crates/Dockerfile", Some("docker-guard")),
];

pub struct Control {
    dir: PathBuf,
    project: String,
    port: u16,
}

/// Ends the AI runner together with this program.
pub struct Runner(Child);

impl Drop for Runner {
    fn drop(&mut self) {
        self.0.kill().ok();
        self.0.wait().ok();
    }
}

pub fn image(name: &str) -> String {
    format!("infrapilot-{name}:{VERSION}")
}

fn docker() -> Command {
    let mut command = command("docker");
    command.stdin(Stdio::null());
    command
}

fn random<const N: usize>() -> anyhow::Result<[u8; N]> {
    let mut bytes = [0; N];
    getrandom::fill(&mut bytes).map_err(|error| anyhow::anyhow!("no random numbers: {error}"))?;
    Ok(bytes)
}

fn on_path(program: &str) -> bool {
    command(program)
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

fn finished(output: &Output, what: &str) -> anyhow::Result<()> {
    if output.status.success() {
        return Ok(());
    }
    let text = String::from_utf8_lossy(&output.stderr);
    let lines: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).collect();
    bail!(
        "{what}\n{}",
        lines[lines.len().saturating_sub(12)..].join("\n")
    )
}

/// The repository this program was built from, if it still lies in there.
fn repository() -> Option<PathBuf> {
    let program = std::env::current_exe().ok()?;
    program
        .ancestors()
        .skip(1)
        .find(|dir| dir.join("deploy/compose.yml").is_file() && dir.join("crates").is_dir())
        .map(Path::to_owned)
}

impl Control {
    pub fn new() -> anyhow::Result<Self> {
        let dir = match std::env::var_os("INFRAPILOT_HOME") {
            Some(dir) => PathBuf::from(dir),
            None => std::env::home_dir()
                .context("this account has no home folder")?
                .join(".infrapilot"),
        };
        // Both only matter for a second installation next to the first.
        let project = std::env::var("INFRAPILOT_PROJECT").unwrap_or_else(|_| "infrapilot".into());
        let port = match std::env::var("INFRAPILOT_PORT") {
            Ok(port) => port.parse().context("INFRAPILOT_PORT is not a port")?,
            Err(_) => 8470,
        };
        fs::create_dir_all(&dir).with_context(|| format!("cannot create {}", dir.display()))?;
        Ok(Self { dir, project, port })
    }

    /// Creates what is missing in the data folder. `.env` and the secrets are never overwritten.
    fn prepare(&self) -> anyhow::Result<()> {
        let secrets = self.dir.join("secrets");
        fs::create_dir_all(&secrets)
            .with_context(|| format!("cannot create {}", secrets.display()))?;

        for (name, content) in [
            ("compose.yml", COMPOSE),
            ("compose.desktop.yml", DESKTOP),
            ("Caddyfile", CADDYFILE),
        ] {
            fs::write(self.dir.join(name), content)?;
        }
        let secret = |name: &str, value: String| -> anyhow::Result<()> {
            let file = secrets.join(name);
            if !file.exists() {
                fs::write(file, value)?;
            }
            Ok(())
        };
        for name in ["database_password", "owner_password", "runner_token"] {
            secret(name, URL_SAFE_NO_PAD.encode(random::<18>()?))?;
        }
        secret("command_key", hex::encode(random::<32>()?))?;
        secret("telegram_bot_token", String::new())?;
        secret("local_api_key", String::new())?;

        let settings = self.dir.join(".env");
        if !settings.exists() {
            let mut providers = vec!["scripted"];
            for (program, provider) in [("claude", "claude-cli"), ("codex", "codex-cli")] {
                if on_path(program) {
                    providers.push(provider);
                }
            }
            fs::write(settings, self.settings(&providers))?;
        }
        Ok(())
    }

    fn settings(&self, providers: &[&str]) -> String {
        let port = self.port;
        format!(
            "# Settings of InfraPilot on this computer. Restart InfraPilot after a change.
# Everything that can be set is described in deploy/.env.example of the repository.
DESKTOP_PORT={port}
DESKTOP_AGENT_PORT={}
SITE_ADDRESS=:80
PUBLIC_URL=http://localhost:{port}
OWNER_EMAIL={OWNER}

# The first one is the default. \"scripted\" are fixed rules without a model; claude-cli and codex-cli use
# your own login on this computer, count against its limits and send redacted logs to the vendor.
AI_PROVIDERS={}
AI_RUNNER_URL=http://host.docker.internal:{}
AI_DAILY_LIMIT=20

# Telegram: write the bot token to secrets/telegram_bot_token and the chat id here.
# TELEGRAM_CHAT_ID=
",
            self.agent_port(),
            providers.join(","),
            self.runner_port(),
        )
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }
    pub fn url(&self) -> String {
        format!("http://localhost:{}", self.port)
    }
    pub const fn agent_port(&self) -> u16 {
        self.port + 1
    }
    const fn runner_port(&self) -> u16 {
        self.port + 2
    }
    pub fn password(&self) -> anyhow::Result<String> {
        let file = self.dir.join("secrets/owner_password");
        Ok(fs::read_to_string(file)?.trim().to_owned())
    }

    fn compose(&self, args: &[&str]) -> anyhow::Result<Output> {
        docker()
            .current_dir(&self.dir)
            .args(["compose", "-p", &self.project])
            .args(["-f", "compose.yml", "-f", "compose.desktop.yml"])
            .args(args)
            .output()
            .context("cannot run docker")
    }

    /// Whether monitoring was on when the program was used last.
    pub fn wanted(&self) -> bool {
        self.dir.join("monitoring-on").exists()
    }

    pub fn want(&self, on: bool) -> anyhow::Result<()> {
        let file = self.dir.join("monitoring-on");
        if on {
            fs::write(file, "")?;
        } else if file.exists() {
            fs::remove_file(file)?;
        }
        Ok(())
    }

    pub fn start(&self, progress: &dyn Fn(&str)) -> anyhow::Result<()> {
        progress("Looking for Docker");
        self.prepare()?;
        ensure_docker(progress)?;
        ensure_images(progress)?;
        progress("Starting the containers. The first time this takes a few minutes");
        let output = self.compose(&[
            "up",
            "-d",
            "--no-build",
            "--quiet-pull",
            "--wait",
            "--wait-timeout",
            "240",
        ])?;
        finished(&output, "the containers did not start")
    }

    pub fn stop(&self) -> anyhow::Result<()> {
        let output = self.compose(&["stop"])?;
        finished(&output, "the containers did not stop")
    }

    /// Lets the assistant use the CLIs this person is signed in to. Optional: without it the rules remain.
    pub fn start_runner(&self) -> Option<Runner> {
        let settings = fs::read_to_string(self.dir.join(".env")).ok()?;
        let wanted = settings
            .lines()
            .any(|line| line.starts_with("AI_PROVIDERS=") && line.contains("-cli"));
        if !wanted {
            return None;
        }
        let script = repository()?.join("apps/ai-runner/dist/main.js");
        if !script.is_file() {
            return None;
        }
        let log = fs::File::create(self.dir.join("ai-runner.log")).ok()?;
        command("node")
            .arg(script)
            .env("RUNNER_TOKEN_FILE", self.dir.join("secrets/runner_token"))
            .env("RUNNER_PORT", self.runner_port().to_string())
            .stdin(Stdio::null())
            .stdout(log.try_clone().ok()?)
            .stderr(log)
            .spawn()
            .ok()
            .map(Runner)
    }
}

fn docker_answers() -> anyhow::Result<bool> {
    let status = docker()
        .arg("info")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .context("Docker is not installed. Get Docker Desktop from docker.com")?;
    Ok(status.success())
}

fn ensure_docker(progress: &dyn Fn(&str)) -> anyhow::Result<()> {
    if docker_answers()? {
        return Ok(());
    }
    progress("Starting Docker Desktop");
    // Docker Desktop belongs to the person, not to this program, and stays when this program ends.
    let start = |mut command: Command| {
        command
            .args(["desktop", "start"])
            .stdin(Stdio::null())
            .output()
    };
    if start(independent("docker")).is_err() {
        start(command("docker")).ok();
    }
    let deadline = Instant::now() + Duration::from_secs(180);
    while !docker_answers()? {
        anyhow::ensure!(
            Instant::now() < deadline,
            "Docker does not answer. Start Docker Desktop and try again"
        );
        thread::sleep(Duration::from_secs(2));
    }
    Ok(())
}

fn ensure_images(progress: &dyn Fn(&str)) -> anyhow::Result<()> {
    for (name, dockerfile, target) in IMAGES {
        let tag = image(name);
        let present = docker()
            .args(["image", "inspect", &tag])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()?
            .success();
        if present {
            continue;
        }
        let repository = repository().with_context(|| {
            format!("the image {tag} is missing and this program does not lie in the InfraPilot repository, so it cannot be built")
        })?;
        progress(&format!(
            "Building {tag}. This happens once and takes minutes"
        ));
        let mut build = docker();
        build
            .current_dir(repository)
            .args(["build", "-t", &tag, "-f", dockerfile]);
        if let Some(target) = target {
            build.args(["--target", target]);
        }
        finished(&build.arg(".").output()?, "the image was not built")?;
    }
    Ok(())
}
