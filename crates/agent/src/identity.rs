//! The agent's key pair and what it learned at enrollment.

use std::path::{Path, PathBuf};

use anyhow::Context;
use infrapilot_protocol::{Keypair, ServerKey};
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Stored {
    agent_id: String,
    server_id: String,
    /// Pinned at enrollment; commands signed by any other key are ignored.
    command_public_key: String,
    private_key: String,
}

pub struct Identity {
    pub agent_id: String,
    pub keypair: Keypair,
    pub server_key: ServerKey,
}

fn path(state_dir: &Path) -> PathBuf {
    state_dir.join("identity.json")
}

pub fn generate_seed() -> anyhow::Result<[u8; 32]> {
    let mut seed = [0; 32];
    getrandom::fill(&mut seed).map_err(|e| anyhow::anyhow!("no randomness: {e}"))?;
    Ok(seed)
}

pub fn load(state_dir: &Path) -> anyhow::Result<Option<Identity>> {
    let path = path(state_dir);
    let raw = match std::fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e).with_context(|| format!("cannot read {}", path.display())),
    };
    let stored: Stored = serde_json::from_str(&raw).context("identity.json is damaged")?;
    let seed: [u8; 32] = hex::decode(&stored.private_key)
        .ok()
        .and_then(|b| b.try_into().ok())
        .context("identity.json is damaged")?;
    Ok(Some(Identity {
        agent_id: stored.agent_id,
        keypair: Keypair::from_seed(seed),
        server_key: ServerKey::from_base64(&stored.command_public_key)?,
    }))
}

pub fn save(
    state_dir: &Path,
    seed: &[u8; 32],
    response: &infrapilot_protocol::EnrollResponse,
) -> anyhow::Result<()> {
    // Refuse to store a key we could not use later.
    ServerKey::from_base64(&response.command_public_key)?;
    let stored = Stored {
        agent_id: response.agent_id.clone(),
        server_id: response.server_id.clone(),
        command_public_key: response.command_public_key.clone(),
        private_key: hex::encode(seed),
    };
    let temporary = state_dir.join("identity.json.tmp");
    write_private(&temporary, &serde_json::to_vec_pretty(&stored)?)?;
    std::fs::rename(&temporary, path(state_dir)).context("cannot store identity")
}

#[cfg(unix)]
fn write_private(path: &Path, bytes: &[u8]) -> anyhow::Result<()> {
    use std::{io::Write, os::unix::fs::OpenOptionsExt};
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(path)
        .with_context(|| format!("cannot write {}", path.display()))?;
    file.write_all(bytes)?;
    file.sync_all()?;
    Ok(())
}

#[cfg(not(unix))]
fn write_private(path: &Path, bytes: &[u8]) -> anyhow::Result<()> {
    std::fs::write(path, bytes).with_context(|| format!("cannot write {}", path.display()))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_with_private_permissions() {
        let dir = tempfile::tempdir().unwrap();
        assert!(load(dir.path()).unwrap().is_none());
        let seed = generate_seed().unwrap();
        let response = infrapilot_protocol::EnrollResponse {
            agent_id: "a".into(),
            server_id: "s".into(),
            command_public_key: Keypair::from_seed([7; 32]).public_key_base64(),
            server_time: 0,
        };
        save(dir.path(), &seed, &response).unwrap();
        let identity = load(dir.path()).unwrap().unwrap();
        assert_eq!(
            identity.keypair.public_key_base64(),
            Keypair::from_seed(seed).public_key_base64()
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(path(dir.path()))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }
}
