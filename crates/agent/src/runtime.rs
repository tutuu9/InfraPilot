//! The running agent: collection, delivery and commands as independent loops around one buffer.

use std::{
    sync::{Arc, Mutex, PoisonError},
    time::{Duration, Instant},
};

use anyhow::Context;
use infrapilot_config::{CheckKind, Config, names_container};
use infrapilot_protocol::{
    Batch, Capabilities, CheckResult, CommandError, CommandList, IngestResponse, Metric,
    PROTOCOL_VERSION, Tick,
};
use infrapilot_redact::Redactor;
use reqwest::Method;
use tokio::sync::Notify;
use tracing::{error, info, warn};

use crate::{
    buffer::Buffer,
    clock::{now_ms, rfc3339_ms, rfc3339_ns},
    collect::{
        backup, checks,
        containers::{ContainerCollector, GuardClient},
        host::HostCollector,
        systemd,
    },
    commands,
    identity::Identity,
    logs::{LogBatch, RawLine, Source, tail},
    transport::{Backoff, SendError, Transport},
};

const MAX_BATCH_TICKS: usize = 40;
const MAX_BATCH_BYTES: usize = 2 * 1024 * 1024;
const BACKUP_INTERVAL: Duration = Duration::from_secs(60);
pub const STATE_LAST_TICK: &str = "last_tick_at";

pub struct State {
    pub config: Config,
    pub redactor: Redactor,
    guard: Option<GuardClient>,
    buffer: Mutex<Buffer>,
    check_results: Mutex<Vec<CheckResult>>,
    tick_ready: Notify,
}

impl State {
    pub fn new(config: Config) -> anyhow::Result<Self> {
        std::fs::create_dir_all(&config.agent.state_dir)
            .with_context(|| format!("cannot create {}", config.agent.state_dir.display()))?;
        let buffer = Buffer::open(
            &config.agent.state_dir.join("buffer.db"),
            config.buffer.max_megabytes,
            config.buffer.max_age_hours,
        )?;
        let salt = match buffer.get_state("redaction_salt")? {
            Some(salt) => salt,
            None => {
                let salt = hex::encode(crate::identity::generate_seed()?);
                buffer.set_state("redaction_salt", &salt)?;
                salt
            }
        };
        Ok(Self {
            redactor: Redactor::new(salt.as_bytes(), &config.logs.redact_extra)?,
            guard: config
                .docker
                .enabled
                .then(|| GuardClient::new(config.docker.guard_socket.clone())),
            buffer: Mutex::new(buffer),
            check_results: Mutex::default(),
            tick_ready: Notify::new(),
            config,
        })
    }

    /// Runs a short synchronous operation on the buffer; the lock never spans an `await`.
    pub fn with_buffer<T>(&self, work: impl FnOnce(&mut Buffer) -> T) -> T {
        work(&mut self.buffer.lock().unwrap_or_else(PoisonError::into_inner))
    }

    pub fn guard(&self) -> Result<&GuardClient, CommandError> {
        self.guard.as_ref().ok_or_else(|| CommandError {
            code: "guard_unavailable".into(),
            message: "Docker access is not enabled on this server".into(),
        })
    }

    fn capabilities(&self) -> Capabilities {
        Capabilities {
            diagnostics: if self.config.diagnostics.enabled {
                commands::DIAGNOSTICS.map(str::to_owned).to_vec()
            } else {
                Vec::new()
            },
            image_prune: self.config.docker.enabled && self.config.docker.allow_image_prune,
        }
    }
}

/// Runs every configured check on its own schedule.
fn spawn_checks(state: &Arc<State>) -> anyhow::Result<()> {
    for (index, check) in state.config.checks.iter().cloned().enumerate() {
        let client = checks::http_client(
            check
                .ca_file
                .as_deref()
                .filter(|_| check.kind == CheckKind::Http),
            Duration::from_secs(check.timeout_seconds),
        )
        .with_context(|| format!("check {}", check.id))?;
        let state = state.clone();
        tokio::spawn(async move {
            // Spread the first runs so that they do not all start at once.
            tokio::time::sleep(Duration::from_millis(250 * index as u64)).await;
            let mut timer = tokio::time::interval(Duration::from_secs(check.interval()));
            timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                timer.tick().await;
                let mut result = checks::run(&check, &client).await;
                result.message = state.redactor.redact(&result.message);
                let mut pending = state
                    .check_results
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner);
                pending.push(result);
            }
        });
    }
    Ok(())
}

fn check_metrics(results: &[CheckResult]) -> Vec<Metric> {
    results
        .iter()
        .flat_map(|r| {
            let metric = |n: &str, v| Metric::labelled(n, "check", &r.id, v);
            [
                Some(metric("check.up", f64::from(u8::from(r.ok)))),
                r.latency_ms.map(|v| metric("check.latency_ms", v)),
                r.tls.as_ref().map(|t| metric("tls.days_left", t.days_left)),
            ]
            .into_iter()
            .flatten()
        })
        .collect()
}

struct Collector {
    state: Arc<State>,
    host: Option<HostCollector>,
    containers: Option<ContainerCollector>,
    last_backup_check: Option<Instant>,
}

impl Collector {
    fn new(state: Arc<State>) -> Self {
        let host = state
            .config
            .host
            .enabled
            .then(|| HostCollector::new(state.config.host.clone()));
        let containers = state.guard.clone().map(ContainerCollector::new);
        Self {
            state,
            host,
            containers,
            last_backup_check: None,
        }
    }

    async fn collect(&mut self) -> Tick {
        let started = Instant::now();
        let mut tick = Tick {
            ts: now_ms(),
            ..Tick::default()
        };

        if let Some(mut host) = self.host.take() {
            // statvfs can hang on a dead network mount, so it must not block the async runtime.
            let work = tokio::task::spawn_blocking(move || {
                let snapshot = host.collect();
                (host, snapshot)
            });
            match work.await {
                Ok((host, snapshot)) => {
                    self.host = Some(host);
                    tick.host = Some(snapshot.info);
                    tick.metrics.extend(snapshot.metrics);
                    tick.warnings.extend(snapshot.warnings);
                }
                Err(e) => {
                    tick.warnings.push(format!("host collector failed: {e}"));
                    self.host = Some(HostCollector::new(self.state.config.host.clone()));
                }
            }
        }
        if let Some(collector) = &mut self.containers {
            match collector.collect().await {
                Ok((containers, metrics)) => {
                    tick.metrics.extend(metrics);
                    self.collect_logs(&mut tick, Some(&containers)).await;
                    tick.containers = Some(containers);
                }
                Err(e) => {
                    tick.warnings.push(format!("{e:#}"));
                    self.collect_logs(&mut tick, None).await;
                }
            }
        } else {
            self.collect_logs(&mut tick, None).await;
        }
        if !self.state.config.systemd.units.is_empty() {
            match systemd::collect(&self.state.config.systemd.units).await {
                Ok(units) => tick.units = Some(units),
                Err(e) => tick.warnings.push(format!("{e:#}")),
            }
        }

        tick.checks = std::mem::take(
            &mut *self
                .state
                .check_results
                .lock()
                .unwrap_or_else(PoisonError::into_inner),
        );
        tick.metrics.extend(check_metrics(&tick.checks));

        if self
            .last_backup_check
            .is_none_or(|at| at.elapsed() >= BACKUP_INTERVAL)
        {
            self.last_backup_check = Some(Instant::now());
            for config in &self.state.config.backups {
                let status = backup::check(config, now_ms());
                if let Some(at) = status.last_at {
                    let age = (status.ts - at).max(0) as f64 / 1000.0;
                    tick.metrics.push(Metric::labelled(
                        "backup.age_seconds",
                        "backup",
                        &status.id,
                        age,
                    ));
                }
                tick.backups.push(status);
            }
        }

        if let Ok(status) = self.state.with_buffer(|b| b.status()) {
            tick.metrics
                .push(Metric::new("agent.buffered_ticks", status.ticks as f64));
            tick.metrics
                .push(Metric::new("agent.dropped_ticks", status.dropped as f64));
        }
        tick.metrics.push(Metric::new(
            "agent.collect_ms",
            started.elapsed().as_secs_f64() * 1000.0,
        ));
        tick.metrics.retain(|m| m.v.is_finite());
        for warning in &mut tick.warnings {
            *warning = self.state.redactor.redact(warning);
        }
        tick
    }

    async fn collect_logs(
        &self,
        tick: &mut Tick,
        containers: Option<&[infrapilot_protocol::ContainerStatus]>,
    ) {
        let state = &self.state;
        let mut batch = LogBatch::new(&state.redactor, &state.config.logs);
        for file in &state.config.logs.files {
            let key = format!("log:file:{}", file.id);
            let previous = state.with_buffer(|b| b.get_state(&key)).ok().flatten();
            match tail::read_new(
                &file.path,
                previous.as_deref().and_then(tail::Position::parse),
            ) {
                Ok(chunk) => {
                    if chunk.skipped > 0 {
                        tick.warnings
                            .push(format!("log {}: skipped {} bytes", file.id, chunk.skipped));
                    }
                    let source = Source {
                        name: &file.id,
                        service: file.service.as_deref(),
                        min_level: file.min_level,
                    };
                    let ts = tick.ts;
                    batch.add(
                        &source,
                        chunk
                            .lines
                            .into_iter()
                            .map(|text| RawLine { ts, text })
                            .collect(),
                    );
                    save_position(state, &key, &chunk.position.to_string());
                }
                Err(e) => tick.warnings.push(format!("log {}: {e}", file.id)),
            }
        }
        for (config, container) in state.config.logs.containers.iter().flat_map(|config| {
            containers
                .unwrap_or_default()
                .iter()
                .filter(|c| {
                    names_container(
                        &config.container,
                        &c.name,
                        c.project.as_deref(),
                        c.service.as_deref(),
                    )
                })
                .map(move |c| (config, c))
        }) {
            let key = format!("log:container:{}", container.name);
            let previous = state.with_buffer(|b| b.get_state(&key)).ok().flatten();
            // First sight: start now, history is not replayed.
            let Some(since) = previous else {
                save_position(state, &key, &format_ns(i128::from(tick.ts) * 1_000_000));
                continue;
            };
            let Some(guard) = &state.guard else { continue };
            match guard.logs(&container.name, &since, 1000).await {
                Ok(lines) => {
                    let after = parse_ns(&since);
                    let fresh: Vec<_> = lines
                        .into_iter()
                        .filter(|l| rfc3339_ns(&l.ts).is_some_and(|ns| ns > after))
                        .collect();
                    if let Some(last) = fresh.iter().filter_map(|l| rfc3339_ns(&l.ts)).max() {
                        save_position(state, &key, &format_ns(last));
                    }
                    let source = Source {
                        name: &container.name,
                        service: container.service.as_deref(),
                        min_level: config.min_level,
                    };
                    batch.add(
                        &source,
                        fresh
                            .into_iter()
                            .map(|l| RawLine {
                                ts: rfc3339_ms(&l.ts).unwrap_or(tick.ts),
                                text: l.line,
                            })
                            .collect(),
                    );
                }
                Err(e) => tick.warnings.push(format!("log {}: {e:#}", container.name)),
            }
        }
        let (logs, metrics, warning) = batch.finish();
        tick.logs = logs;
        tick.metrics.extend(metrics);
        tick.warnings.extend(warning);
    }
}

fn save_position(state: &State, key: &str, value: &str) {
    if let Err(e) = state.with_buffer(|b| b.set_state(key, value)) {
        warn!(error = %e, "cannot save log position");
    }
}

fn format_ns(ns: i128) -> String {
    format!("{}.{:09}", ns / 1_000_000_000, ns % 1_000_000_000)
}

fn parse_ns(value: &str) -> i128 {
    let (seconds, nanos) = value.split_once('.').unwrap_or((value, "0"));
    seconds.parse::<i128>().unwrap_or(0) * 1_000_000_000 + nanos.parse::<i128>().unwrap_or(0)
}

async fn collect_loop(state: Arc<State>) {
    let interval = Duration::from_secs(state.config.agent.interval_seconds);
    let mut collector = Collector::new(state.clone());
    let mut timer = tokio::time::interval(interval);
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        timer.tick().await;
        let tick = collector.collect().await;
        for warning in &tick.warnings {
            warn!(%warning, "collection problem");
        }
        let stored = state.with_buffer(|b| {
            b.push(&tick, now_ms())?;
            b.set_state(STATE_LAST_TICK, &now_ms().to_string())
        });
        if let Err(e) = stored {
            error!(error = %e, "cannot store tick");
        }
        state.tick_ready.notify_one();
    }
}

async fn send_loop(state: Arc<State>, transport: Arc<Transport>, identity: Arc<Identity>) {
    let mut backoff = Backoff::new();
    let mut max_ticks = MAX_BATCH_TICKS;
    let mut offline_since: Option<Instant> = None;
    loop {
        let (ticks, epoch) = state.with_buffer(|b| {
            let ticks = b.oldest(max_ticks, MAX_BATCH_BYTES).unwrap_or_else(|e| {
                error!(error = %e, "cannot read buffer");
                Vec::new()
            });
            (ticks, b.epoch().to_owned())
        });
        let (Some(first), Some(last)) = (ticks.first().map(|t| t.seq), ticks.last().map(|t| t.seq))
        else {
            // The timeout covers a notification lost to an unreadable buffer.
            tokio::time::timeout(Duration::from_secs(60), state.tick_ready.notified())
                .await
                .ok();
            continue;
        };
        let batch = Batch {
            v: PROTOCOL_VERSION,
            epoch,
            agent_version: env!("CARGO_PKG_VERSION").to_owned(),
            interval_seconds: state.config.agent.interval_seconds,
            capabilities: state.capabilities(),
            ticks,
        };
        let sent = match serde_json::to_vec(&batch) {
            Ok(json) => {
                transport
                    .request::<IngestResponse>(
                        &identity,
                        Method::POST,
                        "/agent/v1/ingest",
                        Some(json),
                    )
                    .await
            }
            Err(e) => Err(SendError::Rejected {
                status: 0,
                message: e.to_string(),
            }),
        };
        let wait = match sent {
            Ok(response) => {
                if let Some(since) = offline_since.take() {
                    info!(seconds = since.elapsed().as_secs(), "connection restored");
                }
                acknowledge(&state, last.min(response.last_seq));
                if response.last_seq >= last {
                    backoff.reset();
                    max_ticks = MAX_BATCH_TICKS;
                    continue;
                }
                // Never delete what the control plane did not confirm.
                warn!(
                    confirmed = response.last_seq,
                    sent = last,
                    "partial acknowledgement"
                );
                backoff.next_delay()
            }
            Err(SendError::Retry { message, after }) => {
                offline_since.get_or_insert_with(Instant::now);
                warn!(%message, "delivery failed, data stays buffered");
                after.unwrap_or_else(|| backoff.next_delay())
            }
            Err(SendError::Unauthorized(message)) => {
                error!(%message, "control plane refused this agent; enroll it again");
                Duration::from_secs(60)
            }
            Err(SendError::Rejected { status, message }) if batch.ticks.len() > 1 => {
                // Find the offending tick by sending one at a time.
                warn!(status, %message, "batch rejected, retrying tick by tick");
                max_ticks = 1;
                Duration::from_millis(200)
            }
            Err(SendError::Rejected { status, message }) => {
                error!(status, %message, seq = first, "tick rejected and dropped");
                acknowledge(&state, first);
                Duration::from_millis(200)
            }
        };
        tokio::time::sleep(wait).await;
    }
}

fn acknowledge(state: &State, seq: u64) {
    if let Err(e) = state.with_buffer(|b| b.acknowledge(seq)) {
        error!(error = %e, "cannot update buffer");
    }
}

async fn command_loop(state: Arc<State>, transport: Arc<Transport>, identity: Arc<Identity>) {
    let mut backoff = Backoff::new();
    loop {
        let polled = transport
            .request::<CommandList>(&identity, Method::GET, "/agent/v1/commands?wait=25", None)
            .await;
        let list = match polled {
            Ok(list) => {
                backoff.reset();
                list.commands
            }
            Err(SendError::Retry { after, .. }) => {
                tokio::time::sleep(after.unwrap_or_else(|| backoff.next_delay())).await;
                continue;
            }
            Err(e) => {
                warn!(error = %e, "command poll failed");
                tokio::time::sleep(Duration::from_secs(60)).await;
                continue;
            }
        };
        for signed in list {
            match commands::verify(
                &signed,
                &identity.agent_id,
                &identity.server_key,
                transport.server_now(),
            ) {
                Err(e) => warn!(code = e.code, message = e.message, "command refused"),
                Ok(command) => {
                    info!(id = command.id, name = command.name, kind = ?command.kind, "running command");
                    let Some(result) = commands::execute(&state, &command).await else {
                        warn!(id = command.id, "command was already handled");
                        continue;
                    };
                    report(&transport, &identity, &command.id, &result).await;
                }
            }
        }
    }
}

async fn report(
    transport: &Transport,
    identity: &Identity,
    id: &str,
    result: &infrapilot_protocol::CommandResult,
) {
    let path = format!("/agent/v1/commands/{id}/result");
    let mut backoff = Backoff::new();
    for _ in 0..5 {
        let Ok(json) = serde_json::to_vec(result) else {
            return;
        };
        match transport
            .request::<serde_json::Value>(identity, Method::POST, &path, Some(json))
            .await
        {
            Err(SendError::Retry { after, .. }) => {
                tokio::time::sleep(after.unwrap_or_else(|| backoff.next_delay())).await;
            }
            Err(e) => {
                warn!(error = %e, id, "result was not accepted");
                return;
            }
            Ok(_) => return,
        }
    }
}

pub async fn run(state: State, transport: Transport, identity: Identity) -> anyhow::Result<()> {
    let (state, transport, identity) = (Arc::new(state), Arc::new(transport), Arc::new(identity));
    spawn_checks(&state)?;
    info!(agent = identity.agent_id, "agent started");
    tokio::select! {
        () = collect_loop(state.clone()) => {}
        () = send_loop(state.clone(), transport.clone(), identity.clone()) => {}
        () = command_loop(state, transport, identity) => {}
        () = shutdown() => info!("stopping"),
    }
    Ok(())
}

#[cfg(unix)]
async fn shutdown() {
    use tokio::signal::unix::{SignalKind, signal};
    match signal(SignalKind::terminate()) {
        Ok(mut terminate) => {
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {}
                _ = terminate.recv() => {}
            }
        }
        Err(_) => drop(tokio::signal::ctrl_c().await),
    }
}

#[cfg(not(unix))]
async fn shutdown() {
    tokio::signal::ctrl_c().await.ok();
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
pub mod tests {
    use super::*;

    /// A state with an empty configuration plus `extra`, living in a temporary directory.
    pub fn state(extra: &str) -> (State, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let raw = format!(
            "{extra}\n[server]\nurl = \"https://x\"\n[agent]\nstate_dir = {:?}\n[host]\ndisks = []\n",
            dir.path().display().to_string()
        );
        (State::new(Config::parse(&raw).unwrap()).unwrap(), dir)
    }

    #[test]
    fn nanosecond_positions_round_trip() {
        let ns = 1_700_000_000_000_000_042_i128;
        assert_eq!(format_ns(ns), "1700000000.000000042");
        assert_eq!(parse_ns(&format_ns(ns)), ns);
    }

    #[tokio::test]
    async fn a_tick_contains_new_log_lines_once() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("app.log");
        std::fs::write(&log, "ERROR old\n").unwrap();
        let extra = format!(
            "logs = {{ files = [{{ id = \"app\", path = {:?} }}] }}",
            log.display().to_string()
        );
        let (state, _state_dir) = state(&extra);
        let mut collector = Collector::new(Arc::new(state));
        assert!(collector.collect().await.logs.is_empty());
        std::fs::write(&log, "ERROR old\nERROR fresh password=abc\n").unwrap();
        let tick = collector.collect().await;
        assert_eq!(tick.logs.len(), 1);
        assert_eq!(tick.logs[0].message, "ERROR fresh password=[secret]");
        assert!(collector.collect().await.logs.is_empty());
    }
}
