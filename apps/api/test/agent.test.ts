import { randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { commandCanonical, publicKeyFromBase64, verifyMessage } from '@infrapilot/contracts/node';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { MAX_SERIES_PER_SERVER } from '../src/agent/ingest.js';
import { Metrics } from '../src/metrics/metrics.js';
import { check, container, FakeAgent, Harness } from './support/harness.js';

let h: Harness;
beforeAll(async () => {
  h = await Harness.start();
});
afterAll(() => h.stop());

const cpu = (v: number) => ({ metrics: [{ n: 'cpu.usage_percent', v }] });
const samples = async (serverId: string, name = 'cpu.usage_percent') =>
  (
    await h.db.query<{ value: number }>(
      `select value from metric_samples join metric_series on id = series_id
       where server_id = $1 and name = $2 order by ts`,
      [serverId, name],
    )
  ).map((row) => row.value);

describe('enrollment', () => {
  test('a token works once and only the newest one works', async () => {
    const id = await h.addServer();
    const first = (await h.owner('POST', `/api/servers/${id}/enrollment`)).body.token;
    const second = (await h.owner('POST', `/api/servers/${id}/enrollment`)).body.token;
    await expect(FakeAgent.enroll(h, first)).rejects.toThrow('401');
    await FakeAgent.enroll(h, second);
    await expect(FakeAgent.enroll(h, second)).rejects.toThrow('401');
  });

  test('an expired token is refused', async () => {
    const id = await h.addServer();
    const { token } = (await h.owner('POST', `/api/servers/${id}/enrollment`)).body;
    await h.db.query(
      "update enrollment_tokens set expires_at = now() - interval '1 second' where server_id = $1",
      [id],
    );
    await expect(FakeAgent.enroll(h, token)).rejects.toThrow('bad_token');
  });

  test('guessing tokens is slowed down', async () => {
    const guess = () => FakeAgent.enroll(h, 'guess', '10.9.9.9').catch((e: Error) => e.message);
    for (let i = 0; i < 10; i++) expect(await guess()).toContain('401');
    expect(await guess()).toContain('429');
  });

  test('enrolling again replaces the old agent', async () => {
    const old = await h.addAgent();
    const fresh = await h.addAgent(old.serverId);
    expect((await old.ingest(cpu(1))).status).toBe(401);
    expect((await fresh.ingest(cpu(1))).status).toBe(200);
  });
});

describe('request authentication', () => {
  test('altered body, path or signature is refused', async () => {
    const agent = await h.addAgent();
    const path = '/agent/v1/ingest';
    const body = gzipSync(JSON.stringify(agent.batch([cpu(1)])));
    const headers = agent.signedHeaders('POST', path, body);
    const other = gzipSync(JSON.stringify(agent.batch([cpu(2)])));
    expect((await h.raw('POST', path, headers, other)).body.code).toBe('bad_signature');
    expect((await h.raw('POST', `${path}?x=1`, headers, body)).body.code).toBe('bad_signature');
    const forged = { ...headers, 'x-infrapilot-signature': randomBytes(64).toString('base64') };
    expect((await h.raw('POST', path, forged, body)).body.code).toBe('bad_signature');
    expect((await h.raw('POST', path, { 'content-type': headers['content-type']! }, body)).body.code).toBe(
      'unsigned',
    );
    expect((await h.raw('POST', path, headers, body)).status).toBe(200);
  });

  test('an exact replay is refused', async () => {
    const agent = await h.addAgent();
    const body = gzipSync(JSON.stringify(agent.batch([cpu(1)])));
    const headers = agent.signedHeaders('POST', '/agent/v1/ingest', body);
    expect((await h.raw('POST', '/agent/v1/ingest', headers, body)).status).toBe(200);
    expect((await h.raw('POST', '/agent/v1/ingest', headers, body)).body.code).toBe('replayed');
  });

  test('a wrong clock is reported only to a genuine agent', async () => {
    const agent = await h.addAgent();
    const body = gzipSync('{}');
    const headers = agent.signedHeaders('POST', '/agent/v1/ingest', body, {
      timestamp: Date.now() - 3_600_000,
    });
    const reply = await h.raw('POST', '/agent/v1/ingest', headers, body);
    expect(reply.body.code).toBe('clock_skew');
    expect(Math.abs(reply.body.serverTime - Date.now())).toBeLessThan(5000);
    const forged = { ...headers, 'x-infrapilot-nonce': 'f'.repeat(32) };
    expect((await h.raw('POST', '/agent/v1/ingest', forged, body)).body.serverTime).toBeUndefined();
  });

  test('one agent cannot write to another server', async () => {
    const [a, b] = [await h.addAgent(), await h.addAgent()];
    await a.send('POST', '/agent/v1/ingest', { ...a.batch([cpu(99)]), serverId: b.serverId, agentId: b.id });
    expect(await samples(a.serverId)).toEqual([99]);
    expect(await samples(b.serverId)).toEqual([]);
  });

  test('a revoked agent is locked out', async () => {
    const agent = await h.addAgent();
    expect((await h.owner('DELETE', `/api/servers/${agent.serverId}/agent`)).status).toBe(204);
    expect((await agent.ingest(cpu(1))).status).toBe(401);
  });

  test('bombs, junk and malformed batches are refused', async () => {
    const agent = await h.addAgent();
    // Injected instead of sent: the server hangs up on an oversized upload before the client is done.
    const post = async (payload: Buffer) => {
      const url = '/agent/v1/ingest';
      return (
        await h.app.inject({
          method: 'POST',
          url,
          headers: agent.signedHeaders('POST', url, payload),
          payload,
        })
      ).statusCode;
    };
    expect(await post(gzipSync(Buffer.alloc(20 * 1024 * 1024)))).toBe(413);
    expect(await post(randomBytes(4 * 1024 * 1024))).toBe(413);
    expect(await post(Buffer.from('not gzip'))).toBe(400);
    expect(await post(gzipSync('{"v":1'))).toBe(400);
    expect((await agent.send('POST', '/agent/v1/ingest', { v: 1, ticks: [] })).status).toBe(400);
  });
});

describe('ingest', () => {
  test('a repeated batch is counted once', async () => {
    const agent = await h.addAgent();
    const batch = agent.batch([
      { ...cpu(10), ts: Date.now() - 30_000 },
      { ...cpu(20), ts: Date.now() - 15_000 },
    ]);
    expect((await agent.send('POST', '/agent/v1/ingest', batch)).body).toMatchObject({
      accepted: 2,
      skipped: 0,
      lastSeq: 2,
    });
    expect((await agent.send('POST', '/agent/v1/ingest', batch)).body).toMatchObject({
      accepted: 0,
      skipped: 2,
      lastSeq: 2,
    });
    expect(await samples(agent.serverId)).toEqual([10, 20]);
  });

  test('a new epoch starts its own numbering', async () => {
    const agent = await h.addAgent();
    await agent.ingest({ ...cpu(1), ts: Date.now() - 15_000 });
    agent.epoch = crypto.randomUUID();
    agent.seq = 0;
    expect((await agent.ingest(cpu(2))).body).toMatchObject({ accepted: 1, lastSeq: 1 });
  });

  test('unknown metrics, extra labels and impossible times are dropped', async () => {
    const agent = await h.addAgent();
    await agent.ingest(
      {
        metrics: [
          { n: 'made.up', v: 1 },
          { n: 'disk.used_percent', v: 1 },
          { n: 'disk.used_percent', l: { mount: '/', extra: 'x' }, v: 2 },
          { n: 'disk.used_percent', l: { mount: '/' }, v: 3 },
        ],
      },
      { ...cpu(50), ts: Date.now() + 3_600_000 },
      { ...cpu(60), ts: 1000 },
    );
    expect(await samples(agent.serverId, 'disk.used_percent')).toEqual([3]);
    expect(await samples(agent.serverId)).toEqual([]);
  });

  test('one agent cannot create unlimited series', async () => {
    const agent = await h.addAgent();
    for (let round = 0; round < 2; round++) {
      const metrics = Array.from({ length: 2500 }, (_, i) => ({
        n: 'disk.free_bytes',
        l: { mount: `/${round}-${i}` },
        v: 1,
      }));
      expect((await agent.ingest({ metrics })).status).toBe(200);
    }
    const { count } = await h.db.one<{ count: number }>(
      'select count(*) as count from metric_series where server_id = $1',
      [agent.serverId],
    );
    expect(count).toBe(MAX_SERIES_PER_SERVER);
  });

  test('secrets the agent missed are masked and control characters removed', async () => {
    const agent = await h.addAgent();
    const log = {
      ts: Date.now(),
      source: 'api',
      level: 'error',
      message: 'login password=hunter2secret from 203.0.113.9\u0000\u202e',
      fingerprint: '0'.repeat(16),
      count: 1,
    };
    expect(
      (await agent.ingest({ logs: [log], checks: [check('api', false, { message: 'token=abcdef' })] }))
        .status,
    ).toBe(200);
    const { items } = (await h.owner('GET', `/api/servers/${agent.serverId}/logs`)).body;
    expect(items[0].message).toMatch(/^login password=\[secret\] from <ip:[0-9a-f]{8}>$/);
    const { checks } = (await h.owner('GET', `/api/servers/${agent.serverId}/services`)).body;
    expect(checks[0].message).toBe('token=[secret]');
  });

  test('snapshots become state and history', async () => {
    const agent = await h.addAgent();
    const t = Date.now() - 60_000;
    await agent.ingest(
      {
        ts: t,
        containers: [
          container('api'),
          container('job', { state: 'exited', exitCode: 0, longRunning: false }),
        ],
      },
      {
        ts: t + 15_000,
        containers: [container('api', { state: 'exited', exitCode: 137, oomKilled: true })],
        checks: [check('web', false, { ts: t + 15_000 })],
      },
      {
        ts: t + 30_000,
        containers: [container('api', { restartCount: 1 })],
        checks: [check('web', false, { ts: t + 30_000 })],
      },
    );
    const { services, checks } = (await h.owner('GET', `/api/servers/${agent.serverId}/services`)).body;
    expect(services).toHaveLength(1);
    expect(services[0]).toMatchObject({ name: 'api', healthy: true, restartCount: 1 });
    expect(new Date(services[0].since).getTime()).toBe(t + 30_000);
    expect(checks[0]).toMatchObject({ ok: false, consecutiveFailures: 2 });
    const events = (await h.owner('GET', `/api/servers/${agent.serverId}/events`)).body.map(
      (e: any) => e.message,
    );
    expect(events).toContain('api: running → exited with code 137, out of memory');
    expect(events).toContain('api restarted, 1 restarts in total');
    expect(events).toContain('job was removed');
    expect(events).toContain('The agent connected');
  });

  test('a stopped service is unhealthy even with exit code 0; a finished job is not', async () => {
    const agent = await h.addAgent();
    const stopped = { state: 'exited', exitCode: 0 };
    await agent.ingest({
      containers: [container('api', stopped), container('job', { ...stopped, longRunning: false })],
    });
    const { services } = (await h.owner('GET', `/api/servers/${agent.serverId}/services`)).body;
    expect(services.map((s: any) => [s.name, s.healthy])).toEqual([
      ['api', false],
      ['job', true],
    ]);
  });
});

describe('metrics', () => {
  test('rollups follow late data and long ranges use them', async () => {
    const agent = await h.addAgent();
    const metrics = h.app.get(Metrics);
    const base = Math.floor(Date.now() / 3_600_000) * 3_600_000 - 26 * 3_600_000;
    await agent.ingest({ ...cpu(10), ts: base }, { ...cpu(30), ts: base + 15_000 });
    await metrics.rollup();
    const hourly = () =>
      h.db.query<{ avg: number; max: number; count: number }>(
        'select avg, max, count from metric_1h join metric_series on id = series_id where server_id = $1',
        [agent.serverId],
      );
    expect(await hourly()).toEqual([{ avg: 20, max: 30, count: 2 }]);
    await agent.ingest({ ...cpu(80), ts: base + 600_000 });
    await metrics.rollup();
    expect(await hourly()).toEqual([{ avg: 40, max: 80, count: 3 }]);

    const range = (hours: number) =>
      h.owner(
        'GET',
        `/api/servers/${agent.serverId}/metrics?names=cpu.usage_percent&from=${new Date(Date.now() - hours * 3_600_000).toISOString()}&to=${new Date().toISOString()}`,
      );
    const month = (await range(24 * 29)).body;
    expect(month.resolution).toBe('1h');
    expect(month.series[0].avg.filter((v: number | null) => v !== null)).toEqual([40]);
    expect(month.ts).toHaveLength(month.series[0].avg.length);
    expect((await range(30)).body.resolution).toBe('5m');
    expect((await range(1)).body).toMatchObject({ resolution: 'raw', stepSeconds: 15 });
  });
});

describe('commands', () => {
  test('a diagnostic travels to the agent, signed for it alone, and back', async () => {
    const agent = await h.addAgent();
    const path = '/agent/v1/commands?wait=10';
    const poll = agent.send('GET', path);
    const answer = h.owner('POST', `/api/servers/${agent.serverId}/diagnostics`, {
      name: 'top_processes',
      params: { limit: 3 },
    });
    const [command] = (await poll).body.commands;
    const key = publicKeyFromBase64(agent.commandPublicKey);
    expect(verifyMessage(commandCanonical(agent.id, command.payload), command.signature, key)).toBe(true);
    expect(
      verifyMessage(commandCanonical(crypto.randomUUID(), command.payload), command.signature, key),
    ).toBe(false);
    const payload = JSON.parse(command.payload);
    expect(payload).toMatchObject({
      v: 1,
      kind: 'diagnostic',
      name: 'top_processes',
      params: { sort: 'cpu', limit: 3 },
    });

    const result = {
      ok: true,
      data: { note: 'password=letmein1' },
      startedAt: Date.now(),
      finishedAt: Date.now(),
    };
    const stranger = await h.addAgent();
    expect((await stranger.send('POST', `/agent/v1/commands/${payload.id}/result`, result)).status).toBe(404);
    expect((await agent.send('POST', `/agent/v1/commands/${payload.id}/result`, result)).status).toBe(200);
    expect((await answer).body).toMatchObject({ ok: true, data: { note: 'password=[secret]' } });
    expect((await agent.send('GET', '/agent/v1/commands?wait=0')).body.commands).toEqual([]);
  });

  test('unknown diagnostics and parameters never leave the server', async () => {
    const agent = await h.addAgent();
    const run = (body: unknown) => h.owner('POST', `/api/servers/${agent.serverId}/diagnostics`, body);
    expect((await run({ name: 'shell', params: { cmd: 'id' } })).status).toBe(400);
    expect((await run({ name: 'top_processes', params: { cmd: 'id' } })).status).toBe(400);
    expect((await run({ name: 'container_logs', params: { container: '../../etc/passwd' } })).status).toBe(
      400,
    );
    expect((await agent.send('GET', '/agent/v1/commands?wait=0')).body.commands).toEqual([]);
  });
});
