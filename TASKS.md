# Tasks

Status: `[x]` done and verified, `[ ]` open.

## 1. Foundation
- [x] Repository, feature branch, line endings
- [x] Spike: NestJS 12 dependency injection compiles under TypeScript 7
- [x] Spike: Claude CLI and Codex CLI run without usable tools
- [x] ARCHITECTURE, THREAT_MODEL, TASKS

## 2. Contract and agent
- [ ] `packages/contracts`: wire schemas, API DTOs, AI schemas, shared fixtures
- [ ] `crates/protocol`: types, canonical strings, signatures
- [ ] `crates/docker-guard`: fixed API, field filtering, action policy
- [ ] `crates/agent`: host, containers, checks, TLS, backups, logs
- [ ] Redaction and fingerprinting
- [ ] Offline buffer, retry, clock correction
- [ ] Signed commands: diagnostics

## 3. Backend
- [ ] Migrations, partitions, rollups, retention
- [ ] Accounts, sessions, RBAC, audit
- [ ] Servers, enrollment, signed ingest
- [ ] Query API

## 4. Alerts and incidents
- [ ] Rule engine, hysteresis, late-data guard
- [ ] Deduplication, grouping, reopen, silences
- [ ] Telegram outbox with retry
- [ ] Dead-man's switch

## 5. AI SRE assistant
- [ ] Evidence pack and anomaly detection
- [ ] Tool loop with per-tool validation and scope
- [ ] ai-runner for Claude CLI and Codex CLI
- [ ] Local OpenAI-compatible provider
- [ ] Reports: incident, question, daily, weekly
- [ ] Injection corpus

## 6. Approved actions
- [ ] Proposal, approval, expiry, signing
- [ ] Execution, pre-check and post-check
- [ ] Image clean-up with explicit list

## 7. Dashboard
- [ ] Sign-in, overview, servers, server detail with charts
- [ ] Services, incidents, AI report, approvals
- [ ] Rules, users, audit, enrollment
- [ ] Responsive layout, light and dark themes

## 8. Demo stand
- [ ] Two agents, target services, fake Telegram
- [ ] Chaos scenarios
- [ ] End-to-end script
- [ ] Live runs with Claude CLI and Codex CLI

## 9. Delivery
- [ ] CI: Rust, TypeScript, images, end-to-end, scans
- [ ] Production Compose, systemd units
- [ ] README and docs/DEPLOYMENT.md
- [ ] Pull request

## Later
- Second factor (TOTP or WebAuthn) and per-approval WebAuthn signatures
- E-mail and Slack notifications
- Acknowledge from Telegram
- Published multi-architecture images
