import type { RuleSpec } from '@infrapilot/contracts';
import type { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { AlertEngine } from '../src/alerts/engine.js';
import { Incidents } from '../src/alerts/incidents.js';
import { Notifier } from '../src/alerts/notifier.js';
import { Audit } from '../src/common/audit.js';
import { Housekeeping } from '../src/system/housekeeping.js';
import { Processors } from '../src/system/processors.js';
import { WorkerModule } from '../src/worker.module.js';
import { check, container, type FakeAgent, Harness } from './support/harness.js';
import { FakeTelegram } from './support/telegram.js';

let telegram: FakeTelegram;
let h: Harness;
let worker: INestApplicationContext;
beforeAll(async () => {
  telegram = await FakeTelegram.start();
  h = await Harness.start({
    TELEGRAM_BOT_TOKEN: '123:test',
    TELEGRAM_CHAT_ID: '42',
    TELEGRAM_API_URL: telegram.url,
    NOTIFY_GROUP_WAIT_SECONDS: '0',
  });
  worker = await NestFactory.createApplicationContext(WorkerModule.with(h.config), { logger: false });
});
afterAll(async () => {
  await worker.close();
  await h.stop();
  await telegram.stop();
});

/** Leaves exactly the given rules in place. */
async function rules(...specs: RuleSpec[]): Promise<void> {
  await h.db.query('delete from alert_rules');
  for (const spec of specs) {
    const reply = await h.owner('POST', '/api/rules', { name: spec.type, spec });
    expect(reply.status, JSON.stringify(reply.body)).toBe(201);
  }
}
beforeEach(async () => {
  await h.db.query('delete from notifications');
  telegram.messages.length = 0;
});

const evaluate = (agent: FakeAgent, at = Date.now()) => worker.get(AlertEngine).evaluate(agent.serverId, at);
const incidents = async (agent: FakeAgent) =>
  (await h.owner('GET', `/api/incidents?serverId=${agent.serverId}`)).body.items;
const cpu = (v: number, ts = Date.now()) => ({ ts, metrics: [{ n: 'cpu.usage_percent', v }] });

const CPU: RuleSpec = {
  type: 'metric_threshold',
  metric: 'cpu.usage_percent',
  op: 'above',
  warning: 80,
  critical: 95,
  clear: 60,
  windowSeconds: 15,
  forSeconds: 60,
  clearForSeconds: 30,
};
const SERVICE: RuleSpec = { type: 'service_state', severity: 'critical', forSeconds: 0, clearForSeconds: 0 };
const CHECK: RuleSpec = { type: 'check_failed', severity: 'critical', failures: 2, clearForSeconds: 0 };

/** Sends everything that is due until nothing is left. */
async function deliverAll(): Promise<string[]> {
  const results: string[] = [];
  for (let round = 0; round < 20; round++) {
    const due = await h.db.query<{ id: string }>(
      "select id from notifications where status = 'pending' and not_before <= now() order by created_at",
    );
    if (due.length === 0) break;
    for (const { id } of due) results.push(await worker.get(Notifier).deliver(id));
  }
  return results;
}

describe('state machine', () => {
  test('a condition has to last, recovers with hysteresis, and never fires twice', async () => {
    await rules(CPU);
    const agent = await h.addAgent();
    const t = Date.now();
    // Time is simulated by moving the evaluation clock while the samples stay in its window.
    const at = async (offset: number, value: number) => {
      await h.db.query(
        'delete from metric_samples where series_id in (select id from metric_series where server_id = $1)',
        [agent.serverId],
      );
      await agent.ingest(cpu(value, t + offset * 1000));
      return evaluate(agent, t + offset * 1000);
    };
    expect((await at(0, 90)).fired).toHaveLength(0);
    expect((await at(30, 50)).fired).toHaveLength(0);
    expect((await at(40, 90)).fired).toHaveLength(0);
    expect((await at(99, 90)).fired).toHaveLength(0);
    expect((await at(100, 90)).fired).toHaveLength(1);
    expect((await at(110, 90)).fired).toHaveLength(0);
    // Below the alarm but above the clear value: still firing.
    expect((await at(120, 70)).resolved).toHaveLength(0);
    expect((await at(160, 70)).resolved).toHaveLength(0);
    expect((await at(170, 50)).resolved).toHaveLength(0);
    expect((await at(199, 50)).resolved).toHaveLength(0);
    expect((await at(200, 50)).resolved).toHaveLength(1);
    const [incident] = await incidents(agent);
    expect(incident).toMatchObject({
      status: 'resolved',
      severity: 'warning',
      alertCount: 1,
      firingCount: 0,
    });
  });

  test('ten evaluations at once still make one alert', async () => {
    await rules({ ...CPU, forSeconds: 0 });
    const agent = await h.addAgent();
    await agent.ingest(cpu(90));
    const outcomes = await Promise.all(Array.from({ length: 10 }, () => evaluate(agent)));
    expect(outcomes.flatMap((o) => o.fired)).toHaveLength(1);
    await expect(
      h.db.query(
        `insert into alerts (fingerprint, rule_name, type, server_id, subject, severity, title, summary)
         select fingerprint, rule_name, type, server_id, subject, severity, title, summary from alerts
         where server_id = $1`,
        [agent.serverId],
      ),
    ).rejects.toThrow('alerts_one_firing');
  });

  test('a worse value raises the same alert and needs a new acknowledgement', async () => {
    await rules({ ...CPU, forSeconds: 0 });
    const agent = await h.addAgent();
    const t = Date.now();
    await agent.ingest(cpu(85, t - 30_000));
    await evaluate(agent, t - 30_000);
    const [incident] = await incidents(agent);
    await h.owner('POST', `/api/incidents/${incident.id}/acknowledge`);
    await deliverAll();
    await agent.ingest(cpu(99, t));
    await evaluate(agent, t);
    expect(await incidents(agent)).toMatchObject([{ severity: 'critical', status: 'open', alertCount: 1 }]);
    await deliverAll();
    expect(telegram.messages.map((m) => m.text.split('\n')[1])).toEqual([
      'CPU usage is 85%',
      'It got worse: CPU usage is 99%',
    ]);
  });

  test('data from an offline buffer fills graphs but raises nothing', async () => {
    await rules({ ...CPU, forSeconds: 0 });
    const agent = await h.addAgent();
    const old = Date.now() - 3_600_000;
    await agent.ingest(...Array.from({ length: 20 }, (_, i) => cpu(99, old + i * 15_000)));
    expect((await evaluate(agent)).fired).toHaveLength(0);
    await agent.ingest(cpu(99));
    expect((await evaluate(agent)).fired).toHaveLength(1);
  });

  test('disabling a rule or removing the subject closes the alert', async () => {
    await rules(SERVICE);
    const agent = await h.addAgent();
    await agent.ingest({
      ts: Date.now() - 20_000,
      containers: [container('api', { state: 'exited', exitCode: 1 }), container('db')],
    });
    expect((await evaluate(agent)).fired).toHaveLength(1);
    await agent.ingest({ containers: [container('db')] });
    expect((await evaluate(agent)).resolved).toHaveLength(1);

    await agent.ingest({
      ts: Date.now() + 1000,
      containers: [container('db', { state: 'exited', exitCode: 1 })],
    });
    expect((await evaluate(agent)).fired).toHaveLength(1);
    const [rule] = (await h.owner('GET', '/api/rules')).body;
    expect(rule.firingCount).toBe(1);
    await h.owner('PUT', `/api/rules/${rule.id}`, { name: 'off', enabled: false, spec: rule.spec });
    expect((await evaluate(agent)).resolved).toHaveLength(1);
  });
});

test('a container that was switched off long before monitoring began is not an outage', async () => {
  await rules(SERVICE);
  const agent = await h.addAgent();
  const stopped = (name: string, hoursAgo: number) =>
    container(name, {
      state: 'exited',
      exitCode: 0,
      longRunning: true,
      finishedAt: new Date(Date.now() - hoursAgo * 3_600_000).toISOString(),
    });
  await agent.ingest({ containers: [stopped('retired', 24 * 50), stopped('broken', 2)] });
  const { fired } = await evaluate(agent);
  expect(fired).toHaveLength(1);
  const { body } = await h.owner('GET', `/api/alerts?state=all&serverId=${agent.serverId}`);
  expect(body.map((a: { subject: string }) => a.subject)).toEqual(['broken']);
  // The summary names the time it stopped, not the time InfraPilot first saw it.
  const hour = new Date(Date.now() - 2 * 3_600_000).toISOString().slice(0, 13).replace('T', ' ');
  expect(body[0].summary).toContain(`since ${hour}`);

  // Once it has run while being watched, stopping it counts.
  await agent.ingest({ ts: Date.now() + 1000, containers: [container('retired'), stopped('broken', 2)] });
  await agent.ingest({ ts: Date.now() + 2000, containers: [stopped('retired', 0), stopped('broken', 2)] });
  expect((await evaluate(agent)).fired).toHaveLength(1);
});

describe('rule types', () => {
  test('silence of an agent is noticed and its return resolves the incident', async () => {
    await rules({ type: 'heartbeat', severity: 'critical', missingSeconds: 60 });
    const agent = await h.addAgent();
    await agent.ingest(cpu(1));
    const engine = worker.get(AlertEngine);
    await engine.sweepHeartbeats(Date.now() + 50_000);
    expect(await incidents(agent)).toHaveLength(0);
    await engine.sweepHeartbeats(Date.now() + 70_000);
    const [incident] = await incidents(agent);
    expect(incident.title).toMatch(/stopped reporting$/);
    expect((await h.owner('GET', `/api/servers/${agent.serverId}`)).body.status).toBe('offline');
    await agent.ingest(cpu(1));
    await engine.sweepHeartbeats();
    expect(await incidents(agent)).toMatchObject([{ status: 'resolved' }]);
    expect((await h.owner('GET', `/api/servers/${agent.serverId}`)).body.status).toBe('online');
  });

  test('the time InfraPilot itself was down is not taken for silence', async () => {
    await rules({ type: 'heartbeat', severity: 'critical', missingSeconds: 60 });
    const agent = await h.addAgent();
    await agent.ingest(cpu(1));
    await h.db.query("update servers set last_seen_at = now() - interval '8 hours' where id = $1", [
      agent.serverId,
    ]);
    const engine = new AlertEngine(h.db, worker.get(Audit), worker.get(Incidents));
    await engine.sweepHeartbeats();
    await engine.sweepHeartbeats(Date.now() + 110_000);
    expect(await incidents(agent)).toHaveLength(0);
    expect((await h.owner('GET', `/api/servers/${agent.serverId}`)).body.status).toBe('online');
    // A server that does not come back is reported after all.
    await engine.sweepHeartbeats(Date.now() + 130_000);
    expect(await incidents(agent)).toMatchObject([{ status: 'open' }]);
    // The next start of InfraPilot does not close an alert about a server that is still silent.
    await new AlertEngine(h.db, worker.get(Audit), worker.get(Incidents)).sweepHeartbeats();
    expect(await incidents(agent)).toMatchObject([{ status: 'open' }]);
  });

  test('an agent with a long interval is given three intervals', async () => {
    await rules({ type: 'heartbeat', severity: 'critical', missingSeconds: 60 });
    const agent = await h.addAgent();
    await agent.send('POST', '/agent/v1/ingest', { ...agent.batch([cpu(1)]), intervalSeconds: 300 });
    await worker.get(AlertEngine).sweepHeartbeats(Date.now() + 600_000);
    expect(await incidents(agent)).toHaveLength(0);
  });

  test('restart loop counts restarts, not recreations', async () => {
    await rules({ type: 'restart_loop', severity: 'critical', restarts: 3, windowSeconds: 600 });
    const restarts = (values: number[]) =>
      values.map((v, i) => ({
        ts: Date.now() - (values.length - i) * 5000,
        metrics: [{ n: 'container.restarts', l: { container: 'api' }, v }],
      }));
    const recreated = await h.addAgent();
    await recreated.ingest(...restarts([12, 12, 0, 1]));
    expect((await evaluate(recreated)).fired).toHaveLength(0);
    const looping = await h.addAgent();
    await looping.ingest(...restarts([0, 1, 2, 3]));
    expect((await evaluate(looping)).fired).toHaveLength(1);
  });

  test('certificates and backups warn with the exact time, apart from outages', async () => {
    await rules(
      { type: 'tls_expiry', warningDays: 14, criticalDays: 3 },
      { type: 'backup_stale', severity: 'warning' },
      SERVICE,
    );
    const agent = await h.addAgent();
    const notAfter = Date.now() + 5 * 86_400_000 + 7_200_000 + 60_000;
    const lastAt = Date.now() - 30 * 3_600_000;
    const tls = { notAfter, daysLeft: 5, issuer: 'CA', subject: 'mail', trusted: true };
    await agent.ingest({
      checks: [check('mail', true, { kind: 'tls', tls })],
      backups: [
        {
          id: 'pg',
          ts: Date.now(),
          ok: false,
          lastAt,
          sizeBytes: 5,
          maxAgeSeconds: 90_000,
          message: 'too old',
        },
      ],
      containers: [container('api', { state: 'exited', exitCode: 1 })],
    });
    await evaluate(agent);
    const list = await incidents(agent);
    expect(list.map((i: any) => i.category).sort()).toEqual(['maintenance', 'operational']);
    const { alerts } = (
      await h.owner('GET', `/api/incidents/${list.find((i: any) => i.category === 'maintenance').id}`)
    ).body;
    expect(alerts.map((a: any) => a.title)).toEqual([
      'Certificate of mail expires in 5d 2h',
      'Backup pg is 1d 6h old',
    ]);
    expect(alerts[0].summary).toContain(new Date(notAfter).toISOString().slice(0, 16).replace('T', ' '));
    expect(alerts[1].summary).toContain(new Date(lastAt).toISOString().slice(0, 16).replace('T', ' '));
  });

  test('an anomaly is judged against the last day of the same series', async () => {
    await rules({
      type: 'metric_anomaly',
      metric: 'check.latency_ms',
      direction: 'up',
      sensitivity: 8,
      minDelta: 100,
      severity: 'warning',
      forSeconds: 0,
      clearForSeconds: 0,
    });
    const agent = await h.addAgent();
    const latency = (v: number) => ({ metrics: [{ n: 'check.latency_ms', l: { check: 'web' }, v }] });
    await agent.ingest(latency(900));
    expect((await evaluate(agent)).fired).toHaveLength(0);
    await h.db.query(
      `insert into metric_5m (series_id, ts, avg, min, max, count)
       select id, date_bin('5 minutes', now(), timestamptz '2000-01-01') - make_interval(mins => 5 * n), 100 + n % 7, 90, 120, 20
       from metric_series, generate_series(4, 90) n where server_id = $1`,
      [agent.serverId],
    );
    expect((await evaluate(agent)).fired).toHaveLength(1);
    const [incident] = await incidents(agent);
    expect(incident.title).toBe('Check latency (web) is unusual: 900 ms');
  });

  test('a burst of log errors', async () => {
    await rules({
      type: 'log_error_rate',
      severity: 'warning',
      count: 10,
      windowSeconds: 300,
      clearForSeconds: 0,
    });
    const agent = await h.addAgent();
    const errors = (v: number, ago: number) => ({
      ts: Date.now() - ago,
      metrics: [{ n: 'logs.errors', l: { source: 'api' }, v }],
    });
    await agent.ingest(errors(6, 15_000));
    expect((await evaluate(agent)).fired).toHaveLength(0);
    await agent.ingest(errors(6, 0));
    expect((await evaluate(agent)).fired).toHaveLength(1);
  });
});

describe('incidents', () => {
  test('related alerts share one incident and one message, and a relapse reopens it', async () => {
    await rules(SERVICE, CHECK);
    const agent = await h.addAgent();
    const down = (ts: number) => ({
      ts,
      containers: [container('api', { state: 'exited', exitCode: 137 })],
      checks: [check('web', false, { ts })],
    });
    const up = (ts: number) => ({ ts, containers: [container('api')], checks: [check('web', true, { ts })] });
    const t = Date.now() - 60_000;
    await agent.ingest(down(t), down(t + 5000));
    await evaluate(agent);
    expect(await incidents(agent)).toMatchObject([
      { status: 'open', alertCount: 2, title: 'api is exited, exit code 137' },
    ]);
    await deliverAll();
    expect(telegram.messages).toHaveLength(1);
    expect(telegram.messages[0]!.text).toContain('• Check web is failing: HTTP 503');

    await agent.ingest(up(t + 10_000));
    await evaluate(agent);
    await agent.ingest(down(t + 20_000));
    await evaluate(agent);
    const after = await incidents(agent);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ status: 'open' });
    await deliverAll();
    const headers = telegram.messages.map((m) => m.text.split('\n')[0]);
    expect(headers[1]).toContain('RESOLVED');
    expect(telegram.messages[2]!.text).toContain('The problem is back');
    const { timeline } = (await h.owner('GET', `/api/incidents/${after[0].id}`)).body;
    expect(timeline.map((e: any) => e.kind)).toEqual([
      'opened',
      'alert_fired',
      'alert_resolved',
      'alert_resolved',
      'resolved',
      'reopened',
    ]);
  });

  test('a silence mutes messages but not the record', async () => {
    await rules(SERVICE);
    const agent = await h.addAgent();
    const silence = await h.owner('POST', '/api/silences', {
      serverId: agent.serverId,
      reason: 'deploy',
      minutes: 30,
    });
    expect(silence.status).toBe(201);
    await agent.ingest({ containers: [container('api', { state: 'exited', exitCode: 1 })] });
    await evaluate(agent);
    expect(await deliverAll()).toEqual(['skipped']);
    expect(telegram.messages).toHaveLength(0);
    expect(await incidents(agent)).toHaveLength(1);
    const alerts = (await h.owner('GET', '/api/alerts')).body.filter(
      (a: any) => a.serverId === agent.serverId,
    );
    expect(alerts).toMatchObject([{ silenced: true }]);
  });

  test('operators cannot silence or acknowledge beyond their servers', async () => {
    await rules(SERVICE);
    const [mine, other] = [await h.addAgent(), await h.addAgent()];
    await other.ingest({ containers: [container('api', { state: 'exited', exitCode: 1 })] });
    await evaluate(other);
    const [incident] = await incidents(other);
    const { email } = await h.addUser('operator', [mine.serverId]);
    const silence = (serverId: string | null) =>
      h.call(email, 'POST', '/api/silences', { serverId, reason: 'x', minutes: 5 });
    expect((await silence(mine.serverId)).status).toBe(201);
    expect((await silence(other.serverId)).status).toBe(404);
    expect((await silence(null)).status).toBe(403);
    expect((await h.call(email, 'GET', `/api/incidents/${incident.id}`)).status).toBe(404);
    expect((await h.call(email, 'POST', `/api/incidents/${incident.id}/acknowledge`)).status).toBe(404);
    const unknownRule = { ruleId: crypto.randomUUID(), serverId: mine.serverId, reason: 'x', minutes: 5 };
    expect((await h.call(email, 'POST', '/api/silences', unknownRule)).status).toBe(404);
  });
});

describe('telegram', () => {
  async function incident(name = 'api'): Promise<FakeAgent> {
    await rules(SERVICE);
    const agent = await h.addAgent();
    await agent.ingest({ containers: [container(name, { state: 'exited', exitCode: 1 })] });
    await evaluate(agent);
    return agent;
  }
  const outbox = () =>
    h.db.query<{ status: string; attempts: number; wait: number; last_error: string | null; id: string }>(
      'select id, status, attempts, last_error, extract(epoch from not_before - now())::float8 as wait from notifications order by created_at',
    );

  test('errors are retried, the requested wait is honoured, one message arrives', async () => {
    await incident();
    telegram.answerNext(
      { status: 502 },
      { status: 429, body: { ok: false, description: 'Too Many Requests', parameters: { retry_after: 37 } } },
    );
    const notifier = worker.get(Notifier);
    const [{ id }] = (await outbox()) as { id: string }[] as [{ id: string }];
    expect(await notifier.deliver(id)).toBe('retry');
    expect(await notifier.deliver(id)).toBe('busy');
    await h.db.query('update notifications set not_before = now()');
    expect(await notifier.deliver(id)).toBe('retry');
    const [row] = await outbox();
    expect(row!.wait).toBeGreaterThan(35);
    expect(row!.last_error).toContain('Too Many Requests');
    await h.db.query('update notifications set not_before = now()');
    expect(await Promise.all([notifier.deliver(id), notifier.deliver(id), notifier.deliver(id)])).toContain(
      'sent',
    );
    expect(await notifier.deliver(id)).toBe('busy');
    expect(telegram.messages).toHaveLength(1);
  });

  test('a wrong token is not retried and never shows up in the error', async () => {
    await incident();
    telegram.answerNext({ status: 401, body: { ok: false, description: 'Unauthorized' } });
    expect(await deliverAll()).toEqual(['failed']);
    const [row] = await outbox();
    expect(row).toMatchObject({ status: 'failed', last_error: 'Telegram answered 401: Unauthorized' });
  });

  test('markup in names is escaped', async () => {
    await incident('a<b>&c');
    await deliverAll();
    expect(telegram.messages[0]!.text).toContain('a&lt;b&gt;&amp;c is exited');
  });

  test('an unattended critical incident is repeated once per period', async () => {
    const agent = await incident();
    await deliverAll();
    const housekeeping = worker.get(Housekeeping);
    await housekeeping.remind();
    expect(await deliverAll()).toEqual([]);
    await h.db.query("update notifications set sent_at = sent_at - interval '5 hours'");
    await h.db.query("update incidents set opened_at = opened_at - interval '5 hours' where server_id = $1", [
      agent.serverId,
    ]);
    await housekeeping.remind();
    await housekeeping.remind();
    await deliverAll();
    expect(telegram.messages.filter((m) => m.text.includes('Still open'))).toHaveLength(1);
  });

  test('the real queues carry an incident from ingest to Telegram, across an outage of the API', async () => {
    await rules(SERVICE);
    // Jobs left by earlier tests must not use up the error meant for this one.
    await h.db.query('update servers set archived_at = now()');
    telegram.answerNext({ status: 500 });
    const running = await NestFactory.createApplicationContext(WorkerModule.with(h.config), {
      logger: false,
    });
    try {
      await running.get(Processors).start();
      const agent = await h.addAgent();
      await agent.ingest({ containers: [container('queue-test', { state: 'exited', exitCode: 1 })] });
      await expect
        .poll(() => telegram.messages.filter((m) => m.text.includes('queue-test')).length, {
          timeout: 15_000,
          interval: 200,
        })
        .toBe(1);
      const sent = (await outbox()).at(-1)!;
      expect(sent).toMatchObject({ status: 'sent', attempts: 2 });
    } finally {
      await running.close();
    }
  });
});
