//! The list of servers on this computer. It holds addresses, never a password or a key.

use std::{
    fs,
    path::{Path, PathBuf},
};

use anyhow::Context;
use serde::{Deserialize, Serialize};

use crate::ssh::Target;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Server {
    #[serde(default = "new_id")]
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub target: Target,
    /// Set while the server is monitored. Flat, as in the files of version 0.1.
    #[serde(flatten)]
    pub agent: Option<Agent>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Agent {
    /// The id in the control plane.
    pub server: String,
    /// `docker` or `sudo -n docker`.
    pub docker: String,
}

pub fn new_id() -> String {
    let mut bytes = [0; 8];
    // Only has to differ from the other entries of the list.
    getrandom::fill(&mut bytes).ok();
    hex::encode(bytes)
}

fn file(dir: &Path) -> PathBuf {
    dir.join("servers.json")
}

pub fn load(dir: &Path) -> anyhow::Result<Vec<Server>> {
    match fs::read_to_string(file(dir)) {
        Ok(text) => serde_json::from_str(&text)
            .with_context(|| format!("{} is damaged", file(dir).display())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(error).with_context(|| format!("cannot read {}", file(dir).display())),
    }
}

pub fn save(dir: &Path, servers: &[Server]) -> anyhow::Result<()> {
    replace(&file(dir), &serde_json::to_string_pretty(servers)?)
        .context("cannot save the list of servers")
}

/// Replaces a file in one step, so that a crash cannot leave half of it.
pub fn replace(file: &Path, text: &str) -> std::io::Result<()> {
    if let Some(folder) = file.parent() {
        fs::create_dir_all(folder)?;
    }
    let next = file.with_extension("json.new");
    fs::write(&next, text)?;
    fs::rename(&next, file)
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn a_list_from_version_0_1_is_still_read() {
        let dir = tempfile::tempdir().unwrap();
        assert!(load(dir.path()).unwrap().is_empty());
        let old =
            r#"[{"target":{"login":"me@host","port":null},"server":"abc","docker":"docker"}]"#;
        fs::write(file(dir.path()), old).unwrap();
        let mut servers = load(dir.path()).unwrap();
        assert_eq!(servers[0].agent.as_ref().unwrap().server, "abc");
        assert_eq!(servers[0].id.len(), 16);

        servers.push(Server {
            id: new_id(),
            name: Some("Mail".into()),
            target: Target::parse("ssh root@mail -p 2222").unwrap(),
            agent: None,
        });
        save(dir.path(), &servers).unwrap();
        assert_eq!(load(dir.path()).unwrap(), servers);
    }

    #[test]
    fn a_damaged_list_is_an_error_and_not_an_empty_list() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(file(dir.path()), "[{").unwrap();
        assert!(load(dir.path()).is_err());
    }
}
