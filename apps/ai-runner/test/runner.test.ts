import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createRunner } from '../src/server.js';

const TOKEN = 'runner-token-for-tests';
const fake = [process.execPath, fileURLToPath(new URL('./fixtures/fake-cli.mjs', import.meta.url))];
const server = createRunner({ token: TOKEN, claude: fake, codex: fake, maxParallel: 2 });
let url: string;

beforeAll(async () => {
  process.env.DATABASE_PASSWORD = 'must-not-leak';
  process.env.CLAUDECODE = '1';
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/run`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

const body = (prompt: string, extra: object = {}) => ({
  provider: 'claude-cli',
  model: 'model-1',
  system: 'You are a test.',
  prompt,
  schema: { type: 'object' },
  timeoutMs: 20_000,
  ...extra,
});
async function run(payload: unknown, token = TOKEN, signal?: AbortSignal) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
    ...(signal ? { signal } : {}),
  });
  return { status: response.status, body: (await response.json()) as any };
}

describe.each(['claude-cli', 'codex-cli'])('%s', (provider) => {
  test('returns the structured answer of a run without tools', async () => {
    const reply = await run(body('hello "quoted" $(id) `id`', { provider }));
    expect(reply.status).toBe(200);
    const { args, env, files, prompt } = reply.body.output;
    expect(prompt).toBe('hello "quoted" $(id) `id`');
    expect(args).not.toContain(prompt);
    expect(files).toEqual([]);
    expect(args).toContain('model-1');
    expect(env.map((name: string) => name.toUpperCase())).toContain('PATH');
    expect(env).not.toContain('DATABASE_PASSWORD');
    expect(env).not.toContain('CLAUDECODE');
    expect(reply.body.usage.inputTokens).toBeGreaterThan(10);
  });

  test('stops at the first tool use', async () => {
    const started = Date.now();
    const reply = await run(body('tool', { provider }));
    expect(reply).toMatchObject({ status: 502, body: { code: 'tool_used' } });
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});

test('Claude runs with every tool switched off', async () => {
  const { args } = (await run(body('x'))).body.output;
  expect(args.slice(args.indexOf('--tools'), args.indexOf('--tools') + 2)).toEqual(['--tools', '']);
  for (const flag of ['--strict-mcp-config', '--safe-mode', '--no-session-persistence'])
    expect(args).toContain(flag);
  expect(await run(body('tools-on'))).toMatchObject({ status: 502, body: { code: 'tool_used' } });
});

test('Codex runs read-only with every enabled feature switched off', async () => {
  const { args } = (await run(body('x', { provider: 'codex-cli' }))).body.output;
  const disabled = args.filter((_: string, i: number) => args[i - 1] === '--disable');
  expect(disabled).toEqual(['shell_tool', 'unified_exec', 'multi_agent_v2']);
  expect(args).toContain('--ignore-user-config');
  expect(args[args.indexOf('-s') + 1]).toBe('read-only');
  expect(args).toContain('web_search="disabled"');
  expect(args).toContain('developer_instructions="You are a test."');
});

test('failures say what to do about them', async () => {
  expect(await run(body('login'))).toMatchObject({ status: 503, body: { code: 'not_signed_in' } });
  expect(await run(body('limit', { provider: 'codex-cli' }))).toMatchObject({
    status: 429,
    body: { code: 'limit' },
  });
  const crash = await run(body('crash'));
  expect(crash).toMatchObject({ status: 502, body: { code: 'cli_failed', message: 'something broke' } });
});

test('a hanging CLI is killed at the time limit', { timeout: 15_000 }, async () => {
  const reply = await run(body('hang', { timeoutMs: 5000 }));
  expect(reply).toMatchObject({ status: 504, body: { code: 'timeout' } });
});

test('refuses a wrong token, bad input and unknown models', async () => {
  expect((await run(body('x'), 'wrong')).status).toBe(401);
  expect((await run({ provider: 'bash' })).status).toBe(400);
  expect((await run(body('x', { model: '--dangerous flag' }))).status).toBe(400);
});

test('a cancelled request frees its place', async () => {
  const cancel = new AbortController();
  const hanging = [1, 2].map(() => run(body('hang'), TOKEN, cancel.signal).catch(() => null));
  await expect.poll(async () => (await run(body('x'))).status, { timeout: 5000 }).toBe(429);
  cancel.abort();
  await Promise.all(hanging);
  await expect.poll(async () => (await run(body('x'))).status, { timeout: 5000 }).toBe(200);
});
