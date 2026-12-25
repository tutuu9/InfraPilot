import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SCENARIOS } from './lib/chaos.mjs';
import { RUN, signIn, URL_BASE, until } from './lib/client.mjs';
import { compose, docker } from './lib/docker.mjs';

const USAGE = `usage:
  pnpm demo:up                      build and start everything
  pnpm demo:chaos                   list the artificial incidents
  pnpm demo:chaos <name> [on|off]   start or stop one
  pnpm demo:down                    remove the demo with all its data`;

const SERVERS = [
  { file: 'vps', name: 'demo-vps', description: 'Application server: Feloza, AFFiNE, Stalwart, PostgreSQL' },
  { file: 'edge', name: 'demo-edge', description: 'Small server that watches AFFiNE from outside' },
];

function prepare() {
  if (existsSync(join(RUN, 'control.env'))) return;
  if (docker(['volume', 'ls', '-q', '--filter', 'name=^infrapilot-demo_postgres$'])) {
    throw new Error('demo volumes exist but demo/.run is missing; run "pnpm demo:down" first');
  }
  const secret = () => randomBytes(18).toString('base64url');
  const [database, runner] = [secret(), secret()];
  mkdirSync(join(RUN, 'tokens'), { recursive: true });
  const write = (name, values) =>
    writeFileSync(
      join(RUN, name),
      `${Object.entries(values)
        .map(([key, value]) => `${key}=${value}`)
        .join('\n')}\n`,
    );
  write('postgres.env', { POSTGRES_PASSWORD: database });
  write('runner.env', { RUNNER_TOKEN: runner });
  write('control.env', {
    DATABASE_PASSWORD: database,
    COMMAND_KEY: randomBytes(32).toString('hex'),
    OWNER_EMAIL: 'owner@demo.local',
    OWNER_PASSWORD: secret(),
    AI_RUNNER_TOKEN: runner,
  });
}

/** Registers the servers the way a person would: create, get a one-time token, hand it to the agent. */
async function register() {
  const api = await signIn();
  const known = await api.get('/api/servers');
  for (const { file, name, description } of SERVERS) {
    const server =
      known.find((s) => s.name === name) ?? (await api.post('/api/servers', { name, description }));
    if (server.status && server.status !== 'pending') continue;
    const { token } = await api.post(`/api/servers/${server.id}/enrollment`);
    writeFileSync(join(RUN, 'tokens', `${file}.token`), token);
  }
  return api;
}

async function up(flags) {
  prepare();
  const quick = flags.includes('--no-build');
  if (!quick) compose(['--profile', 'agents', 'build'], { show: true });
  compose(['up', '-d', '--wait', '--wait-timeout', '180'], { show: true });
  const api = await register();
  compose(['--profile', 'agents', 'up', '-d', '--wait', '--wait-timeout', '120'], { show: true });
  await until('both servers report', async () => {
    const servers = await api.get('/api/servers');
    return SERVERS.every(({ name }) => servers.some((s) => s.name === name && s.status === 'online'));
  });
  console.log(`
InfraPilot demo is running.
  Dashboard  ${URL_BASE}
  Telegram   http://127.0.0.1:8481
  Sign in    owner@demo.local, the password is OWNER_PASSWORD in demo/.run/control.env

Break something:  pnpm demo:chaos`);
}

async function chaos(name, state = 'on') {
  if (!name) {
    for (const [key, { about }] of Object.entries(SCENARIOS)) console.log(`  ${key.padEnd(16)}${about}`);
    return;
  }
  const scenario = SCENARIOS[name];
  if (!scenario || !['on', 'off'].includes(state)) throw new Error(USAGE);
  await scenario[state]();
  console.log(`${name}: ${state}`);
}

function down() {
  compose(['--profile', 'agents', '--profile', 'ai', 'down', '--volumes', '--remove-orphans'], {
    show: true,
  });
  rmSync(RUN, { recursive: true, force: true });
}

const [command, ...args] = process.argv.slice(2).filter((arg) => arg !== '--');
try {
  if (command === 'up') await up(args);
  else if (command === 'chaos') await chaos(...args);
  else if (command === 'down') down();
  else throw new Error(USAGE);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
