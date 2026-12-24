//! Commands from the control plane: a closed list of names with typed parameters.
//!
//! There is deliberately no way to pass a shell command, a path or a network address. Every value that
//! selects something refers to an id or name from the local configuration.

use std::time::Duration;

use infrapilot_config::MinLevel;
use infrapilot_protocol::{
    Command, CommandError, CommandKind, CommandResult, PROTOCOL_VERSION, ServerKey, SignedCommand,
    signing::command_canonical,
};
use infrapilot_udshttp::UdsRequest;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};

use crate::{
    clock::{now_ms, rfc3339_ms},
    collect::{checks, containers::GuardRefusal, host},
    logs::{LogBatch, RawLine, Source},
    process,
    runtime::State,
};

/// Commands older than this are refused even if the control plane asked for more.
const MAX_LIFETIME_MS: i64 = 15 * 60 * 1000;

pub const DIAGNOSTICS: [&str; 7] = [
    "top_processes",
    "filesystem_usage",
    "directory_sizes",
    "container_state",
    "container_logs",
    "run_check",
    "socket_states",
];

type Outcome = Result<Value, CommandError>;

fn fail(code: &str, message: impl ToString) -> CommandError {
    CommandError {
        code: code.to_owned(),
        message: message.to_string(),
    }
}

/// Checks everything that does not depend on local policy: signature, addressee, version and lifetime.
pub fn verify(
    signed: &SignedCommand,
    agent_id: &str,
    key: &ServerKey,
    now: i64,
) -> Result<Command, CommandError> {
    key.verify(
        &command_canonical(agent_id, &signed.payload),
        &signed.signature,
    )
    .map_err(|e| fail("bad_signature", e))?;
    let command: Command =
        serde_json::from_str(&signed.payload).map_err(|e| fail("bad_command", e))?;
    if command.v != PROTOCOL_VERSION {
        return Err(fail("bad_command", "unsupported version"));
    }
    if command.expires_at - command.issued_at > MAX_LIFETIME_MS || now > command.expires_at {
        return Err(fail("expired", "command is no longer valid"));
    }
    Ok(command)
}

fn params<T: DeserializeOwned>(value: &Value) -> Result<T, CommandError> {
    serde_json::from_value(value.clone()).map_err(|e| fail("bad_params", e))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NoParams {}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TopProcesses {
    sort: process::Sort,
    limit: u8,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Directory {
    directory: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ContainerName {
    container: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ContainerLogs {
    container: String,
    lines: u32,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CheckId {
    check: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ContainerAction {
    container: String,
    expected_id: String,
    expected_state: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ImagePrune {
    image_ids: Vec<String>,
}

/// Container names travel in a guard path, so anything outside Docker's own alphabet is refused here too.
fn container_name(name: &str) -> Result<&str, CommandError> {
    let valid = !name.is_empty()
        && name.len() <= 128
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b));
    if valid {
        Ok(name)
    } else {
        Err(fail("bad_params", "invalid container name"))
    }
}

fn guard_error(error: anyhow::Error) -> CommandError {
    match error.downcast_ref::<GuardRefusal>() {
        Some(refusal) => fail(&refusal.code, &refusal.message),
        None => fail("guard_unavailable", format!("{error:#}")),
    }
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> anyhow::Result<T> + Send + 'static,
) -> Result<T, CommandError> {
    match tokio::time::timeout(Duration::from_secs(20), tokio::task::spawn_blocking(work)).await {
        Ok(Ok(result)) => result.map_err(|e| fail("failed", format!("{e:#}"))),
        Ok(Err(_)) => Err(fail("failed", "diagnostic crashed")),
        Err(_) => Err(fail("timeout", "diagnostic took too long")),
    }
}

fn encode(value: impl Serialize) -> Outcome {
    serde_json::to_value(value).map_err(|e| fail("failed", e))
}

async fn diagnostic(state: &State, name: &str, raw: &Value) -> Outcome {
    if !state.config.diagnostics.enabled {
        return Err(fail(
            "not_allowed",
            "diagnostics are disabled on this server",
        ));
    }
    let proc_root = state.config.host.proc_root.clone();
    match name {
        "top_processes" => {
            let p: TopProcesses = params(raw)?;
            encode(
                blocking(move || process::top(&proc_root, p.sort, p.limit.clamp(1, 20) as usize))
                    .await?,
            )
        }
        "filesystem_usage" => {
            let NoParams {} = params(raw)?;
            let disks = state.config.host.disks.clone();
            let rows = blocking(move || {
                Ok(disks
                    .iter()
                    .map(|d| match host::disk_usage(&d.path) {
                        Ok(usage) => json!({ "name": d.name, "usage": usage }),
                        Err(e) => json!({ "name": d.name, "error": e.to_string() }),
                    })
                    .collect::<Vec<_>>())
            })
            .await?;
            encode(rows)
        }
        "directory_sizes" => {
            let p: Directory = params(raw)?;
            let directory = state
                .config
                .diagnostics
                .directories
                .iter()
                .find(|d| d.id == p.directory)
                .ok_or_else(|| fail("not_allowed", "directory is not in the local allowlist"))?;
            let path = directory.path.clone();
            let mut report = blocking(move || process::directory_sizes(&path)).await?;
            for entry in &mut report.entries {
                entry.name = state.redactor.redact(&entry.name);
            }
            encode(report)
        }
        "container_state" => {
            let p: ContainerName = params(raw)?;
            let name = container_name(&p.container)?;
            let all = state.guard()?.containers().await.map_err(guard_error)?;
            let found = all.into_iter().find(|c| c.status.name == name);
            encode(
                found
                    .ok_or_else(|| fail("not_found", "no such container"))?
                    .status,
            )
        }
        "container_logs" => {
            let p: ContainerLogs = params(raw)?;
            let name = container_name(&p.container)?;
            let lines = state
                .guard()?
                .logs(name, "0", p.lines.clamp(1, 200))
                .await
                .map_err(guard_error)?;
            let mut batch = LogBatch::new(&state.redactor, &state.config.logs);
            let source = Source {
                name,
                service: None,
                min_level: MinLevel::Info,
            };
            batch.add(
                &source,
                lines
                    .into_iter()
                    .map(|l| RawLine {
                        ts: rfc3339_ms(&l.ts).unwrap_or(0),
                        text: l.line,
                    })
                    .collect(),
            );
            encode(batch.finish().0)
        }
        "run_check" => {
            let p: CheckId = params(raw)?;
            let check = state
                .config
                .checks
                .iter()
                .find(|c| c.id == p.check)
                .ok_or_else(|| fail("not_allowed", "check is not in the local configuration"))?;
            let client = checks::http_client(
                check.ca_file.as_deref(),
                Duration::from_secs(check.timeout_seconds),
            )
            .map_err(|e| fail("failed", format!("{e:#}")))?;
            encode(checks::run(check, &client).await)
        }
        "socket_states" => {
            let NoParams {} = params(raw)?;
            encode(blocking(move || process::socket_states(&proc_root)).await?)
        }
        _ => Err(fail("unknown_command", "this diagnostic does not exist")),
    }
}

async fn action(state: &State, name: &str, raw: &Value) -> Outcome {
    let guard = state.guard()?;
    match name {
        "container_restart" | "container_start" | "container_stop" => {
            let p: ContainerAction = params(raw)?;
            let verb = name.trim_start_matches("container_");
            let path = format!("/v1/containers/{}/{verb}", container_name(&p.container)?);
            let body = json!({ "expectedId": p.expected_id, "expectedState": p.expected_state });
            guard
                .call(UdsRequest {
                    method: "POST",
                    body: Some(body.to_string().into_bytes()),
                    timeout: Duration::from_secs(60),
                    ..UdsRequest::get(&path)
                })
                .await
                .map_err(guard_error)
        }
        "image_prune_preview" => {
            let NoParams {} = params(raw)?;
            guard
                .call(UdsRequest::get("/v1/images/unused"))
                .await
                .map_err(guard_error)
        }
        "image_prune" => {
            let p: ImagePrune = params(raw)?;
            let valid = |id: &String| {
                id.strip_prefix("sha256:")
                    .is_some_and(|h| h.len() == 64 && h.bytes().all(|b| b.is_ascii_hexdigit()))
            };
            if p.image_ids.is_empty() || p.image_ids.len() > 100 || !p.image_ids.iter().all(valid) {
                return Err(fail("bad_params", "expected 1 to 100 image ids"));
            }
            let (mut removed, mut failed) = (Vec::new(), Vec::new());
            for id in p.image_ids {
                let path = format!("/v1/images/{id}");
                let request = UdsRequest {
                    method: "DELETE",
                    timeout: Duration::from_secs(90),
                    ..UdsRequest::get(&path)
                };
                match guard.call::<Value>(request).await {
                    Ok(image) => removed.push(image),
                    Err(e) => failed.push(json!({ "id": id, "error": guard_error(e) })),
                }
            }
            if removed.is_empty() {
                return Err(fail("failed", "no image could be removed"));
            }
            Ok(json!({ "removed": removed, "failed": failed }))
        }
        _ => Err(fail("unknown_command", "this action does not exist")),
    }
}

/// Runs one verified command. Returns `None` for a command that was already handled.
pub async fn execute(state: &State, command: &Command) -> Option<CommandResult> {
    let started_at = now_ms();
    // Claimed before running: after a crash an action is reported as lost, never run twice.
    let claimed = state.with_buffer(|b| {
        b.claim_command(
            &command.id,
            command.expires_at + MAX_LIFETIME_MS,
            started_at,
        )
    });
    let outcome = match claimed {
        Ok(false) => return None,
        Err(e) => Err(fail("failed", format!("{e:#}"))),
        Ok(true) => match command.kind {
            CommandKind::Diagnostic => diagnostic(state, &command.name, &command.params).await,
            CommandKind::Action => action(state, &command.name, &command.params).await,
        },
    };
    let (data, error) = match outcome {
        Ok(data) => (Some(data), None),
        Err(error) => (None, Some(error)),
    };
    Some(CommandResult {
        ok: error.is_none(),
        error,
        data,
        started_at,
        finished_at: now_ms(),
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use crate::runtime::tests::state;
    use infrapilot_protocol::Keypair;

    const AGENT: &str = "agent-1";

    fn signed(name: &str, kind: &str, params: Value, issued: i64, expires: i64) -> SignedCommand {
        let payload = json!({ "v": 1, "id": "c1", "kind": kind, "name": name, "params": params, "issuedAt": issued, "expiresAt": expires }).to_string();
        let signature =
            Keypair::from_seed([7; 32]).sign_base64(&command_canonical(AGENT, &payload));
        SignedCommand { payload, signature }
    }

    fn key() -> ServerKey {
        ServerKey::from_base64(&Keypair::from_seed([7; 32]).public_key_base64()).unwrap()
    }

    fn code(result: Result<Command, CommandError>) -> String {
        result.unwrap_err().code
    }

    #[test]
    fn valid_command_is_accepted() {
        let s = signed("socket_states", "diagnostic", json!({}), 0, 1000);
        assert_eq!(
            verify(&s, AGENT, &key(), 500).unwrap().name,
            "socket_states"
        );
    }

    #[test]
    fn forged_redirected_expired_and_long_lived_commands_are_refused() {
        let s = signed("container_stop", "action", json!({}), 0, 1000);
        let other =
            ServerKey::from_base64(&Keypair::from_seed([8; 32]).public_key_base64()).unwrap();
        assert_eq!(code(verify(&s, AGENT, &other, 1)), "bad_signature");
        assert_eq!(code(verify(&s, "agent-2", &key(), 1)), "bad_signature");
        let tampered = SignedCommand {
            payload: s.payload.replace("stop", "start"),
            signature: s.signature.clone(),
        };
        assert_eq!(code(verify(&tampered, AGENT, &key(), 1)), "bad_signature");
        assert_eq!(code(verify(&s, AGENT, &key(), 1001)), "expired");
        let eternal = signed("container_stop", "action", json!({}), 0, i64::MAX / 2);
        assert_eq!(code(verify(&eternal, AGENT, &key(), 1)), "expired");
    }

    async fn run(id: &str, kind: CommandKind, name: &str, params: Value) -> Option<CommandResult> {
        let (state, _dir) = state("");
        let command = Command {
            v: 1,
            id: id.into(),
            kind,
            name: name.into(),
            params,
            issued_at: 0,
            expires_at: now_ms() + 1000,
        };
        execute(&state, &command).await
    }

    async fn error(kind: CommandKind, name: &str, params: Value) -> String {
        run("x", kind, name, params)
            .await
            .unwrap()
            .error
            .unwrap()
            .code
    }

    #[tokio::test]
    async fn nothing_outside_the_closed_list_runs() {
        use CommandKind::{Action, Diagnostic};
        for (kind, name, params, expected) in [
            (
                Diagnostic,
                "shell",
                json!({ "cmd": "id" }),
                "unknown_command",
            ),
            // A diagnostic name must not reach an action or the other way round.
            (
                Diagnostic,
                "container_restart",
                json!({}),
                "unknown_command",
            ),
            (Action, "exec", json!({}), "guard_unavailable"),
            (
                Diagnostic,
                "directory_sizes",
                json!({ "directory": "/etc" }),
                "not_allowed",
            ),
            (
                Diagnostic,
                "run_check",
                json!({ "check": "http://169.254.169.254" }),
                "not_allowed",
            ),
            (
                Diagnostic,
                "socket_states",
                json!({ "extra": 1 }),
                "bad_params",
            ),
            (
                Diagnostic,
                "top_processes",
                json!({ "sort": "cpu; rm", "limit": 5 }),
                "bad_params",
            ),
        ] {
            assert_eq!(error(kind, name, params).await, expected, "{name}");
        }
    }

    #[tokio::test]
    async fn a_command_runs_once() {
        let (state, _dir) = state("");
        let command = Command {
            v: 1,
            id: "once".into(),
            kind: CommandKind::Diagnostic,
            name: "filesystem_usage".into(),
            params: json!({}),
            issued_at: 0,
            expires_at: now_ms() + 1000,
        };
        assert!(execute(&state, &command).await.is_some());
        assert!(execute(&state, &command).await.is_none());
    }

    #[test]
    fn container_names_cannot_escape_the_path() {
        for bad in ["", "../x", "a/b", "a?b", "a b", "a%2fb"] {
            assert!(container_name(bad).is_err(), "{bad:?}");
        }
        assert!(container_name("feloza-api-1").is_ok());
    }
}
