import {
  type EvidenceItem,
  formatDuration,
  formatValue,
  type MetricName,
  metricDefinition,
} from '@infrapilot/contracts';
import { Injectable } from '@nestjs/common';
import { describeState } from '../agent/state.js';
import { formatTime } from '../alerts/conditions.js';
import { Db } from '../common/db.js';
import { redactor, truncate } from '../common/text.js';

export type NewEvidence = Omit<EvidenceItem, 'id'>;

/** Structured facts for the provider that works without a model. */
export interface Facts {
  alerts: { type: string; subject: string; title: string; firing: boolean }[];
  services: {
    name: string;
    state: string;
    healthy: boolean;
    oomKilled: boolean;
    exitCode: number | null;
    actions: string[];
  }[];
}

export interface Scope {
  serverId: string;
  incidentId: string | null;
  from: Date;
  to: Date;
}

const MINUTE = 60_000;
const DAY = 86_400_000;
const MAX_ITEM_CHARS = 8000;

const item = (kind: string, title: string, lines: string[], untrusted: boolean): NewEvidence => ({
  kind,
  title,
  untrusted,
  text: truncate(redactor.redact(lines.join('\n')), MAX_ITEM_CHARS),
});

const clock = (date: Date) => date.toISOString().slice(5, 19).replace('T', ' ');

const CORE: MetricName[] = [
  'cpu.usage_percent',
  'cpu.iowait_percent',
  'cpu.steal_percent',
  'load.per_core',
  'mem.used_percent',
  'swap.used_percent',
  'disk.used_percent',
  'disk.inodes_used_percent',
  'check.latency_ms',
  'container.mem_percent',
];

/** Collects what an engineer would look at first. Plain queries, no model involved. */
@Injectable()
export class EvidenceBuilder {
  constructor(private readonly db: Db) {}

  async forIncident(scope: Scope): Promise<NewEvidence[]> {
    return this.gather([
      this.server(scope.serverId),
      this.alerts(scope),
      this.changes(scope),
      this.metrics(scope),
      this.services(scope.serverId),
      this.checks(scope.serverId),
      this.events(scope, 60),
      this.errors(scope, 60),
      this.backups(scope.serverId),
      this.pastIncidents(scope),
    ]);
  }

  async forQuestion(scope: Scope): Promise<NewEvidence[]> {
    return this.gather([
      this.server(scope.serverId),
      this.metrics(scope),
      this.services(scope.serverId),
      this.checks(scope.serverId),
      this.backups(scope.serverId),
      this.events(scope, 40),
      this.errors(scope, 40),
      this.pastIncidents(scope),
    ]);
  }

  async forReport(scope: Scope): Promise<NewEvidence[]> {
    return this.gather([
      this.server(scope.serverId),
      this.incidentList(scope),
      this.availability(scope),
      this.trends(scope),
      this.services(scope.serverId),
      this.checks(scope.serverId),
      this.backups(scope.serverId),
      this.errors(scope, 40),
    ]);
  }

  private async gather(parts: Promise<NewEvidence | null>[]): Promise<NewEvidence[]> {
    return (await Promise.all(parts)).filter((part) => part !== null);
  }

  async facts(scope: Scope): Promise<Facts> {
    const [alerts, services] = await Promise.all([
      this.db.query<Facts['alerts'][number]>(
        // A reopened incident holds the same problem several times; only its latest state counts.
        `select type, subject, title, status = 'firing' as firing from (
           select distinct on (type, subject) * from alerts where incident_id = $1
           order by type, subject, opened_at desc
         ) latest order by status, opened_at, title`,
        [scope.incidentId],
      ),
      this.db.query<Facts['services'][number]>(
        `select name, state, healthy, oom_killed as "oomKilled", exit_code as "exitCode", actions from services
         where server_id = $1 and kind = 'container' order by healthy, name`,
        [scope.serverId],
      ),
    ]);
    return { alerts, services };
  }

  private async server(serverId: string): Promise<NewEvidence> {
    const row = await this.db.one<{
      name: string;
      description: string;
      status: string;
      last_seen_at: Date | null;
      host: { os: string; kernel: string; cpuCount: number; memoryBytes: number; bootTime: number } | null;
      warnings: string[];
    }>('select name, description, status, last_seen_at, host, warnings from servers where id = $1', [
      serverId,
    ]);
    const lines = [`Name: ${row.name}`, `Status: ${row.status}, current time ${formatTime(Date.now())}`];
    if (row.description) lines.push(`Description: ${row.description}`);
    if (row.last_seen_at) lines.push(`Last report: ${formatTime(row.last_seen_at.getTime())}`);
    if (row.host) {
      const { os, kernel, cpuCount, memoryBytes, bootTime } = row.host;
      lines.push(`${os}, kernel ${kernel}, ${cpuCount} CPU, ${formatValue(memoryBytes, 'bytes')} memory`);
      lines.push(`Booted ${formatTime(bootTime)}, ${formatDuration((Date.now() - bootTime) / 1000)} ago`);
    }
    lines.push(...row.warnings.map((warning) => `Agent warning: ${warning}`));
    return item('server', 'Server', lines, true);
  }

  private async alerts(scope: Scope): Promise<NewEvidence | null> {
    if (!scope.incidentId) return null;
    const rows = await this.db.query<{
      title: string;
      summary: string;
      severity: string;
      status: string;
      opened_at: Date;
      resolved_at: Date | null;
    }>(
      'select title, summary, severity, status, opened_at, resolved_at from alerts where incident_id = $1 order by opened_at, title, id limit 40',
      [scope.incidentId],
    );
    const lines = rows.map(
      (a) =>
        `${clock(a.opened_at)} [${a.severity}] ${a.title} - ${a.summary}` +
        (a.resolved_at ? ` (recovered ${clock(a.resolved_at)})` : ' (still firing)'),
    );
    return item('alerts', 'Alerts in this incident, oldest first', lines, true);
  }

  /** What moved: the window compared with the two hours before it, strongest change first. */
  private async changes(scope: Scope): Promise<NewEvidence | null> {
    const rows = await this.db.query<{
      name: MetricName;
      subject: string;
      before: number;
      during: number;
      peak: number;
      spread: number;
    }>(
      `with samples as (
         select s.series_id, s.value, s.ts >= $2 as inside from metric_samples s
         join metric_series m on m.id = s.series_id
         where m.server_id = $1 and s.ts > $2::timestamptz - interval '2 hours' and s.ts <= $3
           and m.name not like '%total_bytes' and m.name not in ('uptime.seconds', 'check.up', 'backup.age_seconds', 'tls.days_left')
       ), stats as (
         select series_id, avg(value) filter (where not inside) as before, stddev_samp(value) filter (where not inside) as spread,
                avg(value) filter (where inside) as during, max(value) filter (where inside) as peak,
                count(*) filter (where not inside) as points
         from samples group by 1
       )
       select m.name, m.subject, before, during, peak, coalesce(spread, 0) as spread
       from stats join metric_series m on m.id = series_id
       where points >= 8 and during is not null
         and abs(during - before) > greatest(3 * coalesce(spread, 0), abs(before) * 0.2, 0.001)
       order by abs(during - before) / greatest(coalesce(spread, 0), abs(before) * 0.05, 0.001) desc limit 15`,
      [scope.serverId, scope.from, scope.to],
    );
    if (rows.length === 0)
      return item('changes', 'Metrics that changed', ['No metric changed notably.'], false);
    const lines = rows.map((r) => {
      const { title, unit } = metricDefinition(r.name);
      const name = `${title}${r.subject ? ` (${r.subject})` : ''}`;
      const f = (v: number) => formatValue(v, unit);
      return `${name}: ${f(r.before)} before, ${f(r.during)} during, peak ${f(r.peak)}`;
    });
    return item(
      'changes',
      'Metrics that changed against the previous 2 hours, strongest first',
      lines,
      false,
    );
  }

  private async metrics(scope: Scope): Promise<NewEvidence | null> {
    const rows = await this.db.query<{
      name: MetricName;
      subject: string;
      now: number;
      avg: number;
      max: number;
      typical: number | null;
    }>(
      `select m.name, m.subject, m.last_value as now, w.avg, w.max, d.typical from metric_series m
       join lateral (select avg(value) as avg, max(value) as max from metric_samples
                     where series_id = m.id and ts between $3 and $4) w on w.avg is not null
       left join lateral (select percentile_cont(0.5) within group (order by avg) as typical from metric_5m
                          where series_id = m.id and ts between $3::timestamptz - interval '1 day' and $3) d on true
       where m.server_id = $1 and m.name = any($2) order by array_position($2, m.name), w.max desc limit 60`,
      [scope.serverId, CORE, scope.from, scope.to],
    );
    if (rows.length === 0) return null;
    const lines = rows.map((r) => {
      const { title, unit } = metricDefinition(r.name);
      const f = (v: number) => formatValue(v, unit);
      const typical = r.typical === null ? '' : `, typical day ${f(r.typical)}`;
      return `${title}${r.subject ? ` (${r.subject})` : ''}: latest ${f(r.now)}, average ${f(r.avg)}, peak ${f(r.max)}${typical}`;
    });
    return item('metrics', `Key metrics, ${clock(scope.from)} to ${clock(scope.to)} UTC`, lines, false);
  }

  async services(serverId: string): Promise<NewEvidence | null> {
    const rows = await this.db.query<{
      kind: string;
      name: string;
      image: string | null;
      state: string;
      health: string | null;
      healthy: boolean;
      exitCode: number | null;
      oomKilled: boolean;
      restart_count: number;
      since: Date;
    }>(
      `select kind, name, image, state, health, healthy, exit_code as "exitCode", oom_killed as "oomKilled", restart_count, since
       from services where server_id = $1 order by healthy, name limit 80`,
      [serverId],
    );
    if (rows.length === 0) return null;
    const lines = rows.map(
      (s) =>
        `${s.healthy ? 'ok ' : 'BAD'} ${s.kind} ${s.name}: ${describeState(s)} since ${clock(s.since)}, ` +
        `${s.restart_count} restarts${s.image ? `, image ${s.image}` : ''}`,
    );
    return item('services', 'Containers and services, unhealthy first', lines, true);
  }

  async checks(serverId: string): Promise<NewEvidence | null> {
    const rows = await this.db.query<{
      id: string;
      kind: string;
      target: string;
      ok: boolean;
      message: string;
      latency_ms: number | null;
      since: Date;
      not_after: number | null;
    }>(
      `select id, kind, target, ok, message, latency_ms, since, (tls->>'notAfter')::float8 as not_after from checks
       where server_id = $1 and checked_at > now() - interval '7 days' order by ok, id limit 80`,
      [serverId],
    );
    if (rows.length === 0) return null;
    const lines = rows.map((c) => {
      const latency = c.latency_ms === null ? '' : `, ${formatValue(c.latency_ms, 'ms')}`;
      const expiry = c.not_after === null ? '' : `, certificate valid until ${formatTime(c.not_after)}`;
      return `${c.ok ? 'ok ' : 'BAD'} ${c.id} (${c.kind} ${c.target}): ${c.message}${latency}${expiry}, since ${clock(c.since)}`;
    });
    return item('checks', 'HTTP, TCP, TLS and database checks, failing first', lines, true);
  }

  async backups(serverId: string): Promise<NewEvidence | null> {
    const rows = await this.db.query<{
      id: string;
      ok: boolean;
      last_at: Date | null;
      size_bytes: number | null;
      max_age_seconds: number;
      message: string;
    }>('select * from backups where server_id = $1 order by ok, id', [serverId]);
    if (rows.length === 0) return null;
    const lines = rows.map((b) => {
      const last = b.last_at ? `last ${formatTime(b.last_at.getTime())}` : 'never seen';
      const size = b.size_bytes === null ? '' : `, ${formatValue(b.size_bytes, 'bytes')}`;
      return `${b.ok ? 'ok ' : 'BAD'} ${b.id}: ${last}${size}, allowed age ${formatDuration(b.max_age_seconds)}, ${b.message}`;
    });
    return item('backups', 'Backups', lines, true);
  }

  async events(scope: Scope, limit: number): Promise<NewEvidence | null> {
    const rows = await this.db.query<{ ts: Date; message: string }>(
      `select * from (select ts, message, id from events where server_id = $1 and ts between $2::timestamptz - interval '1 hour' and $3
                      order by ts desc, id desc limit $4) x order by ts, id`,
      [scope.serverId, scope.from, scope.to, limit],
    );
    if (rows.length === 0) return null;
    return item(
      'events',
      'State changes, oldest first',
      rows.map((e) => `${clock(e.ts)} ${e.message}`),
      true,
    );
  }

  /** Repeated lines collapse into one; lines never seen in the previous day are marked. */
  async errors(scope: Scope, limit: number): Promise<NewEvidence | null> {
    const rows = await this.db.query<{
      source: string;
      level: string;
      message: string;
      count: number;
      first: Date;
      last: Date;
      known: boolean;
    }>(
      `with recent as (
         select source, fingerprint, (array_agg(level order by ts desc))[1] as level,
                (array_agg(message order by ts desc))[1] as message, sum(count) as count, min(ts) as first, max(ts) as last
         from log_entries where server_id = $1 and ts between $2 and $3 and level in ('warn', 'error', 'fatal')
         group by 1, 2
       )
       select r.*, exists (select 1 from log_entries l where l.server_id = $1 and l.fingerprint = r.fingerprint
                           and l.ts between $2::timestamptz - interval '1 day' and $2) as known
       from recent r order by level = 'warn', count desc limit $4`,
      [scope.serverId, scope.from, scope.to, limit],
    );
    if (rows.length === 0)
      return item('logs', 'Warnings and errors in logs', ['No warnings or errors were logged.'], false);
    const lines = rows.map(
      (l) =>
        `${clock(l.first)}..${clock(l.last).slice(6)} ${l.count}x ${l.known ? '' : 'NEW '}${l.level} ${l.source}: ${truncate(l.message, 400)}`,
    );
    return item('logs', 'Warnings and errors in logs, grouped', lines, true);
  }

  async pastIncidents(scope: Scope): Promise<NewEvidence | null> {
    const rows = await this.db.query<{
      number: number;
      title: string;
      opened_at: Date;
      resolved_at: Date | null;
      cause: string | null;
      notes: string[] | null;
    }>(
      `select i.number, i.title, i.opened_at, i.resolved_at,
              (select report->>'root_cause_summary' from investigations where incident_id = i.id and status = 'succeeded'
               order by created_at desc limit 1) as cause,
              (select array_agg(message order by ts) from incident_events where incident_id = i.id and kind = 'note') as notes
       from incidents i where i.server_id = $1 and ($2::uuid is null or i.id <> $2) order by i.opened_at desc limit 10`,
      [scope.serverId, scope.incidentId],
    );
    if (rows.length === 0) return null;
    const lines = rows.map((i) => {
      const cause = i.cause ? ` Earlier AI analysis (unverified): ${truncate(i.cause, 300)}` : '';
      const notes = i.notes ? ` Notes: ${truncate(i.notes.join('; '), 300)}` : '';
      return `#${i.number} ${clock(i.opened_at)} ${i.title}, ${incidentLength(i)}.${cause}${notes}`;
    });
    return item('history', 'Earlier incidents on this server', lines, true);
  }

  private async incidentList(scope: Scope): Promise<NewEvidence> {
    const rows = await this.db.query<{
      number: number;
      title: string;
      severity: string;
      opened_at: Date;
      resolved_at: Date | null;
    }>(
      `select number, title, severity, opened_at, resolved_at
       from incidents where server_id = $1 and opened_at between $2 and $3 order by opened_at limit 60`,
      [scope.serverId, scope.from, scope.to],
    );
    const lines = rows.map(
      (i) => `#${i.number} ${clock(i.opened_at)} [${i.severity}] ${i.title}, ${incidentLength(i)}`,
    );
    return item('incidents', 'Incidents in this period', lines.length > 0 ? lines : ['No incidents.'], true);
  }

  private async availability(scope: Scope): Promise<NewEvidence | null> {
    const rows = await this.db.query<{ subject: string; up: number }>(
      `select m.subject, sum(h.avg * h.count) / sum(h.count) as up from metric_series m join metric_1h h on h.series_id = m.id
       where m.server_id = $1 and m.name = 'check.up' and h.ts between $2 and $3 group by 1 order by 2, 1`,
      [scope.serverId, scope.from, scope.to],
    );
    if (rows.length === 0) return null;
    return item(
      'availability',
      'Share of successful checks',
      rows.map((r) => `${r.subject}: ${(r.up * 100).toFixed(2)}%`),
      false,
    );
  }

  private async trends(scope: Scope): Promise<NewEvidence | null> {
    const length = scope.to.getTime() - scope.from.getTime();
    const rows = await this.db.query<{
      name: MetricName;
      subject: string;
      now: number;
      peak: number;
      before: number | null;
    }>(
      `select m.name, m.subject,
              avg(h.avg) filter (where h.ts >= $3) as now, max(h.max) filter (where h.ts >= $3) as peak,
              avg(h.avg) filter (where h.ts < $3) as before
       from metric_series m join metric_1h h on h.series_id = m.id
       where m.server_id = $1 and m.name = any($2) and h.ts between $4 and $5
       group by 1, 2 having avg(h.avg) filter (where h.ts >= $3) is not null
       order by array_position($2, m.name), 4 desc limit 50`,
      [scope.serverId, CORE, scope.from, new Date(scope.from.getTime() - length), scope.to],
    );
    const lines = rows.map((r) => {
      const { title, unit } = metricDefinition(r.name);
      const f = (v: number) => formatValue(v, unit);
      const before = r.before === null ? 'no earlier data' : `previous period ${f(r.before)}`;
      return `${title}${r.subject ? ` (${r.subject})` : ''}: average ${f(r.now)}, peak ${f(r.peak)}, ${before}`;
    });
    lines.push(...(await this.diskForecast(scope)));
    return lines.length > 0
      ? item('trends', 'Resource use compared with the previous period', lines, false)
      : null;
  }

  private async diskForecast(scope: Scope): Promise<string[]> {
    const rows = await this.db.query<{ subject: string; slope: number; free: number }>(
      `select m.subject, regr_slope(h.avg, extract(epoch from h.ts)) as slope, m.last_value as free
       from metric_series m join metric_1h h on h.series_id = m.id
       where m.server_id = $1 and m.name = 'disk.free_bytes' and h.ts between $2 and $3
       group by m.id having count(*) >= 12`,
      [scope.serverId, scope.from, scope.to],
    );
    return rows
      .filter((r) => r.slope < 0 && r.free / -r.slope < 90 * 86_400)
      .map(
        (r) =>
          `Disk ${r.subject} would be full in about ${formatDuration(r.free / -r.slope)} at the current pace`,
      );
  }
}

const incidentLength = (i: { opened_at: Date; resolved_at: Date | null }): string =>
  i.resolved_at
    ? `lasted ${formatDuration((i.resolved_at.getTime() - i.opened_at.getTime()) / 1000)}`
    : 'still open';

export const incidentWindow = (openedAt: Date, resolvedAt: Date | null) => ({
  from: new Date(openedAt.getTime() - 10 * MINUTE),
  to: new Date(Math.min((resolvedAt?.getTime() ?? Date.now()) + 5 * MINUTE, Date.now())),
});
export const lastDays = (days: number) => ({ from: new Date(Date.now() - days * DAY), to: new Date() });
export const lastMinutes = (minutes: number) => ({
  from: new Date(Date.now() - minutes * MINUTE),
  to: new Date(),
});
export { item as evidenceItem };
