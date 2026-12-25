//! The handful of Docker Engine calls the guard makes.

use std::{path::PathBuf, time::Duration};

use infrapilot_udshttp::{UdsError, UdsRequest, UdsResponse, send};
use serde::{Deserialize, de::DeserializeOwned};
use std::collections::HashMap;

pub const LABEL_PROJECT: &str = "com.docker.compose.project";
pub const LABEL_SERVICE: &str = "com.docker.compose.service";
pub const LABEL_PROTECTED: &str = "dev.infrapilot.protected";

#[derive(Debug)]
pub enum DockerError {
    Transport(UdsError),
    /// Docker answered with an error status and message.
    Status(u16, String),
    Decode(String),
}

impl std::fmt::Display for DockerError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Transport(e) => write!(f, "docker is unreachable: {e}"),
            Self::Status(code, message) => write!(f, "docker answered {code}: {message}"),
            Self::Decode(e) => write!(f, "unexpected docker response: {e}"),
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct ListedContainer {
    pub id: String,
    #[serde(default)]
    pub names: Vec<String>,
    #[serde(default)]
    pub image: String,
    #[serde(default, rename = "ImageID")]
    pub image_id: String,
    #[serde(default)]
    pub labels: Option<HashMap<String, String>>,
    #[serde(default)]
    pub state: String,
}

impl ListedContainer {
    pub fn name(&self) -> &str {
        // Links add extra names such as `/other/alias`; the real one has a single slash.
        self.names
            .iter()
            .map(|n| n.trim_start_matches('/'))
            .find(|n| !n.contains('/'))
            .unwrap_or_default()
    }

    pub fn label(&self, key: &str) -> Option<&str> {
        self.labels.as_ref()?.get(key).map(String::as_str)
    }

    pub fn is_protected(&self) -> bool {
        self.label(LABEL_PROTECTED) == Some("true")
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct Inspect {
    pub state: InspectState,
    #[serde(default)]
    pub restart_count: u64,
    pub host_config: Option<InspectHostConfig>,
    pub config: Option<InspectConfig>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct InspectState {
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub exit_code: i64,
    #[serde(default, rename = "OOMKilled")]
    pub oom_killed: bool,
    pub started_at: Option<String>,
    pub finished_at: Option<String>,
    pub health: Option<InspectHealth>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct InspectHealth {
    #[serde(default)]
    pub status: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct InspectHostConfig {
    #[serde(default)]
    pub nano_cpus: i64,
    pub restart_policy: Option<InspectRestartPolicy>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct InspectRestartPolicy {
    #[serde(default)]
    pub name: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct InspectConfig {
    #[serde(default)]
    pub tty: bool,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub struct RawStats {
    pub cpu_stats: RawCpu,
    pub memory_stats: RawMemory,
    pub networks: Option<HashMap<String, RawNetwork>>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub struct RawCpu {
    pub cpu_usage: RawCpuUsage,
    pub online_cpus: u32,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub struct RawCpuUsage {
    pub total_usage: u64,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub struct RawMemory {
    pub usage: u64,
    pub limit: u64,
    pub stats: HashMap<String, serde_json::Value>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub struct RawNetwork {
    pub rx_bytes: u64,
    pub tx_bytes: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct ListedImage {
    pub id: String,
    #[serde(default)]
    pub repo_tags: Option<Vec<String>>,
    #[serde(default)]
    pub size: i64,
    #[serde(default)]
    pub created: i64,
    #[serde(default)]
    pub labels: Option<HashMap<String, String>>,
}

#[derive(Debug, Clone)]
pub struct Docker {
    socket: PathBuf,
}

impl Docker {
    pub fn new(socket: PathBuf) -> Self {
        Self { socket }
    }

    async fn call(&self, request: UdsRequest<'_>) -> Result<UdsResponse, DockerError> {
        let response = send(&self.socket, request)
            .await
            .map_err(DockerError::Transport)?;
        if response.status < 400 {
            return Ok(response);
        }
        let message = serde_json::from_slice::<serde_json::Value>(&response.body)
            .ok()
            .and_then(|v| v.get("message")?.as_str().map(str::to_owned))
            .unwrap_or_default();
        Err(DockerError::Status(response.status, message))
    }

    async fn get<T: DeserializeOwned>(&self, path: &str) -> Result<T, DockerError> {
        let response = self.call(UdsRequest::get(path)).await?;
        serde_json::from_slice(&response.body).map_err(|e| DockerError::Decode(e.to_string()))
    }

    pub async fn containers(&self) -> Result<Vec<ListedContainer>, DockerError> {
        self.get("/containers/json?all=1").await
    }

    pub async fn inspect(&self, id: &str) -> Result<Inspect, DockerError> {
        self.get(&format!("/containers/{id}/json")).await
    }

    pub async fn stats(&self, id: &str) -> Result<RawStats, DockerError> {
        self.get(&format!(
            "/containers/{id}/stats?stream=false&one-shot=true"
        ))
        .await
    }

    pub async fn logs(
        &self,
        id: &str,
        since: &str,
        tail: u32,
        max_bytes: usize,
    ) -> Result<UdsResponse, DockerError> {
        let path = format!(
            "/containers/{id}/logs?stdout=1&stderr=1&timestamps=1&since={since}&tail={tail}"
        );
        self.call(UdsRequest {
            max_bytes,
            ..UdsRequest::get(&path)
        })
        .await
    }

    pub async fn images(&self) -> Result<Vec<ListedImage>, DockerError> {
        self.get("/images/json").await
    }

    /// `verb` comes from a closed enum, `id` from Docker's own listing.
    pub async fn act(&self, id: &str, verb: infrapilot_config::Verb) -> Result<(), DockerError> {
        let timeout_query = match verb {
            infrapilot_config::Verb::Start => "",
            _ => "?t=10",
        };
        let path = format!("/containers/{id}/{}{timeout_query}", verb.as_str());
        self.call(UdsRequest {
            method: "POST",
            timeout: Duration::from_secs(45),
            ..UdsRequest::get(&path)
        })
        .await
        .map(drop)
    }

    pub async fn remove_image(&self, id: &str) -> Result<(), DockerError> {
        let path = format!("/images/{id}?force=false&noprune=false");
        self.call(UdsRequest {
            method: "DELETE",
            timeout: Duration::from_secs(60),
            ..UdsRequest::get(&path)
        })
        .await
        .map(drop)
    }
}
