# Tasks

Status: `[x]` done and verified, `[ ]` open.

## 1. Foundation

- [x] Repository, feature branch, line endings
- [x] Spike: NestJS 12 dependency injection compiles under TypeScript 7
- [x] Spike: Claude CLI and Codex CLI run without usable tools
- [x] ARCHITECTURE, THREAT_MODEL, TASKS

## 2. Contract and agent

- [x] `packages/contracts`: wire schemas, API DTOs, AI schemas, shared fixtures
- [x] `crates/protocol`: types, canonical strings, signatures
- [x] `crates/docker-guard`: fixed API, field filtering, action policy
- [x] `crates/agent`: host, containers, checks, TLS, backups, logs
- [x] Redaction and fingerprinting
- [x] Offline buffer, retry, clock correction
- [x] Signed commands: diagnostics

## 3. Backend

- [x] Migrations, partitions, rollups, retention
- [x] Accounts, sessions, RBAC, audit
- [x] Servers, enrollment, signed ingest
- [x] Query API

## 4. Alerts and incidents

- [x] Rule engine, hysteresis, late-data guard
- [x] Deduplication, grouping, reopen, silences
- [x] Telegram outbox with retry
- [x] Dead-man's switch

## 5. AI SRE assistant

- [x] Evidence pack and anomaly detection
- [x] Tool loop with per-tool validation and scope
- [x] ai-runner for Claude CLI and Codex CLI
- [x] Local OpenAI-compatible provider
- [x] Reports: incident, question, daily, weekly
- [x] Injection corpus

## 6. Approved actions

- [x] Proposal, approval, expiry, signing
- [x] Execution, pre-check and post-check
- [x] Image clean-up with explicit list

## 7. Dashboard

- [x] Sign-in, overview, servers, server detail with charts
- [x] Services, incidents, AI report, approvals
- [x] Rules, users, audit, enrollment
- [x] Responsive layout, light and dark themes

## 8. Demo stand

- [x] Two agents, target services, fake Telegram
- [x] Chaos scenarios
- [x] End-to-end script
- [x] Live runs with Claude CLI and Codex CLI

## 9. Delivery

- [x] CI: Rust, TypeScript, images, end-to-end, scans
- [x] Production Compose, systemd units
- [x] README and docs/DEPLOYMENT.md
- [x] Pull request

## 10. Personal computer

- [x] Program that starts the control plane and shows the account
- [x] Connect, update and remove a server over SSH, with a plan and a confirmation
- [x] A window with all servers, terminals, container logs and shells, and monitoring as a switch
- [x] Notifications of Windows for alerts while the window is hidden
- [x] History of commands per server, recorded here or read from the server, without secrets
- [x] No alerts about containers retired before monitoring or about InfraPilot's own downtime

## Later

- Second factor (TOTP or WebAuthn) and per-approval WebAuthn signatures
- E-mail and Slack notifications
- Acknowledge from Telegram
- Published multi-architecture images
