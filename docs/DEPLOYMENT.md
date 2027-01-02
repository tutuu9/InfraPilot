# Deployment

Two parts: one control plane, and one agent on every server you want to watch. Nothing here logs in to your
servers; you run each step yourself.

## Before you start

- **Where to put the control plane.** Best on a different machine than the ones it watches. On the same server
  it works too, but then nobody tells you when that server is gone: set `DEADMAN_URL` to an outside service
  such as healthchecks.io.
- **Size.** 2 CPU cores, 2 GB of memory and 10 GB of disk are a reasonable start for a few servers. Building
  the images needs about 4 GB of memory; see [Building elsewhere](#building-elsewhere) for a small server.
- **Needed:** Docker 27 or later with Compose, a domain name, ports 80 and 443 or an existing reverse proxy.
- **There is no second factor yet.** Put the dashboard behind a VPN or an authenticating proxy if you can.
  Agents only need the paths under `/agent/`.

## 1. Control plane

```bash
git clone https://github.com/tutuu9/InfraPilot.git
cd InfraPilot/deploy
./setup.sh
```

`setup.sh` creates `.env` and random secrets in `secrets/` ([what they are](../deploy/secrets/README.md)).
In `.env`, set `PUBLIC_URL`, `SITE_ADDRESS` and `OWNER_EMAIL`, then:

```bash
docker compose up -d --build --wait
cat secrets/owner_password
```

Open the address, sign in and change the password under your name. Changing it signs out every other session.

### Behind a reverse proxy you already have

If something else owns ports 80 and 443, use the second address block in `.env`. InfraPilot then listens on
`127.0.0.1:8480` without TLS and your proxy forwards the domain there. For Caddy that is
`reverse_proxy 127.0.0.1:8480`; for nginx also pass the address of the visitor:

```nginx
location / {
    proxy_pass http://127.0.0.1:8480;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    client_max_body_size 4m;
}
```

`TRUSTED_PROXIES` lists who may name the visitor's address. The value in the example covers proxies that reach
the port through Docker's own networks. Do not widen it to the internet: sign-in limits rely on it.

### Telegram

1. Create a bot with @BotFather and write its token to `secrets/telegram_bot_token`.
2. Send the bot a message, open `https://api.telegram.org/bot<token>/getUpdates` and copy `chat.id` into
   `TELEGRAM_CHAT_ID` in `.env`.
3. Run `docker compose up -d --force-recreate api worker`.

A message is delivered at least once: if Telegram takes it but the answer gets lost, it can arrive twice.

### Assistant

`AI_PROVIDERS` lists what may be used, the first one by default. A provider that is not listed cannot be
chosen, so leave out the cloud ones if redacted logs must not leave your machines.

| Provider     | What it needs                                                                            |
| ------------ | ---------------------------------------------------------------------------------------- |
| `scripted`   | nothing; fixed rules without a model                                                     |
| `claude-cli` | `COMPOSE_PROFILES=ai` and a login or `ANTHROPIC_API_KEY`                                 |
| `codex-cli`  | `COMPOSE_PROFILES=ai` and a login or `CODEX_API_KEY`                                     |
| `local`      | `AI_LOCAL_URL` of an OpenAI-compatible server, for example `llama-server` from llama.cpp |

For the CLIs, either put the API key into `secrets/ai.env`, or sign in by hand. InfraPilot never sees the
login; it stays in a volume of the runner:

```bash
docker compose --profile ai up -d --build ai-runner
docker compose exec ai-runner claude auth login
docker compose exec ai-runner codex login --device-auth
```

A personal subscription is meant for your own use and shares its limits with everything else you do. For a
team, use API keys. Redacted logs and metrics go to the vendor, so check the data settings of the account.

`AI_DAILY_LIMIT` caps the analyses per day. `AI_AUTO_INVESTIGATE=false` leaves them to a click.

## 2. An agent on a server

In the dashboard choose **Servers → Add a server**. The page shows these steps with your address and token:

```bash
git clone https://github.com/tutuu9/InfraPilot.git
cd InfraPilot/deploy/agent
cp agent.example.toml agent.toml
echo "DOCKER_GID=$(stat -c %g /var/run/docker.sock)" > .env
```

Edit `agent.toml`. It is the only place that decides what InfraPilot may see and do on this server; the
control plane cannot change it. Start small:

```toml
[server]
url = "https://pilot.example.com"

[host]
hostname = "vps-1"
proc_root = "/host/proc"
os_release = "/host/os-release"
disks = [{ name = "/", path = "/var/lib/infrapilot" }]

[docker]
enabled = true
projects = ["feloza", "affine"]
containers = ["stalwart"]

[[checks]]
id = "website"
kind = "http"
url = "https://example.com/health"

[[checks]]
id = "mail-tls"
kind = "tls"
address = "mail.example.com:993"

[logs]
containers = [{ container = "feloza/api", min_level = "warn" }]
```

`docker compose ls` and `docker ps` show the names. Check the file, enroll with the one-time token from the
dashboard, start:

```bash
docker compose build
docker compose run --rm --no-deps agent check-config
docker compose run --rm agent enroll
docker compose up -d
```

The token works once and for 15 minutes. The agent swaps it for a key of its own that never leaves the server.
No port has to be opened.

**Services that listen on 127.0.0.1 only:** uncomment `network_mode: host` for the agent in `compose.yml`.

**Backups:** mount the folder read-only in `compose.yml` and describe it under `[[backups]]`. The agent
looks at names, sizes and times, not at the content. Files must be reachable for user 65532; if they are not,
let the backup job write a small status file instead: `{"finished_at": "2026-01-31T03:00:00Z", "ok": true,
"size_bytes": 123456}` and use `status_file`.

**Logs:** secrets, e-mail and IP addresses are replaced on the server before sending. Add patterns of your own
with `redact_extra`, and look at the Logs tab after the first day.

### Allow actions

Off by default. To let people approve a restart, name the container and the verb:

```toml
[docker.actions]
"feloza/api" = ["restart"]
```

Leave databases and mail servers off this list unless you mean it. Then `docker compose restart`. Whoever
holds both the control plane and its signing key can do exactly what is listed here and nothing else.

### Without containers

The agent also runs as a systemd service, which is the only way to watch systemd units. Build the two static
programs and install them:

```bash
docker build -f crates/Dockerfile --target agent -t infrapilot-agent:0.1.0 .
docker build -f crates/Dockerfile --target docker-guard -t infrapilot-docker-guard:0.1.0 .
for name in agent docker-guard; do
  id=$(docker create infrapilot-$name:0.1.0)
  docker cp "$id:/usr/local/bin/infrapilot-$name" .
  docker rm "$id"
  sudo install -m 0755 "infrapilot-$name" /usr/local/bin/
done

sudo groupadd --system --gid 65532 infrapilot
sudo useradd --system --gid infrapilot --no-create-home --shell /usr/sbin/nologin infrapilot
sudo useradd --system --gid docker --no-create-home --shell /usr/sbin/nologin infrapilot-guard
sudo install -D -m 0644 deploy/agent/agent.example.toml /etc/infrapilot/agent.toml
sudo install -m 0644 deploy/agent/systemd/*.service /etc/systemd/system/
```

In `/etc/infrapilot/agent.toml` remove `proc_root` and `os_release` (the defaults fit here), set
`disks = [{ name = "/", path = "/" }]`, add for example `[systemd] units = ["ssh.service"]`, then:

```bash
sudo install -d -o infrapilot -g infrapilot -m 0700 /var/lib/infrapilot
sudo -u infrapilot infrapilot-agent enroll
sudo systemctl daemon-reload
sudo systemctl enable --now infrapilot-docker-guard infrapilot-agent
```

Leave out docker-guard when `docker.enabled` is false.

## On your own computer

`InfraPilot.exe` is a program for Windows with all your servers in one window. It needs the OpenSSH client and WebView2,
which are part of Windows 11. Docker Desktop is only needed for monitoring.

**Add a server** with the address you use for SSH. The key is found the way `ssh` finds it, or you choose one. If this
computer has not seen the server before, its fingerprint is shown and you confirm it. A server whose host key has
changed is refused. The list is kept in `.infrapilot` in your home folder; passwords are never stored.

**Terminal** signs you in and opens a shell in a tab. If a server takes no key, `ssh` asks for the password there.
Ctrl+C copies a selection and interrupts when nothing is selected; Ctrl+V pastes. The right mouse button copies a
selection, or pastes when there is none. For a monitored server the logs of a container and a shell inside it are one
click away as well.

**History** shows the commands of a server, beside the terminal and on the page of the server. A click puts one into the
terminal without running it.

- _Recorded here_ are the commands you ran in the terminals of this program. They are read from the screen after Enter, so
  a password that is asked for is never among them. Full-screen programs, container logs and prompts other than those of
  a shell are left out, and so is a command that starts with a space. The last 1000 of each server are kept in
  `.infrapilot/history.json` until you forget them or take the server off the list.
- _From the server_ reads `~/.bash_history` and `~/.zsh_history` of your account there. It needs a key, changes nothing and
  is not stored here. Most shells write a command there only when the session ends.

A command in which a secret is recognised, such as `mysql -psecret`, is neither kept nor shown. This cannot catch every
secret: if one slipped through, forget that command.

| Keys                               | What they do                     |
| ---------------------------------- | -------------------------------- |
| Ctrl+Tab, Ctrl+Shift+Tab           | next and previous tab            |
| Ctrl+Shift+T, Ctrl+Shift+W         | another terminal, close this one |
| Ctrl+Shift+F                       | find in the output               |
| Ctrl+Shift+H                       | show or hide the history         |
| Ctrl and plus, minus or zero       | size of the letters              |
| Enter, after the session has ended | connect again                    |

**Monitoring** starts the control plane in Docker Desktop. Settings and secrets are in `.infrapilot`, and you are signed
in to the dashboard without typing the generated password. "Set up monitoring" on a server first only looks, then
lists what will happen and waits for a yes. After that it

- loads the two images over SSH and writes `~/infrapilot-agent` on the server,
- registers and starts the agent, with actions switched off,
- keeps an SSH tunnel open. The agent sends its data through it to `127.0.0.1:18470` on the server. Only the
  paths for agents can be reached there, not the dashboard. No port opens to the internet.

The account on the server must be able to use Docker, directly or through `sudo` without a password. The SSH
server must allow TCP forwarding, which is the default.

**Watching stops when the program ends or the computer sleeps.** Closing the window asks whether InfraPilot should stay
in the notification area. There it shows new alerts, and the end of critical ones, as notifications of Windows; turn
them off in the settings of Windows if you do not want them. Agents then keep their data for up to seven
days and send it later, but nobody gets an alert in the meantime. For alerts around the clock, run the control
plane on a server that is always on.

## 3. Check that it works

1. The server is **Online** and shows charts within a minute.
2. Stop the agent (`docker compose stop agent`). An alert arrives after a little more than a minute. Start it
   again: the alert resolves and the chart has no hole.
3. **System** in the dashboard shows the queues, the notifications and whether the outside check is set up.

## Operating it

### Backup

```bash
docker compose exec -T postgres pg_dump -U infrapilot -Fc infrapilot > infrapilot-$(date +%F).dump
```

Keep `secrets/command_key` and `secrets/database_password` as well, but not next to the dump. To restore, start
only PostgreSQL, load the dump, then start the rest:

```bash
docker compose up -d --wait postgres
docker compose exec -T postgres pg_restore -U infrapilot -d infrapilot --clean --if-exists < infrapilot-2026-01-31.dump
docker compose up -d --wait
```

### Update

```bash
git pull
docker compose up -d --build --wait
```

Back up first: database migrations run by themselves and only go forward. Agents buffer data while the control
plane restarts. Update an agent the same way in `deploy/agent`; it keeps its key.

### Building elsewhere

Build on a bigger machine with the same processor type and send the images over SSH:

```bash
docker save infrapilot-agent:0.1.0 infrapilot-docker-guard:0.1.0 | gzip | ssh vps-1 'gunzip | docker load'
```

### When something leaks

| What                       | Do this                                                                                  |
| -------------------------- | ---------------------------------------------------------------------------------------- |
| An agent's key or a server | revoke the agent on the server's page, then enroll it again                              |
| `command_key`              | write a new one (`openssl rand -hex 32`), recreate `api` and `worker`, enroll all agents |
| A password                 | change it or let an admin reset it; all sessions of that user end                        |
| The Telegram token         | revoke it with @BotFather and replace the file                                           |
| A CLI login or API key     | revoke it with the vendor                                                                |

### Remove it

`docker compose down` stops everything and keeps the data; `docker compose down -v` also deletes the database.
On a server the same commands in `deploy/agent` remove the agent, its key and its buffer.

## Checklist

- [ ] `PUBLIC_URL` starts with `https://`
- [ ] The owner's first password is changed
- [ ] Only the ports of Caddy are reachable from outside (`docker compose ps`)
- [ ] `agent.toml` lists only what you want to see, and no actions you would not want to happen by mistake
- [ ] `DEADMAN_URL` is set
- [ ] A backup was restored once as a test
- [ ] Cloud providers are listed in `AI_PROVIDERS` only if redacted logs may leave your machines
