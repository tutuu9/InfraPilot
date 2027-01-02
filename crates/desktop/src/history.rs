//! Commands a person ran in the terminals of this program, and the history the server itself keeps.
//!
//! The first is a file on this computer. The second is only read and shown. Neither holds a command in which a
//! secret was recognised, and neither goes to the control plane.

use std::{
    collections::{BTreeMap, HashMap},
    fs,
    path::{Path, PathBuf},
    sync::LazyLock,
    time::{SystemTime, UNIX_EPOCH},
};

use anyhow::Context;
use infrapilot_redact::has_secret;
use regex::RegexSet;
use serde::{Deserialize, Serialize};

use crate::{servers::replace, ssh::Target};

/// Per server; the oldest are dropped first.
const MOST: usize = 1000;
const LONGEST: usize = 4000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Entry {
    pub text: String,
    /// Seconds since 1970. Most servers keep no time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<u64>,
    /// Set for a command that ran inside a container.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub container: Option<String>,
}

/// Commands by the id of the server, the oldest first.
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct History(HashMap<String, Vec<Entry>>);

/// Ways to hand a program a secret that do not look like one in a log line.
#[allow(clippy::expect_used)] // Patterns are constants covered by tests.
static SECRET_ARGUMENT: LazyLock<RegexSet> = LazyLock::new(|| {
    RegexSet::new([
        r"(?i)[\w.-]*(?:pass|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential)[\w.-]*=\S",
        r"(?i)(?:^|\s)--?[\w-]*(?:password|passwd|passphrase|pass|secret|token|api-?key|access-?key|secret-?key)\s+[^\s-]",
        r"(?i)\bpass:\S",
        r"\b(?:mysql|mysqldump|mysqladmin|mariadb|mariadb-dump|mariadb-admin)\b.*\s-p\S",
        r"\bsshpass\b.*\s-p",
        r"\bcurl\b.*\s(?:-[a-zA-Z]*[uU]|--user|--proxy-user)[\s=]*[^\s:]*:\S",
        r"\bredis-cli\b.*\s-a\s*\S",
        r"\blogin\b.*\s-p\s*\S",
        r"\bhtpasswd\b.*\s-[a-zA-Z]*b",
        r"\bchpasswd\b",
        r"\b(?:echo|printf)\b.*(?:--password-stdin|--stdin|\bsudo\s+-\w*S)",
    ])
    .expect("constant patterns")
});

pub fn is_secret(text: &str) -> bool {
    has_secret(text) || SECRET_ARGUMENT.is_match(text)
}

/// One line without control characters. Anything else could run by itself when it is put into a terminal.
fn is_plain(text: &str) -> bool {
    !text.trim().is_empty() && text.len() <= LONGEST && !text.contains(char::is_control)
}

fn now() -> Option<u64> {
    let since = SystemTime::now().duration_since(UNIX_EPOCH).ok()?;
    Some(since.as_secs())
}

/// Adds a command, or only renews the time when it was the last one already.
fn push(list: &mut Vec<Entry>, entry: Entry) {
    match list.last_mut() {
        Some(last) if last.text == entry.text && last.container == entry.container => {
            last.at = entry.at.or(last.at);
        }
        _ => list.push(entry),
    }
    let extra = list.len().saturating_sub(MOST);
    list.drain(..extra);
}

fn file(dir: &Path) -> PathBuf {
    dir.join("history.json")
}

impl History {
    pub fn load(dir: &Path) -> anyhow::Result<Self> {
        let file = file(dir);
        match fs::read_to_string(&file) {
            Ok(text) => serde_json::from_str(&text)
                .with_context(|| format!("{} is damaged", file.display())),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(error) => Err(error).with_context(|| format!("cannot read {}", file.display())),
        }
    }

    pub fn save(&self, dir: &Path) -> anyhow::Result<()> {
        // Sorted, so that the file does not change its order with every command.
        let sorted: BTreeMap<_, _> = self.0.iter().collect();
        replace(&file(dir), &serde_json::to_string(&sorted)?).context("cannot save the history")
    }

    /// The newest first.
    pub fn of(&self, server: &str) -> Vec<Entry> {
        let list = self.0.get(server).map(Vec::as_slice).unwrap_or_default();
        list.iter().rev().cloned().collect()
    }

    /// Returns whether the command was kept. One that starts with a space is not, as in most shells.
    pub fn add(&mut self, server: &str, text: &str, container: Option<String>) -> bool {
        let text = text.trim_end();
        if text.starts_with(' ') || !is_plain(text) || is_secret(text) {
            return false;
        }
        let entry = Entry {
            text: text.to_owned(),
            at: now(),
            container,
        };
        push(self.0.entry(server.to_owned()).or_default(), entry);
        true
    }

    /// Forgets one command, however often it was run, or all of a server.
    pub fn forget(&mut self, server: &str, text: Option<&str>) {
        match (text, self.0.get_mut(server)) {
            (Some(text), Some(list)) => list.retain(|entry| entry.text != text),
            _ => {
                self.0.remove(server);
            }
        }
    }
}

/// Only reads, and only what belongs to the account that signs in.
const READ: &str = r#"
for file in ~/.bash_history ~/.zsh_history; do
  [ -r "$file" ] && tail -n 2000 "$file"
done
exit 0
"#;

/// What the shell of the server remembers.
#[derive(Debug, Default, PartialEq, Eq, Serialize)]
pub struct Remote {
    /// The newest first.
    pub entries: Vec<Entry>,
    /// Lines that are not shown because of a secret in them.
    pub hidden: usize,
}

fn parse(text: &str) -> Remote {
    let (mut list, mut hidden) = (Vec::new(), 0);
    let mut at = None;
    let mut in_key = false;
    for line in text.lines() {
        // A key that was pasted into a file with `cat` stands there line by line.
        if line.contains("PRIVATE KEY-----") {
            in_key = line.contains("BEGIN");
            hidden += 1;
            continue;
        }
        if in_key {
            hidden += 1;
            continue;
        }
        // Bash writes the time as a comment above the command.
        if let Some(time) = line.strip_prefix('#').and_then(|t| t.parse::<u64>().ok()) {
            at = Some(time);
            continue;
        }
        // Zsh: `: 1700000000:0;command`.
        let extended = line.strip_prefix(": ").and_then(|rest| {
            let (times, command) = rest.split_once(';')?;
            Some((times.split(':').next()?.parse::<u64>().ok()?, command))
        });
        let (at, text) = match extended {
            Some((time, command)) => (Some(time), command),
            None => (at.take(), line),
        };
        let text = text.trim_end();
        if is_secret(text) {
            hidden += 1;
        } else if is_plain(text) {
            push(
                &mut list,
                Entry {
                    text: text.to_owned(),
                    at,
                    container: None,
                },
            );
        }
    }
    list.reverse();
    Remote {
        entries: list,
        hidden,
    }
}

pub fn of_server(target: &Target) -> anyhow::Result<Remote> {
    let text = target
        .must("sh -s", READ.as_bytes())
        .with_context(|| format!("cannot read the history of {target} with a key"))?;
    Ok(parse(&text))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    fn texts(list: &[Entry]) -> Vec<&str> {
        list.iter().map(|entry| entry.text.as_str()).collect()
    }

    #[test]
    fn commands_are_kept_per_server_and_survive_a_restart() {
        let dir = tempfile::tempdir().unwrap();
        let mut history = History::load(dir.path()).unwrap();
        assert!(history.add("a", "docker ps ", None));
        assert!(history.add("a", "docker ps", None));
        assert!(history.add("a", "ls", Some("web-1".into())));
        assert!(history.add("b", "uptime", None));
        history.save(dir.path()).unwrap();

        let mut history = History::load(dir.path()).unwrap();
        assert_eq!(texts(&history.of("a")), ["ls", "docker ps"]);
        assert!(history.of("a")[0].at.is_some());
        history.forget("a", Some("ls"));
        assert_eq!(texts(&history.of("a")), ["docker ps"]);
        history.forget("a", None);
        assert!(history.of("a").is_empty());
        assert_eq!(texts(&history.of("b")), ["uptime"]);
    }

    #[test]
    fn a_damaged_history_is_an_error_and_not_an_empty_one() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(file(dir.path()), "{[").unwrap();
        assert!(History::load(dir.path()).is_err());
    }

    #[test]
    fn the_oldest_commands_make_room() {
        let mut history = History::default();
        for number in 0..MOST + 5 {
            history.add("a", &format!("echo {number}"), None);
        }
        let list = history.of("a");
        assert_eq!(list.len(), MOST);
        assert_eq!(list[MOST - 1].text, "echo 5");
    }

    #[test]
    fn commands_with_secrets_are_not_kept() {
        // Put together here, so that the search for secrets in this repository does not find it.
        let login = ["me", "hunter2"].join(":");
        let mut history = History::default();
        for secret in [
            "export DB_PASSWORD=hunter2",
            "PGPASSWORD=x psql -h db",
            "APP_SECRET_KEY='a b' ./run",
            "mysql -uroot -phunter2 shop",
            "docker exec db mysqldump -u root -phunter2 shop",
            "sshpass -p hunter2 ssh me@host",
            &format!("curl -u {login} https://example.com"),
            &format!("curl -su {login} https://example.com"),
            &format!("curl -H 'Authorization: Bearer {login}' https://example.com"),
            "redis-cli -a hunter2 ping",
            "docker login -u me -p hunter2",
            "tool --password hunter2",
            "tool --api-key hunter2",
            "echo hunter2 | docker login -u me --password-stdin",
            "echo hunter2 | sudo -S reboot",
            "echo me:hunter2 | chpasswd",
            "htpasswd -bc users me hunter2",
            &format!("psql postgres://{login}@db/shop"),
            "openssl rsa -in key -passin pass:hunter2",
        ] {
            assert!(!history.add("a", secret, None), "{secret}");
        }
        for usual in [
            "ssh -p 2222 me@203.0.113.9",
            "mysql -u root -p shop",
            "mysql -P 3306 -u root",
            "curl -fsSL https://example.com/install.sh",
            "curl -u me https://example.com",
            "docker run -p 80:80 nginx",
            "docker login ghcr.io --password-stdin",
            "cat /etc/passwd",
            "passwd me",
            "git commit -m 'Rotate the token'",
            "docker compose logs --tail 50 api",
        ] {
            assert!(history.add("a", usual, None), "{usual}");
        }
    }

    #[test]
    fn nothing_is_kept_that_could_run_by_itself_or_was_meant_to_be_private() {
        let mut history = History::default();
        for bad in [
            "",
            "   ",
            "ls\nreboot",
            "ls\rid",
            "ls \u{1b}[201~",
            " private",
        ] {
            assert!(!history.add("a", bad, None), "{bad:?}");
        }
        assert!(!history.add("a", &"x".repeat(LONGEST + 1), None));
    }

    #[test]
    fn the_histories_of_bash_and_zsh_are_read() {
        let bash = parse("ls\nls\n#1700000000\ndf -h\n#not a time\nexport TOKEN=abc\n");
        assert_eq!(texts(&bash.entries), ["#not a time", "df -h", "ls"]);
        assert_eq!(bash.entries[1].at, Some(1_700_000_000));
        assert_eq!(bash.entries[2].at, None);
        assert_eq!(bash.hidden, 1);

        let zsh = parse(": 1700000000:0;echo a;b\n: not zsh\n");
        assert_eq!(texts(&zsh.entries), [": not zsh", "echo a;b"]);
        assert_eq!(zsh.entries[1].at, Some(1_700_000_000));
        assert_eq!(parse(""), Remote::default());
    }

    #[test]
    fn a_pasted_private_key_and_escape_codes_of_a_server_are_not_shown() {
        let begin = ["-----BEGIN OPENSSH", "PRIVATE KEY-----"].join(" ");
        let end = ["-----END OPENSSH", "PRIVATE KEY-----"].join(" ");
        let text = format!("cat > key\n{begin}\nshort/line\n{end}\nls\nls \u{1b}]52;c;x\u{7}\n");
        let remote = parse(&text);
        assert_eq!(texts(&remote.entries), ["ls", "cat > key"]);
        assert_eq!(remote.hidden, 3);
    }
}
