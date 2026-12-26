//! Installs, updates and removes the agent on a server over SSH.

use std::{
    process::Stdio,
    thread,
    time::{Duration, Instant},
};

use anyhow::{Context, bail};
use infrapilot_config::Config;
use serde::Serialize;

use crate::{
    api::Api,
    control::{VERSION, image},
    process::{command, last_line},
    servers::Agent,
    ssh::Target,
    tunnel::REMOTE_PORT,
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

/// What is on a server, seen without changing anything.
#[derive(Debug, Default, PartialEq, Eq, Serialize)]
pub struct Found {
    pub arch: String,
    pub host: String,
    pub docker: String,
    pub compose: bool,
    pub gid: String,
    /// An agent is installed already.
    pub existing: bool,
    /// Name and Compose project.
    pub containers: Vec<(String, String)>,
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

pub fn look(target: &Target) -> anyhow::Result<Found> {
    let output = target.run("sh -s", LOOK.as_bytes())?;
    if !output.status.success() {
        bail!(
            "cannot sign in to {target}: {}",
            last_line(&String::from_utf8_lossy(&output.stderr))
        );
    }
    let found = parse_look(&String::from_utf8_lossy(&output.stdout));
    anyhow::ensure!(
        !found.docker.is_empty(),
        "Docker does not answer on {target}, neither directly nor with sudo without a password. Monitoring needs it"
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
    let local = command("docker")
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
    let mut save = command("docker")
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

/// Checks everything a person typed before anything happens on the server.
pub fn settings(found: &Found, logs: bool, websites: &str) -> anyhow::Result<String> {
    let settings = agent_file(found, logs, &sites(websites)?);
    Config::parse(&settings).context("the settings for the agent are not valid")?;
    Ok(settings)
}

/// Expects an open tunnel and a signed-in `api`. Returns the entry in the control plane.
pub fn install(
    target: &Target,
    found: &Found,
    settings: &str,
    api: &Api,
    progress: &dyn Fn(&str),
) -> anyhow::Result<Agent> {
    progress("Sending the images");
    send_images(target, &found.docker, &found.arch)?;
    if found.existing {
        progress("Removing the old agent");
        down(target, &found.docker)?;
    }
    progress("Writing the settings");
    let compose = COMPOSE.replace("    # network_mode: host", "    network_mode: host");
    write(target, "compose.yml", &compose)?;
    write(target, "agent.toml", settings)?;
    write(
        target,
        ".env",
        &format!("DOCKER_GID={}\nINFRAPILOT_VERSION={VERSION}\n", found.gid),
    )?;

    progress("Registering the agent");
    // An earlier attempt may have stopped halfway; its entry still waits for an agent.
    let servers = api.servers()?;
    let waiting = servers
        .iter()
        .find(|s| s.name == found.host && s.status == "pending");
    let server = if let Some(server) = waiting {
        server.id.clone()
    } else {
        let name = (1..)
            .map(|n| match n {
                1 => found.host.clone(),
                n => format!("{}-{n}", found.host),
            })
            .find(|name| servers.iter().all(|s| s.name != *name))
            .context("no free name")?;
        api.create_server(&name)?
    };
    let token = api.enrollment_token(&server)?;
    target
        .must(
            &format!(
                "cd {FOLDER} && {} compose run --rm -T agent enroll",
                found.docker
            ),
            format!("{token}\n").as_bytes(),
        )
        .context("the agent could not register")?;
    up(target, &found.docker)?;
    Ok(Agent {
        server,
        docker: found.docker.clone(),
    })
}

pub fn wait_for_data(api: &Api, server: &str) -> anyhow::Result<()> {
    let deadline = Instant::now() + Duration::from_secs(60);
    while !api
        .servers()?
        .iter()
        .any(|s| s.id == server && s.status == "online")
    {
        anyhow::ensure!(
            Instant::now() < deadline,
            "the agent runs, but no data has arrived yet. Look at its log on the server: cd {FOLDER} && docker compose logs agent"
        );
        thread::sleep(Duration::from_secs(1));
    }
    Ok(())
}

/// Settings and key of the agent stay as they are.
pub fn update(target: &Target, found: &Found, progress: &dyn Fn(&str)) -> anyhow::Result<()> {
    progress("Sending the images");
    send_images(target, &found.docker, &found.arch)?;
    progress("Restarting the agent");
    up(target, &found.docker)
}

/// Deletes the agent with its key, settings, stored data and images.
pub fn remove(target: &Target, agent: &Agent) -> anyhow::Result<()> {
    down(target, &agent.docker)?;
    target.must(
        &format!(
            "cd {FOLDER} && rm -f compose.yml agent.toml .env && cd && rmdir {FOLDER}; {} image rm {} {}",
            agent.docker,
            image("agent"),
            image("docker-guard")
        ),
        b"",
    )?;
    Ok(())
}

fn write(target: &Target, name: &str, content: &str) -> anyhow::Result<()> {
    target
        .must(
            &format!("umask 022; mkdir -p {FOLDER} && cat > {FOLDER}/{name}"),
            content.as_bytes(),
        )
        .with_context(|| format!("cannot write {name}"))?;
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

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    const LOOKED: &str = "arch=x86_64\nhost=vps\"1\ndocker=sudo -n docker\ncompose=yes\ngid=988\n\
        container=feloza-api-1|feloza\ncontainer=feloza-db-1|feloza\ncontainer=stalwart|\n\
        container=infrapilot-agent-agent-1|infrapilot-agent\n";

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
