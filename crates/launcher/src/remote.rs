//! Installs the agent on a server over SSH, using the system's own ssh and the keys it finds.

use std::{
    fmt, fs,
    io::Write,
    path::Path,
    process::{Command, Output, Stdio},
    thread,
    time::{Duration, Instant},
};

use anyhow::{Context, bail};
use infrapilot_config::Config;
use serde::{Deserialize, Serialize};

use crate::{
    api::Api,
    ask, confirm,
    control::{Control, VERSION, image},
    tunnel::{REMOTE_PORT, Tunnel, last_line},
};

const COMPOSE: &str = include_str!("../../../deploy/agent/compose.yml");
const FOLDER: &str = "~/infrapilot-agent";

/// Only looks. Its answer decides what `connect` offers.
const LOOK: &str = r#"
echo "arch=$(uname -m)"
echo "host=$(hostname)"
docker="docker"
$docker ps >/dev/null 2>&1 || docker="sudo -n docker"
if $docker ps >/dev/null 2>&1; then
  echo "docker=$docker"
  $docker compose version >/dev/null 2>&1 && echo "compose=yes"
  echo "gid=$(stat -c %g /var/run/docker.sock 2>/dev/null)"
  $docker ps -a --format 'container={{.Names}}|{{.Label "com.docker.compose.project"}}'
fi
[ -e ~/infrapilot-agent/agent.toml ] && echo "existing=yes"
exit 0
"#;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Target {
    pub login: String,
    pub port: Option<u16>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Connection {
    pub target: Target,
    /// The id in the control plane.
    pub server: String,
    /// `docker` or `sudo -n docker`.
    docker: String,
}

impl fmt::Display for Target {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self.port {
            Some(port) => write!(f, "{}:{port}", self.login),
            None => f.write_str(&self.login),
        }
    }
}

impl Target {
    /// `user@host`, `user@host:port` or a name from the ssh configuration.
    pub fn parse(text: &str) -> anyhow::Result<Self> {
        let (login, port) = match text.rsplit_once(':') {
            Some((login, port)) => (login, Some(port.parse().context("this is not a port")?)),
            None => (text, None),
        };
        // It becomes an argument of ssh: a leading dash would be read as an option.
        let safe = !login.starts_with('-')
            && login
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "@._-".contains(c));
        anyhow::ensure!(!login.is_empty() && safe, "write it like user@host");
        Ok(Self {
            login: login.to_owned(),
            port,
        })
    }

    pub fn login(&self) -> &str {
        &self.login
    }

    pub fn ssh(&self) -> Command {
        let system = Path::new(r"C:\Windows\System32\OpenSSH\ssh.exe");
        let mut command = if system.is_file() {
            Command::new(system)
        } else {
            Command::new("ssh")
        };
        if let Some(file) = std::env::var_os("INFRAPILOT_SSH_CONFIG") {
            command.arg("-F").arg(file);
        }
        // Keys only: nothing here ever asks for or sees a password. Unknown host keys are refused.
        command.args(["-o", "BatchMode=yes", "-o", "ConnectTimeout=15"]);
        if let Some(port) = self.port {
            command.args(["-p", &port.to_string()]);
        }
        command
    }

    fn run(&self, script: &str, input: &[u8]) -> anyhow::Result<Output> {
        let mut child = self
            .ssh()
            .args(["-T", &self.login, script])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .context("cannot run ssh")?;
        if let Some(mut stdin) = child.stdin.take() {
            // A refused login closes the pipe; the exit status tells more than that.
            stdin.write_all(input).ok();
        }
        Ok(child.wait_with_output()?)
    }

    fn must(&self, script: &str, input: &[u8]) -> anyhow::Result<String> {
        let output = self.run(script, input)?;
        if !output.status.success() {
            bail!("{}", last_line(&String::from_utf8_lossy(&output.stderr)));
        }
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    }

    fn write(&self, name: &str, content: &str) -> anyhow::Result<()> {
        self.must(
            &format!("umask 022; mkdir -p {FOLDER} && cat > {FOLDER}/{name}"),
            content.as_bytes(),
        )
        .with_context(|| format!("cannot write {name}"))?;
        Ok(())
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
struct Found {
    arch: String,
    host: String,
    docker: String,
    compose: bool,
    gid: String,
    existing: bool,
    /// Name and Compose project.
    containers: Vec<(String, String)>,
}

fn parse_look(text: &str) -> Found {
    let mut found = Found::default();
    for (key, value) in text.lines().filter_map(|line| line.trim().split_once('=')) {
        match key {
            "arch" => found.arch = value.into(),
            "host" => found.host = value.into(),
            // It becomes part of later commands, so only the two known answers count.
            "docker" if ["docker", "sudo -n docker"].contains(&value) => {
                found.docker = value.into()
            }
            "compose" => found.compose = true,
            "gid" => found.gid = value.into(),
            "existing" => found.existing = true,
            "container" => {
                let (name, project) = value.split_once('|').unwrap_or((value, ""));
                if project != "infrapilot-agent" {
                    found.containers.push((name.into(), project.into()));
                }
            }
            _ => {}
        }
    }
    found
}

/// Quotes a value for TOML. Names come from the server and are not trusted to be harmless.
fn quoted(value: &str) -> String {
    serde_json::Value::from(value).to_string()
}

fn list(values: impl IntoIterator<Item = String>) -> String {
    let values: Vec<String> = values.into_iter().map(|v| quoted(&v)).collect();
    format!("[{}]", values.join(", "))
}

fn agent_file(found: &Found, logs: bool, sites: &[url::Url]) -> String {
    let mut projects: Vec<String> = found
        .containers
        .iter()
        .filter(|(_, project)| !project.is_empty())
        .map(|(_, project)| project.clone())
        .collect();
    projects.sort();
    projects.dedup();
    let single = found
        .containers
        .iter()
        .filter(|(_, project)| project.is_empty())
        .map(|(name, _)| name.clone());

    let mut text = format!(
        "# What InfraPilot may see on this server. Only this file decides; restart the agent after a change:
#   cd {FOLDER} && docker compose restart
# Everything that can be set is described in deploy/agent/agent.example.toml of the repository.

[server]
# The other end of an SSH tunnel that InfraPilot.exe keeps open. SSH encrypts the way there.
url = \"http://127.0.0.1:{REMOTE_PORT}\"
allow_insecure_http = true

[host]
hostname = {}
proc_root = \"/host/proc\"
os_release = \"/host/os-release\"
disks = [{{ name = \"/\", path = \"/var/lib/infrapilot\" }}]

[docker]
enabled = true
projects = {}
containers = {}

# Nothing on this server can be changed. To let people approve restarts, name the containers here:
# [docker.actions]
# \"project/service\" = [\"restart\"]
",
        quoted(&found.host),
        list(projects),
        list(single),
    );
    for (index, site) in sites.iter().enumerate() {
        let host = site.host_str().unwrap_or_default();
        let number = index + 1;
        text += &format!(
            "\n[[checks]]\nid = \"site-{number}\"\nkind = \"http\"\nurl = {}\n",
            quoted(site.as_str())
        );
        if site.scheme() == "https" {
            let port = site.port().unwrap_or(443);
            text += &format!(
                "\n[[checks]]\nid = \"site-{number}-tls\"\nkind = \"tls\"\naddress = {}\n",
                quoted(&format!("{host}:{port}"))
            );
        }
    }
    if logs {
        text += "\n# Secrets, e-mail and IP addresses are removed here, before anything leaves the server.\n[logs]\ncontainers = [\n";
        for (name, _) in &found.containers {
            text += &format!(
                "  {{ container = {}, min_level = \"warn\" }},\n",
                quoted(name)
            );
        }
        text += "]\n";
    }
    text
}

fn sites(text: &str) -> anyhow::Result<Vec<url::Url>> {
    text.split([',', ' '])
        .filter(|part| !part.is_empty())
        .map(|part| {
            let url = if part.contains("://") {
                part.to_owned()
            } else {
                format!("https://{part}")
            };
            let url = url::Url::parse(&url).with_context(|| format!("{part} is not an address"))?;
            anyhow::ensure!(
                matches!(url.scheme(), "http" | "https") && url.host_str().is_some(),
                "{part} is not a web address"
            );
            Ok(url)
        })
        .collect()
}

pub fn load(dir: &Path) -> anyhow::Result<Vec<Connection>> {
    match fs::read_to_string(dir.join("servers.json")) {
        Ok(text) => serde_json::from_str(&text).context("servers.json is damaged"),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(error.into()),
    }
}

fn save(dir: &Path, tunnels: &[(Connection, Tunnel)]) -> anyhow::Result<()> {
    let connections: Vec<&Connection> = tunnels.iter().map(|(c, _)| c).collect();
    let text = serde_json::to_string_pretty(&connections)?;
    Ok(fs::write(dir.join("servers.json"), text)?)
}

fn look(target: &Target) -> anyhow::Result<Found> {
    let output = target.run("sh -s", LOOK.as_bytes())?;
    if !output.status.success() {
        let reason = last_line(&String::from_utf8_lossy(&output.stderr));
        if reason.contains("Host key verification failed") {
            bail!(
                "this computer does not know {target} yet. Run \"ssh {}\" once, compare the fingerprint, then try again",
                target.login
            );
        }
        bail!("cannot sign in to {target} with your SSH keys: {reason}");
    }
    let found = parse_look(&String::from_utf8_lossy(&output.stdout));
    anyhow::ensure!(
        !found.docker.is_empty(),
        "Docker does not answer on {target}, neither directly nor with sudo without a password"
    );
    anyhow::ensure!(found.compose, "Docker Compose is missing on {target}");
    anyhow::ensure!(
        !found.gid.is_empty() && found.gid.chars().all(|c| c.is_ascii_digit()),
        "there is no /var/run/docker.sock on {target}"
    );
    Ok(found)
}

/// Streams the two small images over SSH, so the server needs no registry and builds nothing.
fn send_images(target: &Target, docker: &str, arch: &str) -> anyhow::Result<()> {
    let local = Command::new("docker")
        .args(["image", "inspect", "-f", "{{.Architecture}}"])
        .arg(image("agent"))
        .stdin(Stdio::null())
        .output()?;
    let local = String::from_utf8_lossy(&local.stdout).trim().to_owned();
    let wanted = match arch {
        "x86_64" => "amd64",
        "aarch64" => "arm64",
        other => other,
    };
    anyhow::ensure!(
        local == wanted,
        "the server has another processor type ({wanted}) than the images here ({local})"
    );
    let mut save = Command::new("docker")
        .args(["save", &image("agent"), &image("docker-guard")])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let stream = save.stdout.take().context("docker save has no output")?;
    let load = target
        .ssh()
        .args(["-C", "-T", &target.login, &format!("{docker} load")])
        .stdin(stream)
        .output()?;
    let saved = save.wait()?;
    anyhow::ensure!(
        saved.success() && load.status.success(),
        "the images did not arrive: {}",
        last_line(&String::from_utf8_lossy(&load.stderr))
    );
    Ok(())
}

pub fn connect(
    control: &Control,
    api: &mut Api,
    tunnels: &mut Vec<(Connection, Tunnel)>,
) -> anyhow::Result<()> {
    let target = Target::parse(&ask("Server, like user@host or user@host:port", "")?)?;
    println!("Looking at {target}. Nothing is changed yet.");
    let found = look(&target)?;
    let known = tunnels
        .iter()
        .position(|(c, _)| c.target == target)
        .filter(|_| found.existing);

    println!("\n  Host        {} ({})", found.host, found.arch);
    let names: Vec<&str> = found.containers.iter().map(|(n, _)| n.as_str()).collect();
    println!(
        "  Containers  {}",
        if names.is_empty() {
            "none".into()
        } else {
            names.join(", ")
        }
    );

    if let Some(index) = known {
        if !confirm("\nThe agent is already there. Send the current version and restart it?")? {
            return Ok(());
        }
        send_images(&target, &found.docker, &found.arch)?;
        up(&target, &found.docker)?;
        println!("Updated. Its settings and its key stayed as they were.");
        tunnels[index].0.docker.clone_from(&found.docker);
        return save(control.dir(), tunnels);
    }

    let logs = !found.containers.is_empty()
        && matches!(
            ask(
                "\nCollect warnings and errors from the container logs, without secrets, e-mail and IP addresses? (yes/no)",
                "yes",
            )?
            .as_str(),
            "y" | "yes"
        );
    let sites = sites(&ask(
        "Websites to check, separated by commas (empty for none)",
        "",
    )?)?;
    let settings = agent_file(&found, logs, &sites);
    Config::parse(&settings).context("the settings for the agent are not valid")?;
    let compose = COMPOSE.replace("    # network_mode: host", "    network_mode: host");

    println!("\nThis will happen on {target}:");
    println!(
        "  - two images are loaded: {} and {}",
        image("agent"),
        image("docker-guard")
    );
    println!("  - three files are written to {FOLDER}");
    println!(
        "  - two containers start: the agent (read-only) and docker-guard, the only one with the Docker socket"
    );
    println!("  - port {REMOTE_PORT} opens on 127.0.0.1 of the server while this program runs");
    if found.existing {
        println!("  - the agent that is already there loses its key and its stored data");
    }
    println!("  Other containers and settings are not touched, and InfraPilot cannot change them.");
    if !confirm("\nInstall the agent?")? {
        println!("Nothing was changed.");
        return Ok(());
    }

    api.sign_in(&control.password()?)?;
    println!("Opening the tunnel.");
    tunnels.retain(|(c, _)| c.target != target);
    let tunnel = Tunnel::open(&target, control.agent_port());
    tunnel.wait_until_open(Duration::from_secs(40))?;
    println!("Sending the images.");
    send_images(&target, &found.docker, &found.arch)?;
    if found.existing {
        down(&target, &found.docker)?;
    }
    target.write("compose.yml", &compose)?;
    target.write("agent.toml", &settings)?;
    target.write(
        ".env",
        &format!("DOCKER_GID={}\nINFRAPILOT_VERSION={VERSION}\n", found.gid),
    )?;

    // An earlier attempt may have stopped halfway; its entry still waits for an agent.
    let servers = api.servers()?;
    let waiting = servers
        .iter()
        .find(|s| s.name == found.host && s.status == "pending");
    let (name, server) = if let Some(server) = waiting {
        (server.name.clone(), server.id.clone())
    } else {
        let name = (1..)
            .map(|n| match n {
                1 => found.host.clone(),
                n => format!("{}-{n}", found.host),
            })
            .find(|name| servers.iter().all(|s| s.name != *name))
            .context("no free name")?;
        let id = api.create_server(&name)?;
        (name, id)
    };
    let token = api.enrollment_token(&server)?;
    println!("Registering the agent.");
    target
        .must(
            &format!(
                "cd {FOLDER} && {} compose run --rm -T agent enroll",
                found.docker
            ),
            format!("{token}\n").as_bytes(),
        )
        .context("the agent could not register")?;
    up(&target, &found.docker)?;
    tunnels.push((
        Connection {
            target,
            server: server.clone(),
            docker: found.docker,
        },
        tunnel,
    ));
    save(control.dir(), tunnels)?;

    let deadline = Instant::now() + Duration::from_secs(60);
    while !api
        .servers()?
        .iter()
        .any(|s| s.id == server && s.status == "online")
    {
        anyhow::ensure!(
            Instant::now() < deadline,
            "the agent runs, but no data has arrived yet. Look at its log: cd {FOLDER} && docker compose logs agent"
        );
        thread::sleep(Duration::from_secs(1));
    }
    println!("\n{name} is connected: {}/servers/{server}", control.url());
    Ok(())
}

fn up(target: &Target, docker: &str) -> anyhow::Result<()> {
    target
        .must(
            &format!("cd {FOLDER} && {docker} compose up -d --no-build --force-recreate"),
            b"",
        )
        .context("the agent did not start")?;
    Ok(())
}

fn down(target: &Target, docker: &str) -> anyhow::Result<()> {
    target
        .must(&format!("cd {FOLDER} && {docker} compose down -v"), b"")
        .context("the old agent did not stop")?;
    Ok(())
}

pub fn remove(
    control: &Control,
    api: &mut Api,
    tunnels: &mut Vec<(Connection, Tunnel)>,
) -> anyhow::Result<()> {
    anyhow::ensure!(!tunnels.is_empty(), "no server is connected");
    for (index, (connection, _)) in tunnels.iter().enumerate() {
        println!("  {}  {}", index + 1, connection.target);
    }
    let index = ask("Which one", "")?
        .parse::<usize>()
        .ok()
        .and_then(|n| n.checked_sub(1))
        .filter(|n| *n < tunnels.len())
        .context("there is no such server")?;
    let connection = tunnels[index].0.clone();
    println!(
        "The agent on {} is deleted with its key, settings, stored data and images. What the dashboard has collected stays.",
        connection.target
    );
    if !confirm("Remove it?")? {
        return Ok(());
    }
    api.sign_in(&control.password()?)?;
    down(&connection.target, &connection.docker)?;
    connection.target.must(
        &format!(
            "cd {FOLDER} && rm -f compose.yml agent.toml .env && cd && rmdir {FOLDER}; {} image rm {} {}",
            connection.docker,
            image("agent"),
            image("docker-guard")
        ),
        b"",
    )?;
    api.revoke_agent(&connection.server)?;
    tunnels.remove(index);
    save(control.dir(), tunnels)?;
    println!("Removed.");
    Ok(())
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    const LOOKED: &str = "arch=x86_64\nhost=vps\"1\ndocker=sudo -n docker\ncompose=yes\ngid=988\n\
        container=feloza-api-1|feloza\ncontainer=feloza-db-1|feloza\ncontainer=stalwart|\n\
        container=infrapilot-agent-agent-1|infrapilot-agent\n";

    #[test]
    fn targets_cannot_become_ssh_options() {
        assert_eq!(
            Target::parse("ubuntu@10.0.0.5:2222").unwrap(),
            Target {
                login: "ubuntu@10.0.0.5".into(),
                port: Some(2222)
            }
        );
        assert!(Target::parse("my-vps").is_ok());
        for bad in [
            "",
            "-oProxyCommand=calc",
            "a b",
            "a;id",
            "$(id)@host",
            "host:x",
        ] {
            assert!(Target::parse(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn generated_settings_are_valid_and_read_only() {
        let found = parse_look(LOOKED);
        assert_eq!(found.docker, "sudo -n docker");
        assert_eq!(found.containers.len(), 3);
        let sites = sites("example.com, http://10.0.0.1:8080/health").unwrap();
        let config = Config::parse(&agent_file(&found, true, &sites)).unwrap();
        assert_eq!(config.host.hostname.as_deref(), Some("vps\"1"));
        assert_eq!(config.docker.projects, ["feloza"]);
        assert_eq!(config.docker.containers, ["stalwart"]);
        assert!(config.docker.actions.is_empty() && !config.docker.allow_image_prune);
        assert_eq!(config.logs.containers.len(), 3);
        assert_eq!(config.checks.len(), 3);
    }

    #[test]
    fn a_hostile_container_name_stays_a_name() {
        let found = parse_look("container=x\"]\\nall = true #|\ndocker=reboot; docker\n");
        assert_eq!(found.docker, "");
        let config = Config::parse(&agent_file(&found, true, &[])).unwrap();
        assert!(!config.docker.all);
        assert_eq!(config.docker.containers.len(), 1);
    }

    #[test]
    fn the_agent_shares_the_network_of_the_server() {
        assert!(COMPOSE.contains("    # network_mode: host"));
    }
}
