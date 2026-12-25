import type { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { Housekeeping } from '../src/system/housekeeping.js';
import { WorkerModule } from '../src/worker.module.js';
import { type FakeAgent, Harness } from './support/harness.js';

let h: Harness;
let worker: INestApplicationContext;
let agent: FakeAgent;
beforeAll(async () => {
  h = await Harness.start({ RETENTION_RAW_DAYS: '2', RETENTION_LOG_DAYS: '2' });
  worker = await NestFactory.createApplicationContext(WorkerModule.with(h.config), { logger: false });
  agent = await h.addAgent();
});
afterAll(async () => {
  await worker.close();
  await h.stop();
});

test('hourly cleaning removes what is past its retention and keeps the rest', async () => {
  await agent.ingest({ metrics: [{ n: 'cpu.usage_percent', v: 5 }] });
  await h.db.query(
    `insert into events (server_id, ts, kind, subject, message)
     values ($1, now() - interval '100 days', 'test', 'x', 'old'), ($1, now(), 'test', 'x', 'new')`,
    [agent.serverId],
  );
  await h.db.query(
    `insert into sessions (token_hash, user_id, expires_at) select '\\x01'::bytea, id, now() - interval '1 minute' from users limit 1`,
  );
  await h.db.query(
    `create table metric_samples_p20200101 partition of metric_samples for values from ('2020-01-01') to ('2020-01-02')`,
  );
  await worker.get(Housekeeping).clean();
  await worker.get(Housekeeping).clean();

  const events = await h.db.query<{ message: string }>("select message from events where kind = 'test'");
  expect(events).toEqual([{ message: 'new' }]);
  expect(await h.db.query('select 1 from sessions where expires_at < now()')).toEqual([]);
  expect(await h.db.query('select 1 from metric_samples')).toHaveLength(1);
  const { found } = await h.db.one<{ found: string | null }>(
    "select to_regclass('metric_samples_p20200101')::text as found",
  );
  expect(found).toBeNull();
});

test('the status page shows queues, the worker and storage', async () => {
  await worker.get(Housekeeping).pulse();
  const { body, status } = await h.owner('GET', '/api/system');
  expect(status).toBe(200);
  expect(body.queues.map((q: any) => q.name).sort()).toEqual(['ai', 'evaluate', 'maintenance', 'notify']);
  expect(Date.now() - Date.parse(body.workerSeenAt)).toBeLessThan(10_000);
  expect(body.notifications).toMatchObject({ configured: false, failed: 0 });
  expect(body.retentionDays.raw).toBe(2);
  expect(body.databaseBytes).toBeGreaterThan(1_000_000);
});

test('the audit log is paged, filtered and append-only', async () => {
  // More digits must not end up in front: ids are numbers, although the API sends them as text.
  for (const id of [999_999, 1_000_000]) {
    await h.db.query(
      `insert into audit_log (id, actor, action, target) overriding system value values ($1, 'test', 'server.test', 'x')`,
      [id],
    );
  }
  await h.db.query("select setval(pg_get_serial_sequence('audit_log', 'id'), 1000000)");
  for (let i = 0; i < 55; i++) await h.addServer();
  const first = (await h.owner('GET', '/api/audit?action=server.')).body;
  expect(first.items).toHaveLength(50);
  expect(first.items[0].serverName).toEqual(expect.any(String));
  expect(first.items.every((entry: any) => entry.action.startsWith('server.'))).toBe(true);
  const second = (await h.owner('GET', `/api/audit?action=server.&cursor=${first.nextCursor}`)).body;
  expect(second.items.length).toBeGreaterThan(4);
  expect(second.nextCursor).toBeNull();
  const ids = [...first.items, ...second.items].map((entry: any) => Number(entry.id));
  expect(ids).toEqual(ids.toSorted((a, b) => b - a));
  await expect(h.db.query("update audit_log set actor = 'nobody'")).rejects.toThrow();
  await expect(h.db.query('delete from audit_log')).rejects.toThrow();
});
