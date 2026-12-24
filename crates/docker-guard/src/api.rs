//! Request handling, independent of the transport.

use std::{collections::HashSet, time::SystemTime, time::UNIX_EPOCH};

use infrapilot_config::{Config, DockerConfig, Verb, names_container};
use serde::Serialize;
use serde_json::{Value, json};

use crate::{
    docker::{Docker, DockerError, LABEL_PROJECT, LABEL_PROTECTED, LABEL_SERVICE, ListedContainer},
    logs,
    model::{Container, ErrorBody, Precondition, Stats, UnusedImage},
};

const MAX_LOG_LINES: u32 = 1000;
const MAX_LOG_BYTES: usize = 2 * 1024 * 1024;
const MAX_LINE_BYTES: usize = 8 * 1024;

pub struct Guard {
    policy: DockerConfig,
    log_containers: Vec<String>,
    docker: Docker,
}

pub struct Reply {
    pub status: u16,
    pub body: Value,
}

struct Failure {
    status: u16,
    code: &'static str,
    message: String,
}

impl Failure {
    fn new(status: u16, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: message.into(),
        }
    }

    fn not_found() -> Self {
        // The same answer for "hidden" and "missing", so the guard does not reveal other containers.
        Self::new(404, "not_found", "no such container")
    }
}

impl From<DockerError> for Failure {
    fn from(error: DockerError) -> Self {
        Self::new(502, "docker_error", error.to_string())
    }
}

type Outcome = Result<Value, Failure>;

impl Guard {
    pub fn new(config: &Config) -> Self {
        Self {
            policy: config.docker.clone(),
            log_containers: config
                .logs
                .containers
                .iter()
                .map(|c| c.container.clone())
                .collect(),
            docker: Docker::new(config.docker.docker_socket.clone()),
        }
    }

    pub async fn handle(&self, method: &str, path: &str, query: &str, body: &[u8]) -> Reply {
        match self.route(method, path, query, body).await {
            Ok(body) => Reply { status: 200, body },
            Err(f) => Reply {
                status: f.status,
                body: json!(ErrorBody {
                    code: f.code.to_owned(),
                    message: f.message,
                }),
            },
        }
    }

    async fn route(&self, method: &str, path: &str, query: &str, body: &[u8]) -> Outcome {
        let segments: Vec<&str> = path.trim_matches('/').split('/').collect();
        match (method, segments.as_slice()) {
            ("GET", ["v1", "health"]) => Ok(json!({ "ok": true })),
            ("GET", ["v1", "containers"]) => self.list().await,
            ("GET", ["v1", "containers", name, "stats"]) => self.stats(name).await,
            ("GET", ["v1", "containers", name, "logs"]) => self.logs(name, query).await,
            ("POST", ["v1", "containers", name, verb]) => self.act(name, verb, body).await,
            ("GET", ["v1", "images", "unused"]) => to_json(self.unused_images().await?),
            ("DELETE", ["v1", "images", id]) => self.remove_image(id).await,
            _ => Err(Failure::new(404, "unknown_route", "no such endpoint")),
        }
    }

    fn visible(&self, c: &ListedContainer) -> bool {
        self.policy
            .is_visible(c.name(), c.label(LABEL_PROJECT), c.label(LABEL_SERVICE))
    }

    fn verbs(&self, c: &ListedContainer) -> Vec<Verb> {
        if c.is_protected() {
            return Vec::new();
        }
        self.policy
            .allowed_verbs(c.name(), c.label(LABEL_PROJECT), c.label(LABEL_SERVICE))
            .into_iter()
            .collect()
    }

    /// Resolves a caller-supplied name against Docker's listing, so the name itself never reaches Docker.
    async fn find(&self, name: &str) -> Result<ListedContainer, Failure> {
        self.docker
            .containers()
            .await?
            .into_iter()
            .find(|c| c.name() == name && self.visible(c))
            .ok_or_else(Failure::not_found)
    }

    async fn describe(&self, listed: &ListedContainer) -> Result<Container, Failure> {
        let inspect = self.docker.inspect(&listed.id).await?;
        let running = inspect.state.status == "running";
        let real_time = |t: Option<String>| t.filter(|t| !t.starts_with("0001-"));
        Ok(Container {
            name: listed.name().to_owned(),
            id: listed.id.clone(),
            image: listed.image.clone(),
            project: listed.label(LABEL_PROJECT).map(str::to_owned),
            service: listed.label(LABEL_SERVICE).map(str::to_owned),
            health: inspect
                .state
                .health
                .map(|h| h.status)
                .filter(|s| !s.is_empty() && s != "none"),
            restart_count: inspect.restart_count,
            long_running: inspect
                .host_config
                .as_ref()
                .and_then(|h| h.restart_policy.as_ref())
                .is_some_and(|p| matches!(p.name.as_str(), "always" | "unless-stopped")),
            exit_code: (!running).then_some(inspect.state.exit_code),
            oom_killed: inspect.state.oom_killed,
            started_at: real_time(inspect.state.started_at),
            finished_at: real_time(inspect.state.finished_at),
            state: inspect.state.status,
            cpu_limit: inspect
                .host_config
                .map(|h| h.nano_cpus)
                .filter(|n| *n > 0)
                .map(|n| n as f64 / 1e9),
            actions: self
                .verbs(listed)
                .into_iter()
                .map(|v| v.as_str().to_owned())
                .collect(),
        })
    }

    async fn list(&self) -> Outcome {
        let mut out = Vec::new();
        for listed in self.docker.containers().await? {
            if !self.visible(&listed) {
                continue;
            }
            match self.describe(&listed).await {
                Ok(container) => out.push(container),
                // Removed between list and inspect.
                Err(f) if f.message.contains("answered 404") => {}
                Err(f) => return Err(f),
            }
        }
        out.sort_by(|a, b| a.name.cmp(&b.name));
        to_json(out)
    }

    async fn stats(&self, name: &str) -> Outcome {
        let container = self.find(name).await?;
        let raw = self.docker.stats(&container.id).await?;
        // `docker stats` subtracts the page cache the kernel can drop at any time.
        let cache = ["inactive_file", "total_inactive_file"]
            .iter()
            .find_map(|k| raw.memory_stats.stats.get(*k)?.as_u64())
            .unwrap_or(0);
        let networks = raw.networks.unwrap_or_default();
        to_json(Stats {
            cpu_total_ns: raw.cpu_stats.cpu_usage.total_usage,
            online_cpus: raw.cpu_stats.online_cpus,
            mem_used_bytes: raw.memory_stats.usage.saturating_sub(cache),
            mem_limit_bytes: raw.memory_stats.limit,
            net_rx_bytes: networks.values().map(|n| n.rx_bytes).sum(),
            net_tx_bytes: networks.values().map(|n| n.tx_bytes).sum(),
        })
    }

    async fn logs(&self, name: &str, query: &str) -> Outcome {
        let container = self.find(name).await?;
        let project = container.label(LABEL_PROJECT);
        let service = container.label(LABEL_SERVICE);
        let allowed = self
            .log_containers
            .iter()
            .any(|entry| names_container(entry, container.name(), project, service));
        if !allowed {
            return Err(Failure::new(
                403,
                "logs_not_allowed",
                "logs of this container are not in the local allowlist",
            ));
        }
        let (since, tail) = parse_log_query(query)?;
        let tty = self
            .docker
            .inspect(&container.id)
            .await?
            .config
            .is_some_and(|c| c.tty);
        let response = self
            .docker
            .logs(&container.id, &since, tail, MAX_LOG_BYTES)
            .await?;
        to_json(logs::decode(&response.body, !tty, MAX_LINE_BYTES))
    }

    async fn act(&self, name: &str, verb: &str, body: &[u8]) -> Outcome {
        let verb = Verb::parse(verb)
            .ok_or_else(|| Failure::new(404, "unknown_route", "no such endpoint"))?;
        let expected: Precondition = serde_json::from_slice(body)
            .map_err(|e| Failure::new(400, "bad_request", e.to_string()))?;
        let container = self.find(name).await?;
        if container.is_protected() {
            return Err(Failure::new(
                403,
                "protected",
                format!("container is labelled {LABEL_PROTECTED}"),
            ));
        }
        if !self.verbs(&container).contains(&verb) {
            return Err(Failure::new(
                403,
                "action_not_allowed",
                format!("{} is not enabled for this container", verb.as_str()),
            ));
        }
        let before = self.describe(&container).await?;
        if before.id != expected.expected_id || before.state != expected.expected_state {
            return Err(Failure::new(
                409,
                "state_changed",
                format!(
                    "container is now {} ({}), approval was for {} ({})",
                    before.state,
                    short(&before.id),
                    expected.expected_state,
                    short(&expected.expected_id)
                ),
            ));
        }
        self.docker.act(&container.id, verb).await?;
        let after = self.describe(&container).await?;
        Ok(json!({ "before": before, "after": after }))
    }

    async fn unused_images(&self) -> Result<Vec<UnusedImage>, Failure> {
        if !self.policy.allow_image_prune {
            return Err(Failure::new(
                403,
                "action_not_allowed",
                "image clean-up is not enabled on this server",
            ));
        }
        let used: HashSet<String> = self
            .docker
            .containers()
            .await?
            .into_iter()
            .map(|c| c.image_id)
            .collect();
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_secs() as i64);
        let newest_allowed = now - self.policy.prune_min_age_hours as i64 * 3600;
        let mut images: Vec<UnusedImage> = self
            .docker
            .images()
            .await?
            .into_iter()
            .filter(|i| !used.contains(&i.id) && i.created <= newest_allowed)
            .filter(|i| {
                i.labels
                    .as_ref()
                    .and_then(|l| l.get(LABEL_PROTECTED))
                    .is_none_or(|v| v != "true")
            })
            .map(|i| UnusedImage {
                id: i.id,
                tags: i.repo_tags.unwrap_or_default(),
                size_bytes: i.size.max(0) as u64,
                created: i.created,
            })
            .collect();
        images.sort_by_key(|i| std::cmp::Reverse(i.size_bytes));
        Ok(images)
    }

    async fn remove_image(&self, id: &str) -> Outcome {
        // Only an id the guard itself would list as unused right now can be removed.
        let image = self
            .unused_images()
            .await?
            .into_iter()
            .find(|i| i.id == id)
            .ok_or_else(|| {
                Failure::new(409, "state_changed", "image is in use, too recent or gone")
            })?;
        self.docker.remove_image(&image.id).await?;
        to_json(image)
    }
}

fn to_json(value: impl Serialize) -> Outcome {
    serde_json::to_value(value).map_err(|e| Failure::new(500, "encode", e.to_string()))
}

fn short(id: &str) -> &str {
    id.get(..12).unwrap_or(id)
}

fn parse_log_query(query: &str) -> Result<(String, u32), Failure> {
    let mut since = "0".to_owned();
    let mut tail = 200;
    for pair in query.split('&').filter(|p| !p.is_empty()) {
        match pair.split_once('=') {
            // Seconds with an optional fraction, the format Docker accepts for `since`.
            Some(("since", v))
                if v.len() <= 32
                    && v.bytes().all(|b| b.is_ascii_digit() || b == b'.')
                    && v.parse::<f64>().is_ok() =>
            {
                since = v.to_owned();
            }
            Some(("tail", v)) => {
                tail = v
                    .parse::<u32>()
                    .map_err(|_| Failure::new(400, "bad_request", "tail must be a number"))?
                    .clamp(1, MAX_LOG_LINES);
            }
            _ => return Err(Failure::new(400, "bad_request", "unsupported query")),
        }
    }
    Ok((since, tail))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn log_query_is_strict() {
        assert!(parse_log_query("follow=1").is_err());
        assert!(parse_log_query("since=1;rm").is_err());
        assert!(parse_log_query("since=1&tail=x").is_err());
        let (since, tail) = parse_log_query("since=1700000000.123456789&tail=999999")
            .ok()
            .unwrap();
        assert_eq!(
            (since.as_str(), tail),
            ("1700000000.123456789", MAX_LOG_LINES)
        );
    }
}
