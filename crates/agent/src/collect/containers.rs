//! Container state and usage, read through docker-guard.

use std::{collections::HashMap, path::PathBuf, time::Instant};

use anyhow::Context;
use infrapilot_protocol::{ContainerStatus, Metric};
use infrapilot_udshttp::{UdsRequest, send};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::Value;

/// A guard container: the protocol fields plus the CPU limit used for normalisation.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuardContainer {
    #[serde(flatten)]
    pub status: ContainerStatus,
    pub cpu_limit: Option<f64>,
}

#[derive(Debug, Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuardStats {
    pub cpu_total_ns: u64,
    pub online_cpus: u32,
    pub mem_used_bytes: u64,
    pub mem_limit_bytes: u64,
    pub net_rx_bytes: u64,
    pub net_tx_bytes: u64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct GuardLogLine {
    pub ts: String,
    pub line: String,
}

#[derive(Debug, thiserror::Error)]
#[error("{message}")]
pub struct GuardRefusal {
    pub code: String,
    pub message: String,
}

#[derive(Clone)]
pub struct GuardClient {
    socket: PathBuf,
}

impl GuardClient {
    pub fn new(socket: PathBuf) -> Self {
        Self { socket }
    }

    pub async fn call<T: DeserializeOwned>(&self, request: UdsRequest<'_>) -> anyhow::Result<T> {
        let response = send(&self.socket, request).await.context("docker-guard")?;
        if response.status != 200 {
            let body: Value = serde_json::from_slice(&response.body).unwrap_or_default();
            let text = |key: &str| body[key].as_str().unwrap_or("unknown").to_owned();
            return Err(GuardRefusal {
                code: text("code"),
                message: text("message"),
            }
            .into());
        }
        serde_json::from_slice(&response.body).context("unexpected docker-guard response")
    }

    pub async fn containers(&self) -> anyhow::Result<Vec<GuardContainer>> {
        self.call(UdsRequest::get("/v1/containers")).await
    }

    pub async fn stats(&self, name: &str) -> anyhow::Result<GuardStats> {
        self.call(UdsRequest::get(&format!("/v1/containers/{name}/stats")))
            .await
    }

    pub async fn logs(
        &self,
        name: &str,
        since: &str,
        tail: u32,
    ) -> anyhow::Result<Vec<GuardLogLine>> {
        let path = format!("/v1/containers/{name}/logs?since={since}&tail={tail}");
        self.call(UdsRequest::get(&path)).await
    }
}

pub struct ContainerCollector {
    guard: GuardClient,
    previous: HashMap<String, (Instant, GuardStats)>,
}

/// CPU use in percent of what the container may use: its limit, or the whole host without one.
fn cpu_percent(before: &GuardStats, now: &GuardStats, seconds: f64, limit: Option<f64>) -> f64 {
    let cores_used = now.cpu_total_ns.saturating_sub(before.cpu_total_ns) as f64 / 1e9 / seconds;
    let cores = limit.unwrap_or_else(|| f64::from(now.online_cpus.max(1)));
    cores_used / cores * 100.0
}

fn usage_metrics(
    container: &GuardContainer,
    stats: &GuardStats,
    before: Option<&(Instant, GuardStats)>,
    now: Instant,
) -> Vec<Metric> {
    let metric = |n: &str, v| Metric::labelled(n, "container", &container.status.name, v);
    let mut out = vec![metric(
        "container.mem_used_bytes",
        stats.mem_used_bytes as f64,
    )];
    if stats.mem_limit_bytes > 0 {
        let percent = stats.mem_used_bytes as f64 / stats.mem_limit_bytes as f64 * 100.0;
        out.push(metric("container.mem_percent", percent));
    }
    if let Some((at, old)) = before {
        let seconds = now.duration_since(*at).as_secs_f64().max(0.001);
        let per_second = |a: u64, b: u64| a.saturating_sub(b) as f64 / seconds;
        out.push(metric(
            "container.cpu_percent",
            cpu_percent(old, stats, seconds, container.cpu_limit),
        ));
        out.push(metric(
            "container.net_rx_bytes_per_sec",
            per_second(stats.net_rx_bytes, old.net_rx_bytes),
        ));
        out.push(metric(
            "container.net_tx_bytes_per_sec",
            per_second(stats.net_tx_bytes, old.net_tx_bytes),
        ));
    }
    out
}

impl ContainerCollector {
    pub fn new(guard: GuardClient) -> Self {
        Self {
            guard,
            previous: HashMap::new(),
        }
    }

    pub async fn collect(&mut self) -> anyhow::Result<(Vec<ContainerStatus>, Vec<Metric>)> {
        let containers = self.guard.containers().await?;
        let mut tasks = tokio::task::JoinSet::new();
        for container in containers.iter().filter(|c| c.status.state == "running") {
            let (guard, container) = (self.guard.clone(), container.clone());
            tasks.spawn(async move {
                let stats = guard.stats(&container.status.name).await;
                (container, stats, Instant::now())
            });
        }
        let mut metrics = Vec::new();
        let mut current = HashMap::new();
        while let Some(joined) = tasks.join_next().await {
            // A container that stopped in between simply has no sample this time.
            let Ok((container, Ok(stats), at)) = joined else {
                continue;
            };
            let id = container.status.id.clone();
            metrics.extend(usage_metrics(
                &container,
                &stats,
                self.previous.get(&id),
                at,
            ));
            current.insert(id, (at, stats));
        }
        self.previous = current;
        let statuses: Vec<_> = containers.into_iter().map(|c| c.status).collect();
        for c in &statuses {
            metrics.push(Metric::labelled(
                "container.restarts",
                "container",
                &c.name,
                c.restart_count as f64,
            ));
        }
        Ok((statuses, metrics))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cpu_is_relative_to_the_limit() {
        let before = GuardStats {
            online_cpus: 4,
            ..GuardStats::default()
        };
        let now = GuardStats {
            cpu_total_ns: 5_000_000_000,
            ..before
        };
        assert_eq!(cpu_percent(&before, &now, 10.0, Some(0.5)), 100.0);
        assert_eq!(cpu_percent(&before, &now, 10.0, None), 12.5);
        // A restarted container starts counting from zero again.
        assert_eq!(cpu_percent(&now, &before, 10.0, None), 0.0);
    }
}
