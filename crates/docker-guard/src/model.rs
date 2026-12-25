//! Responses of the guard. Field names match `infrapilot_protocol::ContainerStatus` where they overlap.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Container {
    pub name: String,
    pub id: String,
    pub image: String,
    pub project: Option<String>,
    pub service: Option<String>,
    pub state: String,
    pub health: Option<String>,
    pub restart_count: u64,
    /// Restart policy says it must keep running, so a clean exit is still an outage.
    pub long_running: bool,
    pub exit_code: Option<i64>,
    pub oom_killed: bool,
    pub started_at: Option<String>,
    pub finished_at: Option<String>,
    /// CPU limit in cores, if any.
    pub cpu_limit: Option<f64>,
    pub actions: Vec<String>,
}

/// Raw counters: the agent turns two consecutive samples into rates.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Stats {
    pub cpu_total_ns: u64,
    pub online_cpus: u32,
    pub mem_used_bytes: u64,
    pub mem_limit_bytes: u64,
    pub net_rx_bytes: u64,
    pub net_tx_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LogLine {
    /// RFC 3339 timestamp added by Docker.
    pub ts: String,
    pub stream: String,
    pub line: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UnusedImage {
    pub id: String,
    pub tags: Vec<String>,
    pub size_bytes: u64,
    /// Unix seconds.
    pub created: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Precondition {
    /// Full container id the operator approved.
    pub expected_id: String,
    /// Container state the operator saw.
    pub expected_state: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ErrorBody {
    pub code: String,
    pub message: String,
}
