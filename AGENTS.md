# Guide for coding agents

InfraPilot is self-hosted server monitoring with an assistant that explains incidents and never touches a server
on its own. Rust agents on the servers, a NestJS control plane, a Next.js dashboard. The product, the code, the
documents and the commits are in English.

Read [ARCHITECTURE.md](ARCHITECTURE.md) before changing how parts talk to each other, and
[THREAT_MODEL.md](THREAT_MODEL.md) before changing anything about access, secrets, logs, the assistant or actions.

## Where things are

| Path                  | What                                                                                 |
| --------------------- | ------------------------------------------------------------------------------------ |
| `crates/agent`        | collects, redacts, buffers and sends; runs allowlisted commands                      |
| `crates/docker-guard` | the only process that touches `docker.sock`                                          |
| `crates/protocol`     | wire types and signatures                                                            |
| `crates/redact`       | finds and removes secrets, for the agent and the desktop program                     |
| `crates/desktop`      | `InfraPilot.exe`: servers, SSH terminals, control plane on a personal computer       |
| `apps/desktop`        | the page inside that window (React, Vite)                                            |
| `apps/api`            | HTTP API (`main.ts`) and background worker (`worker.ts`), one image                  |
| `apps/web`            | dashboard                                                                            |
| `apps/ai-runner`      | runs Claude CLI and Codex CLI with every tool switched off                           |
| `packages/contracts`  | Zod schemas, rules, roles and JSON fixtures that both languages are tested on        |
| `demo/`               | demo stand, artificial incidents and the end-to-end test                             |
| `deploy/`             | production Compose files, agent configuration, files embedded in the desktop program |

## Commands

Needs Node 24, pnpm 11, Rust 1.97 and Docker.

```bash
pnpm install
pnpm --filter @infrapilot/contracts build   # first, and after every change in packages/contracts
pnpm lint                                   # pnpm format fixes what it can
pnpm typecheck
pnpm test:deps                              # PostgreSQL and Redis for the API tests
pnpm test
pnpm --filter @infrapilot/api exec vitest run test/alerts.test.ts   # one file
docker compose -f compose.test.yml down     # when done
```

```bash
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
```

The window of `crates/desktop` is for Windows and embeds `apps/desktop/dist`, so build that first with
`pnpm --filter @infrapilot/desktop build`. docker-guard and parts of the agent are for Linux. On Windows and macOS
run the Rust checks in a container (in Git Bash put `MSYS_NO_PATHCONV=1` in front):

```bash
docker run --rm -v "$PWD:/src:ro" -v infrapilot-cargo:/cache -e CARGO_HOME=/cache/home -e CARGO_TARGET_DIR=/cache/target \
  -w /src rust:1.97-alpine sh -c 'apk add -q --no-cache build-base && cargo test --workspace --locked'
```

`pnpm demo:e2e` walks through every artificial incident in about 12 minutes. Run it after changes to ingest,
alerts, notifications, actions or the images; CI runs it as well.

## Rules that must hold

These are the promises of the product. Do not weaken one to make a feature or a test work; ask instead.

1. **The assistant has no capabilities.** It returns JSON, and the worker validates and runs read-only queries.
   Never give a model a shell, a tool of its own, a credential or a way to write. In ai-runner every tool of the
   CLIs stays off, and a run that shows one is aborted.
2. **Logs and everything else from a server are untrusted data**, in prompts, in the interface and in messages.
   Render them as plain text, never as HTML or live links.
3. **Actions need a person.** Off by default, allowed per container in the agent's own file, approved with a
   password, signed, valid once and for a short time. Volumes are never deleted.
4. **Secrets are removed on the server**, before anything is sent. Never log or return secrets.
5. **Only docker-guard talks to Docker** on a monitored server. It is not a proxy: each operation is written out,
   and container environment variables never leave it.
6. **Agents only connect outwards.** Targets of checks come from the local file, never from the control plane.
7. **The control plane never logs in to a server.** Only the desktop program uses SSH, as the person who runs
   it. It shows a plan and gets a yes before it changes a server. Terminals belong to the person: nothing else types
   into them, and the assistant never sees them or their history.

## Conventions

- **A new route** needs an entry with its least role in `apps/api/test/rbac.test.ts`, or the test fails.
- **The wire format** exists twice: `crates/protocol` and `packages/contracts/src/wire.ts`. Change both. Redaction
  and signatures are checked in both languages against `packages/contracts/fixtures`. Agents in use are older than
  the control plane, so new fields are optional.
- **Database changes** go into a new file in `apps/api/migrations`. An applied file is locked by its checksum. SQL is
  written by hand and always parameterised.
- **Lists need a complete order.** Rows written in one transaction share `now()`, so add a tie-breaker.
- **Alerts must stay quiet when nothing is wrong.** Consider late data, the first report of a server and the time
  InfraPilot itself was down.
- **Rust**: no `unsafe`; no `unwrap` or `expect` outside tests. **TypeScript**: Biome decides the style.
- Comments say why, not what. No dead code, no placeholder data in the product.
- A bug fix comes with a test that fails without it. API tests use real PostgreSQL and Redis; Telegram and the
  models are stubs, and tests never call a real one.
- Keep README, ARCHITECTURE, THREAT_MODEL and `docs/DEPLOYMENT.md` true when behaviour changes.

## Working safely

- Do not connect to, change or deploy to a real server unless the person asked for that server.
- The repository is public. No addresses, host names, e-mails, logs or data of real servers in code, tests,
  commits or pull requests. Real secrets live in files that Git ignores.
- Do not publish database ports, and do not touch containers or volumes of other projects on the machine.
- An analysis through Claude CLI or Codex CLI spends the person's own limits. Ask before starting one.

## Git

- Branch from `main` and open a pull request; never push to `main` or force-push. Commit and push only when asked.
- Commit subjects are short and imperative ("Add a launcher for a personal computer"). No tool names, co-author
  lines or generated-by footers in commits and pull requests.
- CI has five jobs: `rust`, `typescript`, `windows`, `scan` and `demo`. All must pass before a merge.
- GitHub Actions are pinned by commit, tools and images by version.
