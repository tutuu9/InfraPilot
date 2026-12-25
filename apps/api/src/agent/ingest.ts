import {
  type Batch,
  type IngestResponse,
  isMetricName,
  metricDefinition,
  type Tick,
} from '@infrapilot/contracts';
import { Inject, Injectable } from '@nestjs/common';
import { CONFIG, type Config } from '../common/config.js';
import { Db, type Queryable } from '../common/db.js';
import { conflict } from '../common/errors.js';
import { Jobs } from '../common/jobs.js';
import { redactor } from '../common/text.js';
import type { AgentIdentity } from './agent-auth.js';
import {
  loadChecks,
  loadServices,
  type NewEvent,
  saveBackups,
  saveChecks,
  saveEvents,
  saveServices,
  trackChecks,
  trackServices,
} from './state.js';

const HOUR = 3_600_000;
const DAY = 86_400_000;
const MAX_FUTURE_MS = 5 * 60_000;
/** Alert rules only look at data this recent, so a drained buffer never raises old alarms. */
export const FRESH_MS = 120_000;
export const MAX_SERIES_PER_SERVER = 3000;

@Injectable()
export class Ingest {
  constructor(
    private readonly db: Db,
    private readonly jobs: Jobs,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  async accept(identity: AgentIdentity, batch: Batch): Promise<IngestResponse> {
    const now = Date.now();
    const outcome = await this.db.tx(async (tx) => {
      // The row lock serialises batches of one agent.
      const agent = await tx.maybe<{ epoch: string | null; last_seq: number }>(
        'select epoch, last_seq from agents where id = $1 and revoked_at is null for update',
        [identity.id],
      );
      if (!agent) throw conflict('This agent was revoked');
      const lastSeq = agent.epoch === batch.epoch ? agent.last_seq : 0;
      const ticks = batch.ticks.filter((t) => t.seq > lastSeq).sort((a, b) => a.seq - b.seq);
      const newLastSeq = ticks.at(-1)?.seq ?? lastSeq;

      const oldest = now - this.config.RETENTION_RAW_DAYS * DAY;
      const usable = ticks.filter((t) => t.ts <= now + MAX_FUTURE_MS && t.ts > oldest).map(redactTick);
      await this.store(tx, identity.serverId, usable);

      await tx.query(
        'update agents set epoch = $2, last_seq = $3, version = $4, capabilities = $5, interval_seconds = $6 where id = $1',
        [
          identity.id,
          batch.epoch,
          newLastSeq,
          batch.agentVersion,
          JSON.stringify(batch.capabilities),
          batch.intervalSeconds,
        ],
      );
      return {
        accepted: ticks.length,
        skipped: batch.ticks.length - ticks.length,
        lastSeq: newLastSeq,
        fresh: usable.some((t) => now - t.ts < FRESH_MS),
      };
    });
    if (outcome.fresh) await this.jobs.evaluate(identity.serverId);
    const { fresh: _, ...response } = outcome;
    return { ...response, serverTime: Date.now() };
  }

  private async store(tx: Queryable, serverId: string, ticks: Tick[]): Promise<void> {
    const events: NewEvent[] = [];
    if (ticks.length > 0) {
      await this.storeMetrics(tx, serverId, ticks);
      await this.storeLogs(tx, serverId, ticks);

      const services = await loadServices(tx, serverId);
      events.push(...trackServices(services, ticks));
      await saveServices(tx, serverId, services.values());

      const results = ticks.flatMap((t) => t.checks);
      if (results.length > 0) {
        const checks = await loadChecks(tx, serverId);
        events.push(...trackChecks(checks, results));
        const touched = new Set(results.map((r) => r.id));
        await saveChecks(
          tx,
          serverId,
          [...checks.values()].filter((c) => touched.has(c.id)),
        );
      }
      const backups = ticks.flatMap((t) => t.backups);
      if (backups.length > 0) await saveBackups(tx, serverId, backups);
    }
    await this.touchServer(tx, serverId, ticks, events);
    await saveEvents(tx, serverId, events);
  }

  private async touchServer(
    tx: Queryable,
    serverId: string,
    ticks: Tick[],
    events: NewEvent[],
  ): Promise<void> {
    const before = await tx.one<{ status: string; host: Tick['host']; last_seen_at: Date | null }>(
      'select status, host, last_seen_at from servers where id = $1 for update',
      [serverId],
    );
    const host = ticks.findLast((t) => t.host)?.host ?? null;
    const newest = ticks.reduce((max, t) => Math.max(max, t.ts), 0);
    if (before.status !== 'online') {
      const message = before.status === 'offline' ? 'The agent is reporting again' : 'The agent connected';
      events.push({ ts: Date.now(), kind: 'agent_online', subject: 'agent', message });
    }
    if (host && before.host && host.bootTime - before.host.bootTime > 60_000) {
      events.push({
        ts: host.bootTime,
        kind: 'rebooted',
        subject: 'host',
        message: 'The server was rebooted',
      });
    }
    await tx.query(
      `update servers set status = 'online', last_seen_at = now(), host = coalesce($2, host),
         last_tick_at = greatest(last_tick_at, to_timestamp($3::float8 / 1000)),
         warnings = coalesce($4, warnings)
       where id = $1`,
      [serverId, host && JSON.stringify(host), newest || null, ticks.at(-1)?.warnings ?? null],
    );
  }

  private async storeMetrics(tx: Queryable, serverId: string, ticks: Tick[]): Promise<void> {
    const samples: { name: string; subject: string; ts: number; value: number }[] = [];
    for (const tick of ticks) {
      for (const { n: name, l: labels = {}, v: value } of tick.metrics) {
        if (!isMetricName(name) || !Number.isFinite(value)) continue;
        const label = metricDefinition(name).label;
        const subject = label ? labels[label] : '';
        if (subject === undefined || Object.keys(labels).length !== (label ? 1 : 0)) continue;
        samples.push({ name, subject, ts: tick.ts, value });
      }
    }
    if (samples.length === 0) return;

    const key = (s: { name: string; subject: string }) => `${s.name}\n${s.subject}`;
    const latest = new Map<string, (typeof samples)[number]>();
    for (const s of samples) if ((latest.get(key(s))?.ts ?? 0) <= s.ts) latest.set(key(s), s);
    const { count } = await tx.one<{ count: number }>(
      'select count(*) as count from metric_series where server_id = $1',
      [serverId],
    );
    // Existing series always keep working; only new ones are refused beyond the limit.
    const series = await tx.query<{ id: number; name: string; subject: string }>(
      `with input as (
         select name, subject, to_timestamp(ts / 1000) as ts, value
         from jsonb_to_recordset($2::jsonb) as x(name text, subject text, ts float8, value float8)
       ), known as (
         update metric_series m set last_ts = i.ts, last_value = i.value from input i
         where m.server_id = $1 and m.name = i.name and m.subject = i.subject
           and (m.last_ts is null or m.last_ts <= i.ts)
       ), added as (
         insert into metric_series (server_id, name, subject, last_ts, last_value)
         select $1, i.name, i.subject, i.ts, i.value from input i
         where not exists (select 1 from metric_series m
                           where m.server_id = $1 and m.name = i.name and m.subject = i.subject)
         order by i.name, i.subject limit $3
         returning id, name, subject
       )
       select id, name, subject from added
       union all
       select m.id, m.name, m.subject from metric_series m join input i using (name, subject) where m.server_id = $1`,
      [serverId, JSON.stringify([...latest.values()]), Math.max(0, MAX_SERIES_PER_SERVER - count)],
    );
    const ids = new Map(series.map((s) => [key(s), s.id]));
    const stored = samples.filter((s) => ids.has(key(s)));
    await tx.query(
      `insert into metric_samples (series_id, ts, value)
       select id, to_timestamp(ts / 1000), value from unnest($1::bigint[], $2::float8[], $3::float8[]) as x(id, ts, value)
       on conflict do nothing`,
      [stored.map((s) => ids.get(key(s))), stored.map((s) => s.ts), stored.map((s) => s.value)],
    );
    const hours = [...new Set(ticks.map((t) => Math.floor(t.ts / HOUR) * HOUR))].sort();
    await tx.query(
      `insert into rollup_dirty (server_id, hour) select $1, to_timestamp(h / 1000) from unnest($2::float8[]) as h
       on conflict (server_id, hour) do update set marked_at = clock_timestamp()`,
      [serverId, hours],
    );
  }

  private async storeLogs(tx: Queryable, serverId: string, ticks: Tick[]): Promise<void> {
    const now = Date.now();
    const oldest = now - this.config.RETENTION_LOG_DAYS * DAY;
    // A log line carries the time its application wrote, which may be anything.
    const logs = ticks.flatMap((tick) =>
      tick.logs.map((log) => ({
        ...log,
        ts: log.ts > oldest && log.ts < now + MAX_FUTURE_MS ? log.ts : tick.ts,
      })),
    );
    if (logs.length === 0) return;
    await tx.query(
      `insert into log_entries (server_id, ts, source, service, level, message, fingerprint, count)
       select $1, to_timestamp(ts / 1000), source, service, level, message, fingerprint, count
       from jsonb_to_recordset($2::jsonb) as x(
         ts float8, source text, service text, level text, message text, fingerprint text, count integer)`,
      [serverId, JSON.stringify(logs)],
    );
  }
}

function redactTick(tick: Tick): Tick {
  const redact = (text: string) => redactor.redact(text);
  return {
    ...tick,
    checks: tick.checks.map((c) => ({ ...c, target: redact(c.target), message: redact(c.message) })),
    backups: tick.backups.map((b) => ({ ...b, message: redact(b.message) })),
    logs: tick.logs.map((l) => ({ ...l, message: redact(l.message) })),
    warnings: tick.warnings.map(redact),
  };
}
