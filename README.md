# InfraPilot

Self-hosted monitoring for a handful of servers, with an assistant that explains incidents and never
touches a server on its own.

- **A small Rust agent** reports host and container metrics, HTTP, TCP, TLS and PostgreSQL checks, log lines
  and the age of backups. It only makes outgoing connections, reads what a local file allows, removes secrets
  before sending and keeps data in a local buffer while the connection is down.
- **Alerts without noise**: thresholds with a duration, lost heartbeats, expiring certificates, stale backups,
  error bursts and anomalies. Related alerts share one incident and one Telegram message.
- **An SRE assistant** collects evidence, names possible causes with references to it, suggests checks and
  writes reports. It works with Claude CLI, Codex CLI, a local model or, without any model, fixed rules.
- **Actions need a person.** Restart, start or stop a container and clean up unused images, only where the
  server's own file permits it and only after someone confirms with a password.
- **Several servers and people**: roles (owner, admin, operator, viewer), access per server, an audit log.

The assistant has no shell, no root access and no way to run anything. How that is enforced, also against
instructions hidden in logs, is described in [THREAT_MODEL.md](THREAT_MODEL.md).

## Try it

Needs Docker, Node 24 and pnpm 11. The demo runs on this machine only: two agents, five services and a
stand-in for Telegram.

```bash
pnpm install
pnpm demo:up
```

Open <http://localhost:8480> and sign in as `owner@demo.local`; the password is `OWNER_PASSWORD` in
`demo/.run/control.env`. Then break something:

```bash
pnpm demo:chaos              # list the artificial incidents
pnpm demo:chaos errors on    # feloza-api answers 503
pnpm demo:chaos errors off
```

An alert appears after about a minute, the message at <http://127.0.0.1:8481>. `pnpm demo:e2e` walks through
every incident and checks the outcome (about 12 minutes), `pnpm demo:down` removes everything.

The demo uses the fixed rules, so it needs no account. To use the CLIs you are signed in to on this machine,
start the runner here and point the demo at it:

```bash
pnpm --filter @infrapilot/contracts --filter @infrapilot/ai-runner build
node --env-file=demo/.run/runner.env apps/ai-runner/dist/main.js
```

```bash
DEMO_AI_PROVIDERS=claude-cli,codex-cli,scripted \
DEMO_AI_RUNNER_URL=http://host.docker.internal:8090 \
DEMO_AI_AUTO=false pnpm demo:up --no-build
```

Every analysis then counts against the limits of your own subscription.

## Run it on your own computer

`InfraPilot.exe` is a window with all your servers. A click opens a terminal, signed in with your SSH key. Monitoring is
a switch: it starts everything in Docker Desktop and shows load, containers and alerts of the servers where you set
it up. Build it once in the repository and leave it there:

```powershell
pnpm install; pnpm build
cargo build --release -p infrapilot-desktop; copy target\release\InfraPilot.exe .
```

What it does on a server and where its limits are: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md#on-your-own-computer).

## Run it for real

Follow [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md): the control plane with Docker Compose, then one agent per
server.

## How it fits together

```
 monitored server                                 control plane
 docker.sock ─ docker-guard ─ agent ── HTTPS ──▶  Caddy ─ web, api ─ PostgreSQL, Redis
               (no network)  (read-only)                  worker ─ Telegram
                                                          worker ─ ai-runner or a local model
```

| Path                 | What                                                         |
| -------------------- | ------------------------------------------------------------ |
| `crates/`            | agent, docker-guard, wire protocol, desktop program (Rust)   |
| `apps/desktop`       | the window of `InfraPilot.exe` (React)                       |
| `apps/api`           | HTTP API and background worker (NestJS, PostgreSQL, BullMQ)  |
| `apps/web`           | dashboard (Next.js)                                          |
| `apps/ai-runner`     | runs Claude CLI and Codex CLI with every tool switched off   |
| `packages/contracts` | schemas and fixtures shared by both languages                |
| `demo/`              | the demo, its artificial incidents and the end-to-end test   |
| `deploy/`            | production Compose files, agent configuration, systemd units |

[ARCHITECTURE.md](ARCHITECTURE.md) explains the design, [TASKS.md](TASKS.md) lists what is done and what is
not planned for this version.

## Develop

```bash
pnpm test:deps                 # PostgreSQL and Redis for the tests, on 127.0.0.1 only
pnpm --filter @infrapilot/contracts build
pnpm lint && pnpm typecheck && pnpm test
cargo fmt --all --check && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace
```

docker-guard and parts of the agent are for Linux; on other systems run the Rust tests in a container.

CI runs the same checks, builds and scans the images and walks through the whole demo. **No language model is
called in CI**: tests use a stub, the demo uses the fixed rules.
