//! The system's own ssh, used as the person who runs this program and with the keys it finds.

use std::{
    fmt, fs,
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Output, Stdio},
};

use anyhow::{Context, bail};
use serde::{Deserialize, Serialize};

use crate::process::{command, last_line};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Target {
    pub login: String,
    #[serde(default)]
    pub port: Option<u16>,
    /// A key file, if ssh should not choose by itself.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<PathBuf>,
}

/// How a sign-in without any question went.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SignIn {
    Done,
    /// This computer has never seen the server.
    UnknownHost,
    /// The server shows another key than before. Never offered to be accepted here.
    ChangedHost,
    /// The server answers, but wants something else than the keys it was shown.
    Refused,
    Failed(String),
}

/// The keys a server showed, waiting for a person to accept them.
#[derive(Debug, Clone)]
pub struct HostKeys {
    lines: String,
    pub fingerprints: Vec<String>,
}

impl fmt::Display for Target {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self.port {
            Some(port) => write!(f, "{}:{port}", self.login),
            None => f.write_str(&self.login),
        }
    }
}

pub fn program(name: &str) -> PathBuf {
    let system = Path::new(r"C:\Windows\System32\OpenSSH").join(format!("{name}.exe"));
    if system.is_file() {
        system
    } else {
        name.into()
    }
}

impl Target {
    /// `user@host`, `user@host:port`, a name from the ssh configuration, or the command `ssh user@host -p port`.
    pub fn parse(text: &str) -> anyhow::Result<Self> {
        const FORM: &str = "write it like user@host or user@host:port";
        let port = |text: &str| -> anyhow::Result<u16> {
            text.parse::<u16>()
                .ok()
                .filter(|port| *port > 0)
                .with_context(|| format!("\"{text}\" is not a port"))
        };
        let mut words = text.split_whitespace().peekable();
        words.next_if_eq(&"ssh");
        let (mut address, mut option) = (None, None);
        while let Some(word) = words.next() {
            if word == "-p" {
                option = Some(port(words.next().context("the port is missing")?)?);
            } else if address.replace(word).is_some() {
                bail!(FORM);
            }
        }
        let address = address.context(FORM)?;
        let (login, port) = match address.rsplit_once(':') {
            Some((login, text)) => (login, Some(port(text)?)),
            None => (address, option),
        };
        // It becomes an argument of ssh: a leading dash would be read as an option.
        let safe = !login.starts_with('-')
            && login
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "@._-".contains(c));
        anyhow::ensure!(!login.is_empty() && safe, FORM);
        Ok(Self {
            login: login.to_owned(),
            port,
            key: None,
        })
    }

    /// The part after the @.
    pub fn host(&self) -> &str {
        self.login.rsplit('@').next().unwrap_or(&self.login)
    }

    /// Options that choose the server and the key. The login itself is not among them.
    pub fn options(&self) -> Vec<String> {
        let mut options = Vec::new();
        if let Ok(file) = std::env::var("INFRAPILOT_SSH_CONFIG") {
            options.extend(["-F".into(), file]);
        }
        if let Some(port) = self.port {
            options.extend(["-p".into(), port.to_string()]);
        }
        if let Some(key) = &self.key {
            options.extend(["-i".into(), key.display().to_string()]);
        }
        options
    }

    /// Never asks anything: only keys are tried, and a server that is not known yet is refused.
    pub fn ssh(&self) -> Command {
        let mut command = command(program("ssh"));
        command.args(self.options());
        command.args(["-o", "BatchMode=yes", "-o", "ConnectTimeout=15"]);
        command
    }

    pub fn run(&self, script: &str, input: &[u8]) -> anyhow::Result<Output> {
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

    pub fn must(&self, script: &str, input: &[u8]) -> anyhow::Result<String> {
        let output = self.run(script, input)?;
        if !output.status.success() {
            bail!("{}", last_line(&String::from_utf8_lossy(&output.stderr)));
        }
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    }

    pub fn sign_in(&self) -> anyhow::Result<SignIn> {
        let output = self.run("exit 0", b"")?;
        Ok(if output.status.success() {
            SignIn::Done
        } else {
            judge(&String::from_utf8_lossy(&output.stderr))
        })
    }

    /// Fetches the keys of an unknown server without signing in and without remembering them.
    pub fn host_keys(&self, dir: &Path) -> anyhow::Result<HostKeys> {
        let file = dir.join(format!("host-{}.tmp", crate::servers::new_id()));
        let found = self.fetch_host_keys(&file);
        fs::remove_file(&file).ok();
        found
    }

    fn fetch_host_keys(&self, file: &Path) -> anyhow::Result<HostKeys> {
        let output = command(program("ssh"))
            .args(self.options())
            .args(["-o", "BatchMode=yes", "-o", "ConnectTimeout=15"])
            .args(["-o", "StrictHostKeyChecking=accept-new"])
            .args(["-o", "HashKnownHosts=no", "-o", "UpdateHostKeys=no"])
            // The server is not trusted yet, so it learns nothing about the person.
            .args(["-o", "PubkeyAuthentication=no"])
            .arg("-o")
            .arg(format!("UserKnownHostsFile=\"{}\"", file.display()))
            .args(["-T", &self.login, "exit 0"])
            .stdin(Stdio::null())
            .output()
            .context("cannot run ssh")?;
        let lines = fs::read_to_string(file).unwrap_or_default();
        if lines.trim().is_empty() {
            bail!("{}", last_line(&String::from_utf8_lossy(&output.stderr)));
        }
        let listed = command(program("ssh-keygen"))
            .arg("-lf")
            .arg(file)
            .stdin(Stdio::null())
            .output()
            .context("cannot run ssh-keygen")?;
        let fingerprints: Vec<String> = String::from_utf8_lossy(&listed.stdout)
            .lines()
            .filter_map(|line| {
                let mut words = line.split_whitespace();
                let fingerprint = words.nth(1)?;
                Some(format!(
                    "{fingerprint} {}",
                    words.last().unwrap_or_default()
                ))
            })
            .collect();
        anyhow::ensure!(
            !fingerprints.is_empty(),
            "the key of the server is not readable"
        );
        Ok(HostKeys {
            lines,
            fingerprints,
        })
    }

    /// Remembers exactly the keys that a person has seen and accepted.
    pub fn trust(&self, keys: &HostKeys) -> anyhow::Result<()> {
        let output = command(program("ssh"))
            .args(self.options())
            .args(["-G", &self.login])
            .stdin(Stdio::null())
            .output()
            .context("cannot run ssh")?;
        let settings = String::from_utf8_lossy(&output.stdout).into_owned();
        let home = std::env::home_dir().context("this account has no home folder")?;
        let file = known_hosts(&settings, &home);
        if let Some(folder) = file.parent() {
            fs::create_dir_all(folder)?;
        }
        let known = fs::read_to_string(&file).unwrap_or_default();
        let gap = if known.is_empty() || known.ends_with('\n') {
            ""
        } else {
            "\n"
        };
        fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&file)
            .and_then(|mut open| writeln!(open, "{gap}{}", keys.lines.trim_end()))
            .with_context(|| format!("cannot write {}", file.display()))
    }
}

/// The first file that ssh looks into for this server.
fn known_hosts(settings: &str, home: &Path) -> PathBuf {
    let named = settings
        .lines()
        .find_map(|line| line.strip_prefix("userknownhostsfile "))
        // Several names are separated by spaces; a single one may contain some.
        .map(|names| {
            names
                .split(" ~/")
                .next()
                .unwrap_or(names)
                .trim()
                .trim_matches('"')
        })
        .filter(|name| !name.is_empty() && *name != "none")
        .unwrap_or("~/.ssh/known_hosts");
    match named.strip_prefix("~/") {
        Some(rest) => home.join(rest),
        None => named.into(),
    }
}

fn judge(stderr: &str) -> SignIn {
    if stderr.contains("REMOTE HOST IDENTIFICATION HAS CHANGED") {
        SignIn::ChangedHost
    } else if stderr.contains("Host key verification failed") {
        SignIn::UnknownHost
    } else if stderr.contains("Permission denied")
        || stderr.contains("Too many authentication failures")
    {
        SignIn::Refused
    } else {
        SignIn::Failed(explain(stderr))
    }
}

/// Ssh for Windows words the usual reasons in a way that helps nobody.
fn explain(stderr: &str) -> String {
    let reasons = [
        (
            "Connection refused",
            "nothing answers on this port; check the port and whether SSH is running there",
        ),
        (
            "timed out",
            "there is no answer; check the address and whether the server is on",
        ),
        (
            "Could not resolve hostname",
            "this name is not known; check the spelling",
        ),
    ];
    reasons
        .iter()
        .find(|(sign, _)| stderr.contains(sign))
        .map_or_else(|| last_line(stderr), |(_, words)| (*words).into())
}

/// Keys and names a person can choose from instead of typing them.
#[derive(Debug, Default, PartialEq, Eq, Serialize)]
pub struct Choices {
    pub keys: Vec<PathBuf>,
    pub hosts: Vec<String>,
}

pub fn choices(folder: &Path) -> Choices {
    let mut keys: Vec<PathBuf> = fs::read_dir(folder)
        .into_iter()
        .flatten()
        .filter_map(|entry| Some(entry.ok()?.path()))
        .filter(|path| path.extension().is_some_and(|e| e == "pub"))
        .map(|path| path.with_extension(""))
        .filter(|path| path.is_file())
        .collect();
    keys.sort();
    let config = fs::read_to_string(folder.join("config")).unwrap_or_default();
    let hosts = config
        .lines()
        .filter_map(|line| line.trim().split_once(char::is_whitespace))
        .filter(|(word, _)| word.eq_ignore_ascii_case("host"))
        .flat_map(|(_, names)| names.split_whitespace())
        .filter(|name| Target::parse(name).is_ok())
        .map(str::to_owned)
        .collect();
    Choices { keys, hosts }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn addresses_are_read_the_way_people_write_them() {
        let target = |login: &str, port| Target {
            login: login.into(),
            port,
            key: None,
        };
        for (text, expected) in [
            (
                "ubuntu@10.0.0.5:2222",
                target("ubuntu@10.0.0.5", Some(2222)),
            ),
            ("  ssh root@example.com ", target("root@example.com", None)),
            (
                "ssh -p 2200 root@example.com",
                target("root@example.com", Some(2200)),
            ),
            (
                "ssh root@example.com -p 2200",
                target("root@example.com", Some(2200)),
            ),
            ("my-vps", target("my-vps", None)),
        ] {
            assert_eq!(Target::parse(text).unwrap(), expected, "{text}");
        }
        assert_eq!(Target::parse("a@b.c:22").unwrap().host(), "b.c");
    }

    #[test]
    fn targets_cannot_become_ssh_options_or_commands() {
        for bad in [
            "",
            "ssh",
            "-oProxyCommand=calc",
            "ssh -oProxyCommand=calc host",
            "ssh host reboot",
            "a;id",
            "$(id)@host",
            "host:x",
            "host:0",
            "host -p",
            "host:70000",
        ] {
            assert!(Target::parse(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_changed_host_key_is_not_taken_for_an_unknown_server() {
        let changed = "@@@\n@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @\nHost key verification failed.\n";
        assert_eq!(judge(changed), SignIn::ChangedHost);
        assert_eq!(
            judge("Host key verification failed.\n"),
            SignIn::UnknownHost
        );
        assert_eq!(
            judge("a@b: Permission denied (publickey).\n"),
            SignIn::Refused
        );
        let other = "ssh: connect to host b port 22: Network is unreachable";
        assert_eq!(judge(other), SignIn::Failed(other.into()));
        let closed = "banner exchange: Connection to UNKNOWN port -1: Connection refused";
        assert!(
            matches!(judge(closed), SignIn::Failed(words) if words.starts_with("nothing answers"))
        );
    }

    #[test]
    fn the_known_hosts_file_of_the_configuration_is_used() {
        let home = Path::new("home");
        let usual = home.join(".ssh/known_hosts");
        assert_eq!(known_hosts("", home), usual);
        assert_eq!(
            known_hosts(
                "port 22\nuserknownhostsfile ~/.ssh/known_hosts ~/.ssh/known_hosts2\n",
                home
            ),
            usual
        );
        assert_eq!(
            known_hosts("userknownhostsfile C:/my keys/hosts\n", home),
            Path::new("C:/my keys/hosts")
        );
    }

    #[test]
    fn keys_and_names_are_offered() {
        let dir = tempfile::tempdir().unwrap();
        for name in ["id_ed25519", "id_ed25519.pub", "lonely.pub", "known_hosts"] {
            fs::write(dir.path().join(name), "").unwrap();
        }
        fs::write(
            dir.path().join("config"),
            "Host vps mail\n  User me\nhost *\n",
        )
        .unwrap();
        let found = choices(dir.path());
        assert_eq!(found.keys, [dir.path().join("id_ed25519")]);
        assert_eq!(found.hosts, ["vps", "mail"]);
    }
}
