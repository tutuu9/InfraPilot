import {
  METRICS,
  type MetricName,
  type MetricUnit,
  metricDefinition,
  type RuleOf,
  type RuleSpec,
  type Severity,
} from '@infrapilot/contracts';
import type { Queryable } from '../common/db.js';
import { formatDuration } from '../common/text.js';

/** What a rule currently thinks about one subject. */
export interface Finding {
  /** Mount, container, check and so on; empty for the whole server. */
  subject: string;
  /** Null when nothing is wrong. */
  breach: Severity | null;
  /** False between the alarm and the recovery threshold: keep a firing alert, never start one. */
  recovered: boolean;
  /** When the condition began, if the data says so. */
  since?: number;
  title: string;
  summary: string;
}

export interface ServerContext {
  id: string;
  name: string;
  lastSeenAt: number;
  intervalSeconds: number;
  now: number;
}

export function formatValue(value: number, unit: MetricUnit): string {
  const short = (v: number) => (Math.abs(v) >= 100 ? v.toFixed(0) : String(Number(v.toFixed(1))));
  switch (unit) {
    case 'percent':
      return `${short(value)}%`;
    case 'bytes':
    case 'bytes_per_second': {
      const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
      let size = value;
      let i = 0;
      while (Math.abs(size) >= 1024 && i < units.length - 1) {
        size /= 1024;
        i += 1;
      }
      return `${short(size)} ${units[i]}${unit === 'bytes' ? '' : '/s'}`;
    }
    case 'per_second':
      return `${short(value)}/s`;
    case 'seconds':
      return formatDuration(value);
    case 'ms':
      return `${short(value)} ms`;
    case 'days':
      return `${short(value)} days`;
    case 'count':
      return short(value);
  }
}

export const formatTime = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

const describeMetric = (name: MetricName, subject: string) =>
  subject ? `${METRICS[name].title} (${subject})` : METRICS[name].title;

export async function evaluateRule(db: Queryable, spec: RuleSpec, server: ServerContext): Promise<Finding[]> {
  switch (spec.type) {
    case 'heartbeat':
      return [heartbeat(spec, server)];
    case 'metric_threshold':
      return threshold(db, spec, server);
    case 'metric_anomaly':
      return anomaly(db, spec, server);
    case 'service_state':
      return serviceState(db, spec, server);
    case 'restart_loop':
      return restartLoop(db, spec, server);
    case 'check_failed':
      return checkFailed(db, spec, server);
    case 'tls_expiry':
      return tlsExpiry(db, spec, server);
    case 'backup_stale':
      return backupStale(db, spec, server);
    case 'log_error_rate':
      return logErrors(db, spec, server);
  }
}

/** Three missed reports, or the configured time if that is longer. */
export const missingAfterSeconds = (configured: number, intervalSeconds: number) =>
  Math.max(configured, intervalSeconds * 3);

function heartbeat(spec: RuleOf<'heartbeat'>, server: ServerContext): Finding {
  const silent = (server.now - server.lastSeenAt) / 1000;
  const missing = silent > missingAfterSeconds(spec.missingSeconds, server.intervalSeconds);
  return {
    subject: '',
    breach: missing ? spec.severity : null,
    recovered: !missing,
    since: server.lastSeenAt,
    title: `${server.name} stopped reporting`,
    summary: `No data since ${formatTime(server.lastSeenAt)}. The server, its network or the agent is down.`,
  };
}

async function threshold(
  db: Queryable,
  spec: RuleOf<'metric_threshold'>,
  server: ServerContext,
): Promise<Finding[]> {
  const window = Math.max(spec.windowSeconds, server.intervalSeconds * 2);
  const rows = await db.query<{ subject: string; value: number }>(
    `select m.subject, avg(s.value) as value from metric_series m join metric_samples s on s.series_id = m.id
     where m.server_id = $1 and m.name = $2 and ($3::text is null or m.subject = $3)
       and s.ts > to_timestamp($4::float8 / 1000) group by 1`,
    [server.id, spec.metric, spec.subject ?? null, server.now - window * 1000],
  );
  const sign = spec.op === 'above' ? 1 : -1;
  const beyond = (value: number, limit: number | null) => limit !== null && (value - limit) * sign >= 0;
  const clear = spec.clear ?? spec.warning ?? spec.critical;
  const { unit } = metricDefinition(spec.metric);
  const limits = [
    spec.warning !== null && `warning at ${formatValue(spec.warning, unit)}`,
    spec.critical !== null && `critical at ${formatValue(spec.critical, unit)}`,
  ].filter(Boolean);
  return rows.map(({ subject, value }) => ({
    subject,
    breach: beyond(value, spec.critical) ? 'critical' : beyond(value, spec.warning) ? 'warning' : null,
    recovered: !beyond(value, clear),
    title: `${describeMetric(spec.metric, subject)} is ${formatValue(value, unit)}`,
    summary: `Average over ${formatDuration(window)}: ${formatValue(value, unit)}; ${limits.join(', ')}.`,
  }));
}

/** Needs four hours of history before it says anything. */
const MIN_BASELINE = 48;

async function anomaly(
  db: Queryable,
  spec: RuleOf<'metric_anomaly'>,
  server: ServerContext,
): Promise<Finding[]> {
  const rows = await db.query<{
    subject: string;
    value: number;
    median: number;
    mad: number;
    points: number;
  }>(
    `with series as (
       select id, subject from metric_series
       where server_id = $1 and name = $2 and ($3::text is null or subject = $3)
     ), recent as (
       select s.series_id, avg(s.value) as value from metric_samples s join series on id = series_id
       where s.ts > to_timestamp($4::float8 / 1000 - 300) group by 1
     ), history as (
       select h.series_id, h.avg from metric_5m h join series on id = series_id
       where h.ts > to_timestamp($4::float8 / 1000 - 86400) and h.ts < to_timestamp($4::float8 / 1000 - 900)
     ), middle as (
       select series_id, percentile_cont(0.5) within group (order by avg) as median, count(*) as points
       from history group by 1
     ), spread as (
       select series_id, percentile_cont(0.5) within group (order by abs(avg - median)) as mad
       from history join middle using (series_id) group by 1
     )
     select subject, value, median, mad, points from series
     join recent on recent.series_id = id join middle using (series_id) join spread using (series_id)`,
    [server.id, spec.metric, spec.subject ?? null, server.now],
  );
  const { unit } = metricDefinition(spec.metric);
  return rows
    .filter((row) => row.points >= MIN_BASELINE)
    .map(({ subject, value, median, mad }) => {
      const delta = value - median;
      // A perfectly flat history would make any change infinitely unusual.
      const score = (0.6745 * Math.abs(delta)) / Math.max(mad, Math.abs(median) * 0.01, 1e-9);
      const wanted = spec.direction === 'both' || delta > 0 === (spec.direction === 'up');
      const unusual = wanted && score >= spec.sensitivity && Math.abs(delta) >= spec.minDelta;
      return {
        subject,
        breach: unusual ? spec.severity : null,
        recovered: !wanted || score < spec.sensitivity / 2 || Math.abs(delta) < spec.minDelta,
        title: `${describeMetric(spec.metric, subject)} is unusual: ${formatValue(value, unit)}`,
        summary: `Last 5 minutes: ${formatValue(value, unit)}; typical for the past 24 hours: ${formatValue(median, unit)}.`,
      };
    });
}

async function serviceState(
  db: Queryable,
  spec: RuleOf<'service_state'>,
  server: ServerContext,
): Promise<Finding[]> {
  const rows = await db.query<{
    kind: string;
    name: string;
    state: string;
    health: string | null;
    healthy: boolean;
    exit_code: number | null;
    oom_killed: boolean;
    since: Date;
  }>(
    `select kind, name, state, health, healthy, exit_code, oom_killed, since from services
     where server_id = $1 and ($2::text is null or name = $2)`,
    [server.id, spec.subject ?? null],
  );
  return rows.map((row) => {
    const state =
      row.state === 'running'
        ? (row.health ?? 'running')
        : row.exit_code === null
          ? row.state
          : `${row.state}, exit code ${row.exit_code}`;
    return {
      subject: row.name,
      breach: row.healthy ? null : spec.severity,
      recovered: row.healthy,
      since: row.since.getTime(),
      title: `${row.name} is ${state}`,
      summary: `The ${row.kind} is in state "${state}" since ${formatTime(row.since.getTime())}.${row.oom_killed ? ' It was killed because it ran out of memory.' : ''}`,
    };
  });
}

async function restartLoop(
  db: Queryable,
  spec: RuleOf<'restart_loop'>,
  server: ServerContext,
): Promise<Finding[]> {
  // Only increases count: recreating a container resets its counter.
  const rows = await db.query<{ subject: string; restarts: number }>(
    `select subject, coalesce(sum(greatest(value - previous, 0)), 0)::float8 as restarts from (
       select m.subject, s.value, lag(s.value) over (partition by s.series_id order by s.ts) as previous
       from metric_series m join metric_samples s on s.series_id = m.id
       where m.server_id = $1 and m.name = 'container.restarts' and ($2::text is null or m.subject = $2)
         and s.ts > to_timestamp($3::float8 / 1000)
     ) x group by 1`,
    [server.id, spec.subject ?? null, server.now - spec.windowSeconds * 1000],
  );
  return rows.map(({ subject, restarts }) => ({
    subject,
    breach: restarts >= spec.restarts ? spec.severity : null,
    recovered: restarts < spec.restarts,
    title: `${subject} keeps restarting`,
    summary: `${restarts} restarts in the last ${formatDuration(spec.windowSeconds)}.`,
  }));
}

async function checkFailed(
  db: Queryable,
  spec: RuleOf<'check_failed'>,
  server: ServerContext,
): Promise<Finding[]> {
  const rows = await db.query<{
    id: string;
    target: string;
    ok: boolean;
    message: string;
    failures: number;
    since: Date;
  }>(
    `select id, target, ok, message, consecutive_failures as failures, since from checks
     where server_id = $1 and ($2::text is null or id = $2)`,
    [server.id, spec.subject ?? null],
  );
  return rows.map((row) => ({
    subject: row.id,
    breach: !row.ok && row.failures >= spec.failures ? spec.severity : null,
    recovered: row.ok,
    since: row.since.getTime(),
    title: `Check ${row.id} is failing: ${row.message}`,
    summary: `${row.target} failed ${row.failures} times in a row since ${formatTime(row.since.getTime())}: ${row.message}`,
  }));
}

async function tlsExpiry(
  db: Queryable,
  spec: RuleOf<'tls_expiry'>,
  server: ServerContext,
): Promise<Finding[]> {
  const rows = await db.query<{ id: string; target: string; not_after: number }>(
    `select id, target, (tls->>'notAfter')::float8 as not_after from checks
     where server_id = $1 and tls is not null and ($2::text is null or id = $2)`,
    [server.id, spec.subject ?? null],
  );
  return rows.map(({ id, target, not_after: notAfter }) => {
    const seconds = (notAfter - server.now) / 1000;
    const days = seconds / 86_400;
    const breach = days < spec.criticalDays ? 'critical' : days < spec.warningDays ? 'warning' : null;
    const left = seconds > 0 ? `expires in ${formatDuration(seconds)}` : 'has expired';
    return {
      subject: id,
      breach,
      recovered: breach === null,
      title: `Certificate of ${id} ${left}`,
      summary: `The certificate of ${target} is valid until ${formatTime(notAfter)}.`,
    };
  });
}

async function backupStale(
  db: Queryable,
  spec: RuleOf<'backup_stale'>,
  server: ServerContext,
): Promise<Finding[]> {
  const rows = await db.query<{
    id: string;
    ok: boolean;
    message: string;
    last_at: Date | null;
    max_age_seconds: number;
  }>(
    `select id, ok, message, last_at, max_age_seconds from backups
     where server_id = $1 and ($2::text is null or id = $2)`,
    [server.id, spec.subject ?? null],
  );
  return rows.map((row) => {
    const age = row.last_at && (server.now - row.last_at.getTime()) / 1000;
    const stale = age === null || age > row.max_age_seconds;
    const last = row.last_at
      ? `Last good backup: ${formatTime(row.last_at.getTime())}`
      : 'No backup was found';
    const limit = `allowed age: ${formatDuration(row.max_age_seconds)}`;
    const bad = !row.ok || stale;
    return {
      subject: row.id,
      breach: bad ? spec.severity : null,
      recovered: !bad,
      title:
        age === null
          ? `Backup ${row.id} is missing`
          : stale
            ? `Backup ${row.id} is ${formatDuration(age)} old`
            : `Backup ${row.id} has a problem: ${row.message}`,
      summary: `${last}; ${limit}. ${row.message}`,
    };
  });
}

async function logErrors(
  db: Queryable,
  spec: RuleOf<'log_error_rate'>,
  server: ServerContext,
): Promise<Finding[]> {
  const rows = await db.query<{ subject: string; errors: number }>(
    `select m.subject, sum(s.value) as errors from metric_series m join metric_samples s on s.series_id = m.id
     where m.server_id = $1 and m.name = 'logs.errors' and ($2::text is null or m.subject = $2)
       and s.ts > to_timestamp($3::float8 / 1000) group by 1`,
    [server.id, spec.subject ?? null, server.now - spec.windowSeconds * 1000],
  );
  return rows.map(({ subject, errors }) => ({
    subject,
    breach: errors >= spec.count ? spec.severity : null,
    recovered: errors < spec.count / 2,
    title: `${subject} logs many errors`,
    summary: `${errors} error lines in the last ${formatDuration(spec.windowSeconds)}; the limit is ${spec.count}.`,
  }));
}
