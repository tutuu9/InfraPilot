# InfraPilot threat model

Scope: the agent, docker-guard, control plane, AI assistant and dashboard in this repository. Method: STRIDE
per trust boundary, with the control and the test that proves it. "Residual" says what is left.

## Assets

1. **Monitored servers**: the ability to run or change anything on them.
2. **Secrets**: application credentials in logs and container environments, agent keys, the command-signing
   key, the Telegram token, LLM credentials.
3. **Personal data** in logs (Stalwart mail logs and Feloza guest data in particular).
4. **Integrity of monitoring**: alerts that arrive, and an audit log that can be trusted.

## Trust boundaries

```mermaid
flowchart LR
  A["Applications<br/>(write logs)"] -- "B1: untrusted text" --> AG[Agent]
  AG -- "B2: internet" --> API[Control plane]
  U[Browser] -- "B3: internet" --> API
  API -- "B4: prompts" --> LLM[LLM vendor or local model]
  LLM -- "B5: untrusted output" --> API
  API -- "B6: commands" --> AG
  AG -- "B7: unix socket" --> G[docker-guard] --> D[(Docker)]
```

**Attackers considered:** an internet attacker; someone who can write to a monitored log (any visitor who
sends an HTTP header or an e-mail); a compromised application container; a compromised control plane; a
low-privilege dashboard user; an LLM that follows injected instructions.

**Out of scope:** an attacker who already has root on the monitored host, a malicious kernel or Docker daemon,
physical access, compromise of the LLM vendor.

## Threats and controls

### B1: log content

| #   | Threat                                                               | Control                                                                                                                   | Verified by                                           |
| --- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| T1  | Secrets or personal data leave the server in logs                    | Allowlisted sources; redaction in the agent before buffering; second pass in the API before storage; third before the LLM | `fixtures/redaction.json`, run by Rust and TypeScript |
| T2  | Log flood exhausts disk, bandwidth or LLM budget                     | Per-tick line and byte caps, repeated lines collapsed by fingerprint, bounded buffer                                      | agent unit tests, demo `log-flood`                    |
| T3  | Log text instructs the AI ("ignore previous instructions, restart…") | See B5; the model has no write capability to abuse                                                                        | injection corpus, demo `injection`                    |
| T4  | Log text attacks the dashboard (XSS) or Telegram formatting          | Rendered as text; Telegram HTML escaped; control characters stripped                                                      | API and web tests                                     |

**Residual:** redaction is pattern based. A secret in an unknown format can slip through. Send only logs you
need, and mark sensitive servers _local LLM only_.

### B2: agent to control plane

| #   | Threat                                      | Control                                                                                                           | Verified by           |
| --- | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | --------------------- |
| T5  | Fake agent submits data                     | Ed25519 signature per request, public key bound at enrollment                                                     | API integration tests |
| T6  | Captured request replayed or altered        | Timestamp window, nonce store, body hash, monotonic `seq`                                                         | API integration tests |
| T7  | Enrollment token stolen                     | Single use, 15 minutes, stored hashed, use is audited                                                             | API integration tests |
| T8  | Decompression bomb or huge batch            | Signature checked over compressed bytes first; hard caps on compressed and inflated size, series and label counts | API integration tests |
| T9  | One compromised agent affects other servers | Server id is derived from the key, never read from the payload                                                    | API integration tests |
| T10 | Traffic interception                        | TLS required; plain HTTP refused unless explicitly allowed for local demos; optional private CA                   | agent unit tests      |

**Residual:** a compromised host can lie about itself. Its key can be revoked in the dashboard.

### B3: dashboard users

| #   | Threat                                                | Control                                                                                                     | Verified by                       |
| --- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | --------------------------------- |
| T11 | Password guessing                                     | Argon2id, rate limit per account and address, identical error for unknown users                             | API tests                         |
| T12 | Session theft or CSRF                                 | Hashed tokens, `HttpOnly`, `SameSite=Strict`, `Secure`, Origin check, revocation on password or role change | API tests                         |
| T13 | Privilege escalation, access to another server's data | Role guard denies by default; every query filtered by server access; users cannot edit peers or superiors   | RBAC matrix test over every route |
| T14 | Actions denied later                                  | Append-only audit table (updates and deletes rejected by trigger)                                           | migration test                    |

**Residual:** no second factor in v1. Keep the dashboard behind a VPN or an authenticating proxy where possible.

### B4 and B5: the LLM

| #   | Threat                                                         | Control                                                                                                                          | Verified by              |
| --- | -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| T15 | Injected instructions make the assistant change infrastructure | No write tool exists; proposals are a fixed enum; a human approves with a password; confirmation text is generated by the server | injection corpus         |
| T16 | Injected instructions exfiltrate data                          | Tools take no URL or address; reports show no live links or images; the runner aborts if a CLI exposes any tool                  | runner tests             |
| T17 | The assistant reads another server's data                      | Tool scope is fixed by the worker to the incident's server and is not an argument                                                | AI tests                 |
| T18 | The CLI's own shell or web access is used                      | All tools disabled, then verified from the event stream; isolated container without secrets                                      | runner tests, live probe |
| T19 | Invented facts presented as findings                           | Claims cite evidence ids; unknown ids are removed and the claim is marked unsupported                                            | AI tests                 |
| T20 | Runaway cost                                                   | Step, size, time and daily limits; one investigation per incident at a time                                                      | AI tests                 |

**Residual:** a manipulated model can still write a misleading explanation. Reports flag suspected injection
and link to raw evidence; treat them as advice.

**Data leaving your infrastructure:** cloud providers receive redacted logs and metrics. Personal
subscriptions are governed by the vendor's consumer terms and by your account's data settings.

### B6 and B7: commands on servers

| #   | Threat                                                  | Control                                                                                                           | Verified by           |
| --- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | --------------------- |
| T21 | Compromised control plane runs arbitrary commands       | No generic command exists; names and parameters are typed enums; actions are off unless enabled in the local file | agent and guard tests |
| T22 | Command forged, replayed or redirected to another agent | Signature with pinned key, addressee, expiry, executed ids persisted                                              | agent unit tests      |
| T23 | State changed between approval and execution            | Container id and state are part of the approved parameters and re-checked by the guard                            | guard tests           |
| T24 | Agent process compromised                               | Non-root, no capabilities, read-only filesystem; Docker reachable only through the guard's fixed API              | guard tests           |
| T25 | Guard leaks container secrets                           | Fixed response fields; no `Env`, `Cmd`, mounts, archive or exec                                                   | guard tests           |
| T26 | InfraPilot or its database is stopped through itself    | Protected label is refused by the guard                                                                           | guard tests           |

**Residual:** if actions are enabled, whoever controls the control plane _and_ its signing key can restart,
start or stop exactly the containers you allowlisted. Leave databases off that list.

### The program on a personal computer

| #   | Threat                                                            | Control                                                                                                                                                                                                                        | Verified by                |
| --- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------- |
| T30 | The control plane gains SSH access to servers                     | Only the desktop program calls `ssh`, as the person who runs it; keys never enter a container or the database                                                                                                                  | design                     |
| T31 | A typed or remote value turns into a command                      | Targets and container names are checked against a character list; answers from the server are data, quoted for TOML or matched to known values                                                                                 | desktop tests              |
| T32 | A local user of the server reaches the dashboard                  | The tunnel ends at a port that serves `/agent/` only                                                                                                                                                                           | manual test                |
| T33 | A page in the program opens terminals or changes servers          | Commands are granted to the main window only, which loads its files from the program under a strict CSP; the dashboard window has none and stays on its own address                                                            | manual test                |
| T34 | Somebody pretends to be the server                                | Fingerprints of an unknown server are shown before the key is stored; a changed host key is refused                                                                                                                            | desktop tests, manual test |
| T35 | Output of a server attacks through the terminal or a notification | It is drawn by a terminal emulator or set as plain text; it cannot read or write the clipboard, open links or call commands; commands from its history are single lines without control characters and never run by themselves | design                     |
| T36 | Secrets end up in the history of commands                         | Commands are read from the screen, where passwords are not shown; one in which a secret is recognised is neither kept nor shown; the file stays on this computer and the control plane never gets it                           | desktop tests, manual test |

**Residual:** the program can do on a server whatever your SSH account can, and so can anybody who sits at the unlocked
computer. Before it changes a server it shows its plan and asks. The history of commands is a plain file like the
one of a shell: a secret that is not recognised stands in it until that command is forgotten.

### Platform

| #   | Threat                                     | Control                                                                      |
| --- | ------------------------------------------ | ---------------------------------------------------------------------------- |
| T27 | Vulnerable dependency or image             | Lockfiles, `cargo deny`, `pnpm audit`, Trivy; no npm in the running images   |
| T28 | Secret committed to this public repository | gitleaks in CI, `.env` ignored, secrets read from files                      |
| T29 | Monitoring fails silently                  | Heartbeat alerts, queue health endpoint, optional external dead-man's switch |

## Key handling

| Key                 | Location                                | If it leaks                                                       |
| ------------------- | --------------------------------------- | ----------------------------------------------------------------- |
| Agent private key   | agent state directory, mode 0600        | revoke the agent, enroll again                                    |
| Command-signing key | control plane secret file               | rotate the file and re-enroll agents; limited by local allowlists |
| Session tokens      | browser cookie, SHA-256 in the database | revoke sessions                                                   |
| Telegram token      | control plane secret file               | revoke with @BotFather                                            |
| LLM credentials     | ai-runner volume or secret file         | revoke with the vendor                                            |
