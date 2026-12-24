import { readFileSync } from 'node:fs';
import { createRunner } from './server.js';

const env = process.env;
const file = env.RUNNER_TOKEN_FILE;
const token = file ? readFileSync(file, 'utf8').trim() : env.RUNNER_TOKEN;
if (!token || token.length < 16) {
  console.error('RUNNER_TOKEN (or RUNNER_TOKEN_FILE) must hold at least 16 characters');
  process.exit(1);
}
const port = Number(env.RUNNER_PORT ?? 8090);
const host = env.RUNNER_HOST ?? '127.0.0.1';
const server = createRunner({
  token,
  claude: [env.RUNNER_CLAUDE_COMMAND ?? 'claude'],
  codex: [env.RUNNER_CODEX_COMMAND ?? 'codex'],
  maxParallel: 2,
  log: (line) => console.log(`${new Date().toISOString()} ${line}`),
});
server.listen(port, host, () => console.log(`ai-runner listens on ${host}:${port}`));
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    server.closeAllConnections();
  });
}
