# InfraPilot architecture

InfraPilot is a self-hosted monitoring platform for a small fleet of servers (one VPS up to a few
dozen hosts) with an AI assistant that explains incidents. This document describes how the parts fit
together and why they are shaped this way. Security reasoning lives in [THREAT_MODEL.md](THREAT_MODEL.md).

## Goals and non-goals

| Goals                                                           | Non-goals (v1)                         |
| --------------------------------------------------------------- | -------------------------------------- |
| Observe hosts, containers, endpoints, TLS, logs and backups     | Replace a full APM or log warehouse    |
| Turn related symptoms into one incident and one notification    | Automatic remediation without a human  |
| Explain incidents with evidence the operator can check          | Kubernetes, HA control plane, SSO, 2FA |
| Stay safe when the control plane, the logs or the LLM misbehave | Publishing public container images     |

## System overview

```mermaid
flowchart LR
  subgraph host["Monitored server"]
    sock[(docker.sock)] --- guard["docker-guard<br/>no network"]
    guard -- unix socket --> agent["agent<br/>non-root, read-only"]
    proc["/proc, /sys (ro)"] --> agent
    logs["allowlisted logs (ro)"] --> agent
  end
  subgraph cp["Control plane"]
    caddy["Caddy (TLS)"] --> web["web<br/>Next.js"]
    caddy --> api["api<br/>NestJS"]
    api --> pg[(PostgreSQL)]
    api --> redis[(Redis)]
    worker["worker<br/>NestJS + BullMQ"] --> pg
    worker --> redis
    worker --> runner["ai-runner<br/>Claude CLI / Codex CLI"]
    worker --> local["local LLM<br/>OpenAI-compatible"]
    worker --> tg["Telegram Bot API"]
  end
  agent -- "HTTPS, outbound only, Ed25519-signed" --> caddy
```

| Component                        | Language         | Responsibility                                                                                                 | Has access to                                   |
| -------------------------------- | ---------------- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| `crates/agent`                   | Rust             | Collect, redact, buffer, send; run allowlisted commands                                                        | `/proc`, `/sys`, configured files, guard socket |
| `crates/docker-guard`            | Rust             | The only process that touches `docker.sock`                                                                    | `docker.sock`, no network                       |
| `crates/desktop`, `apps/desktop` | Rust, TypeScript | Optional: `InfraPilot.exe`, a window with your servers, terminals and the control plane on a personal computer | The person's Docker and SSH keys                |
| `crates/redact`                  | Rust             | Finds and removes secrets; shared by the agent and the desktop program                                         | nothing                                         |
| `crates/protocol`                | Rust             | Wire types, canonical strings, signatures                                                                      | nothing                                         |
| `apps/api`                       | TypeScript       | HTTP API, ingest, auth, RBAC, audit                                                                            | PostgreSQL, Redis                               |
| `apps/api` (worker entrypoint)   | TypeScript       | Alerting, rollups, retention, notifications, AI loop                                                           | PostgreSQL, Redis, Telegram, LLM                |
| `apps/ai-runner`                 | TypeScript       | Runs Claude CLI / Codex CLI with every tool disabled                                                           | LLM vendor APIs only                            |
| `apps/web`                       | TypeScript       | Dashboard                                                                                                      | `api` over HTTP                                 |
| `packages/contracts`             | TypeScript       | Zod schemas and JSON fixtures shared by both languages                                                         | nothing                                         |

`api` and `worker` are one image with two entrypoints, so they always agree on the schema.

## Agent

One tick every 15 seconds (`interval_seconds`) produces a snapshot plus the log lines collected since the
previous tick.

- **Host**: CPU, load, memory, swap, disk usage and I/O, network, uptime. Parsed from a configurable
  `proc_root`, so the agent can run in a container and still describe the host.
- **Containers**: state, health, restart count, exit code, CPU, memory, network. Read through docker-guard.
- **systemd units** (optional, native install only): fixed-argument `systemctl show`, never a shell.
- **Checks**: `http`, `tcp`, `tls`, `postgres`. The PostgreSQL check sends an `SSLRequest` and reads the
  one-byte answer, which proves a live server without any credentials.
- **Backups**: newest file matching a glob (age and size), or a JSON status file written by the backup job.
- **Logs**: allowlisted files and containers, rate limited, redacted before they leave the host.

**Targets are local only.** Checks, paths, containers and permitted actions come from the agent's TOML
file. The control plane has no API to add a target, so a compromised control plane cannot turn agents into
a network scanner.

### docker-guard

Mounting `docker.sock` read-only does not make the Docker API read-only: whoever can connect can start a
privileged container. Generic socket proxies that allow `GET /containers/*` still expose container
environment variables (secrets) and `GET /containers/{id}/archive` (any file in the container).

docker-guard therefore is not a proxy. It speaks its own tiny API over a unix socket and builds every
Docker request itself:

| Guard endpoint                      | Docker call          | Limits                                                                |
| ----------------------------------- | -------------------- | --------------------------------------------------------------------- |
| `GET /v1/containers`                | list + inspect       | visible projects only, fixed set of fields, no `Env`, `Cmd` or mounts |
| `GET /v1/containers/{name}/stats`   | one stats sample     | computed numbers only                                                 |
| `GET /v1/containers/{name}/logs`    | logs                 | `[logs]` allowlist, line and byte caps, never `follow`                |
| `GET /v1/images/unused`             | image list           | images no container references                                        |
| `POST /v1/containers/{name}/{verb}` | restart, start, stop | off unless allowlisted per container and verb                         |
| `DELETE /v1/images/{id}`            | remove one image     | off unless enabled, never forced, never volumes                       |

### Offline buffer

Each tick is written to SQLite before it is sent. Ticks carry a monotonically increasing `seq` within an
`epoch` (a UUID created with the buffer). The agent sends the oldest ticks first, up to 40 per batch, and
deletes them only after an acknowledgement. The server stores the last accepted `seq` per agent, so a batch
whose response was lost is recognised and skipped. The buffer is bounded by size and age; the oldest ticks
are dropped first and the drop count is reported.

Retries use exponential backoff with full jitter, capped at 60 seconds.

## Desktop program

`InfraPilot.exe` is a window around the same parts, for Windows. It is built with Tauri: `crates/desktop` holds
everything that acts, `apps/desktop` is the page inside the window.

- **Servers and terminals** need nothing but the `ssh` of the system. A terminal is that `ssh` in a pseudo console,
  signed in with the person's own key. Output waits until the page has drawn it, so a flood of text cannot fill the
  memory.
- **History** keeps the commands typed in these terminals in a file on this computer. The page reads them from the drawn
  screen, not from the keys, so input that a server does not echo is never seen. The history the server keeps itself is
  only read over SSH and shown. Commands with a secret are dropped by the same rules that redact logs, and nothing of it
  reaches the control plane.
- **Monitoring** is a switch. It starts the Compose project with ports on 127.0.0.1 only, runs ai-runner with the
  CLI logins of the person, and keeps one `ssh -R` tunnel per monitored server. The agent sends to the server's own
  loopback address, and the tunnel ends at a Caddy port that serves `/agent/*` and nothing else.
- **Alerts** become notifications of Windows while monitoring is on. The program asks the control plane for the open ones
  and announces only what changed, a wave of them as one.
- **The dashboard** opens in a second window that cannot reach any command of the program.

The control plane itself never gets an SSH key and still never logs in anywhere. The parts that need a window are
compiled on Windows only; the rest of the crate is tested on Linux as well.

## Wire protocol

All agent traffic is outbound HTTPS to `/agent/v1/*`.

1. **Enrollment.** An admin creates a server and receives a one-time token (15 minutes, stored hashed). The
   agent generates an Ed25519 key pair locally, sends the public key with the token, and receives its agent
   id and the server's command-signing public key, which it pins.
2. **Requests.** Every request is signed over
   `infrapilot-v1 \n METHOD \n path \n agentId \n timestamp \n nonce \n sha256(body)`.
   The server rejects a timestamp more than 5 minutes off and remembers nonces for 10 minutes. The body hash
   covers the compressed bytes, so it is checked before anything is decompressed.
3. **Commands.** The agent long-polls. A command is a payload string plus an Ed25519 signature over
   `infrapilot-cmd-v1 \n agentId \n payload`. The agent checks signature, addressee, expiry, reuse and its
   local policy before doing anything.

The server stores only public keys: a leaked database does not let anyone impersonate an agent.

## Backend

### Storage

PostgreSQL is the only durable store. Redis holds queues, nonces and rate-limit counters and can be lost
without losing monitoring data.

| Data             | Resolution    | Default retention | Layout                          |
| ---------------- | ------------- | ----------------- | ------------------------------- |
| `metric_samples` | 15 s          | 7 days            | daily partitions, dropped whole |
| `metric_5m`      | 5 min         | 30 days           | monthly partitions              |
| `metric_1h`      | 1 h           | 400 days          | monthly partitions              |
| `log_entries`    | raw, redacted | 14 days           | daily partitions                |
| incidents, audit | event         | kept              | plain tables                    |

Metric identity (server, name, labels) lives in `metric_series`, so a sample row is only
`(series_id, ts, value)`. Queries pick the coarsest table that still gives enough points for the range.
SQL is written by hand and parameterised; migrations are plain `.sql` files applied under an advisory lock.

### Queues (BullMQ)

| Queue         | Trigger                                    | Job                                                                  |
| ------------- | ------------------------------------------ | -------------------------------------------------------------------- |
| `evaluate`    | after each ingest, deduplicated per server | evaluate alert rules                                                 |
| `maintenance` | scheduled                                  | heartbeat sweep, rollups, partitions, retention, expiry of approvals |
| `notify`      | outbox row created                         | deliver one Telegram message with retries                            |
| `ai`          | incident, operator or schedule             | run one investigation or report                                      |

### Alerts and incidents

- Rule types: metric threshold, metric anomaly, heartbeat, container state, restart loop, failed check, TLS
  expiry, stale backup, log error burst.
- A condition must hold for `forSeconds` before it fires and clear for `clearForSeconds` before it resolves;
  thresholds may use a separate clear value (hysteresis).
- **Deduplication** is enforced by PostgreSQL: a partial unique index allows one firing alert per
  fingerprint (rule, server, subject). Concurrent workers cannot create a second one.
- **Grouping**: alerts on one server within 10 minutes join the same open incident. An alert that returns
  within 10 minutes of recovery reopens its incident instead of creating a new one.
- **Late data never fires alerts.** Ticks replayed from an offline buffer fill the graphs, but rules only
  evaluate fresh ticks.
- **Notifications** use an outbox with a unique dedupe key, so a retried job cannot enqueue the same message
  twice. Telegram `retry_after` is honoured.

A control plane on the same VPS as the workload dies with it. `DEADMAN_URL` makes the worker ping an external
heartbeat service so that silence is noticed.

### Identity and access

Local accounts, Argon2id hashes, random session tokens stored hashed, `HttpOnly` + `SameSite=Strict` cookies,
an Origin check on every state-changing request and login rate limiting.

| Capability                                                  | viewer | operator | admin | owner |
| ----------------------------------------------------------- | :----: | :------: | :---: | :---: |
| See assigned servers, incidents, reports                    |   ✓    |    ✓     |   ✓   |   ✓   |
| Acknowledge, silence, start investigations, run diagnostics |        |    ✓     |   ✓   |   ✓   |
| Propose and approve actions (password required)             |        |    ✓     |   ✓   |   ✓   |
| Manage servers, enrollment, alert rules                     |        |          |   ✓   |   ✓   |
| Read the audit log, manage users below their own role       |        |          |   ✓   |   ✓   |
| Manage admins and owners                                    |        |          |       |   ✓   |

Viewers and operators see only the servers assigned to them unless they are granted all servers.

## AI SRE assistant

```mermaid
sequenceDiagram
  participant W as worker
  participant M as LLM (no tools of its own)
  participant D as PostgreSQL / agent
  W->>D: build evidence pack E1..En (plain code, no LLM)
  loop up to AI_MAX_STEPS
    W->>M: system prompt + transcript + JSON schema
    M-->>W: {"action":"call_tools"} or {"action":"final"}
    W->>W: validate against per-tool schema and server scope
    W->>D: run read-only query or signed diagnostic
  end
  W->>W: validate report, drop unknown evidence ids
  W->>D: store report, optional action proposals
```

The model never executes anything. It returns one JSON object per turn; the worker decides whether the
request is valid and runs it. The same loop drives every provider:

| Provider     | Transport                              | Notes                                                     |
| ------------ | -------------------------------------- | --------------------------------------------------------- |
| `claude-cli` | ai-runner → `claude -p`                | own sign-in or `ANTHROPIC_API_KEY`                        |
| `codex-cli`  | ai-runner → `codex exec`               | own sign-in or `CODEX_API_KEY`                            |
| `local`      | OpenAI-compatible HTTP, e.g. llama.cpp | data stays on your infrastructure                         |
| `scripted`   | in process                             | deterministic, for CI and demos; always labelled "no LLM" |

A server can be marked **local LLM only**; investigations for it refuse to use a cloud provider.

**Without an LLM** the evidence pack is still built and shown, so an outage of the provider degrades the
feature instead of removing it.

### Running agentic CLIs without their tools

Both CLIs normally ship a shell. ai-runner turns that off and then verifies it:

- Claude CLI: `--tools ""`, `--strict-mcp-config`, `--safe-mode`, `--disable-slash-commands`. The first
  stream event lists the active tools; anything other than `StructuredOutput` aborts the run.
- Codex CLI: `--disable shell_tool` alone is **not** enough. In our tests the model still had web access,
  `apply_patch`, a code executor and sub-agents. ai-runner disables every feature reported as enabled by
  `codex features list` and sets `agents.enabled=false`, `web_search="disabled"` and
  `approval_policy="never"` with a read-only sandbox. Any event other than a message or reasoning aborts.
- The container has no database credentials, no Docker access, no project files, a read-only root
  filesystem and an empty working directory. CLI versions are pinned.

## Actions on servers

Off by default. Enabled per container and verb in the agent's own config file.

```mermaid
stateDiagram-v2
  [*] --> proposed: AI or operator
  proposed --> approved: operator + password
  proposed --> rejected
  proposed --> expired: 10 min
  approved --> running: signed command delivered
  approved --> expired
  running --> succeeded: post-check passed
  running --> failed
```

The approval covers a hash of the exact parameters and of the container id and state the operator saw. If
either changed, the agent refuses. The confirmation text is generated from typed parameters, never from
model output. An image clean-up approves an explicit list of image ids; volumes are never touched.
Containers labelled `dev.infrapilot.protected=true` cannot be targeted.

## Frontend

Next.js App Router, TanStack Query polling every 15 seconds (the agent interval, so faster polling would show
nothing new), uPlot for time series. `/api/*` is same-origin, so the session cookie never crosses sites.
Log lines and AI reports are rendered as plain text, never as HTML or Markdown with live links.

## Decisions

| Decision                                                   | Reason                                                                   |
| ---------------------------------------------------------- | ------------------------------------------------------------------------ |
| Push from agent, no inbound port                           | Works behind NAT; nothing new to attack on the server                    |
| Request signatures instead of a bearer token               | No reusable secret in transit or in the database                         |
| Plain PostgreSQL partitions instead of TimescaleDB         | Enough for this scale, one less extension to operate                     |
| Backend-driven JSON loop instead of MCP or native tool use | One audited path for every provider; the model process has no capability |
| Own guard API instead of a Docker proxy                    | A path allowlist still leaks `Env` and files                             |
| Polling UI instead of WebSockets                           | Data changes every 15 seconds; fewer moving parts                        |
