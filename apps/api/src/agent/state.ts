import {
  type ActionVerb,
  type BackupStatus,
  type CheckResult,
  formatDuration,
  type Tick,
} from '@infrapilot/contracts';
import type { Queryable } from '../common/db.js';
import { truncate } from '../common/text.js';

/** Turns consecutive snapshots into the current state plus a history of what changed. */

export interface ServiceState {
  kind: 'container' | 'unit';
  name: string;
  project: string | null;
  service: string | null;
  image: string | null;
  containerId: string | null;
  state: string;
  health: string | null;
  healthy: boolean;
  restartCount: number;
  exitCode: number | null;
  oomKilled: boolean;
  actions: ActionVerb[];
  since: number;
  lastSeenAt: number;
}

export interface NewEvent {
  ts: number;
  kind: string;
  subject: string;
  message: string;
}

type Snapshot = Omit<ServiceState, 'since' | 'lastSeenAt'> & {
  /** When Docker says it stopped. Known even if nobody was watching at that time. */
  stoppedAt?: number;
};

function snapshots(tick: Tick, kind: ServiceState['kind']): Snapshot[] | null {
  if (kind === 'container') {
    return (
      tick.containers?.map((c) => {
        const finished = c.state === 'exited' && c.exitCode === 0 && !c.longRunning;
        return {
          kind,
          name: c.name,
          project: c.project ?? null,
          service: c.service ?? null,
          image: c.image,
          containerId: c.id,
          state: c.state,
          health: c.health ?? null,
          // A one-off job that ended well is not an outage; a stopped service is, whatever its exit code.
          healthy: (c.state === 'running' && c.health !== 'unhealthy') || finished || c.state === 'created',
          restartCount: c.restartCount,
          exitCode: c.exitCode ?? null,
          oomKilled: c.oomKilled,
          actions: c.actions,
          ...(c.state === 'exited' && c.finishedAt && { stoppedAt: Date.parse(c.finishedAt) }),
        };
      }) ?? null
    );
  }
  return (
    tick.units?.map((u) => ({
      kind,
      name: u.name,
      project: null,
      service: u.name.replace(/\.service$/, ''),
      image: null,
      containerId: null,
      state: u.activeState,
      health: u.subState,
      healthy: ['active', 'reloading', 'activating'].includes(u.activeState),
      restartCount: u.restarts,
      exitCode: null,
      oomKilled: false,
      actions: [],
    })) ?? null
  );
}

export function describeState(s: Pick<Snapshot, 'state' | 'health' | 'exitCode' | 'oomKilled'>): string {
  if (s.state === 'running' && s.health) return `running, ${s.health}`;
  if (s.state === 'exited') {
    const reason = s.oomKilled ? ', out of memory' : '';
    return s.exitCode === null ? 'exited' : `exited with code ${s.exitCode}${reason}`;
  }
  return s.state;
}

/** `current` is updated in place. Snapshots older than the stored state are ignored. */
export function trackServices(current: Map<string, ServiceState>, ticks: Tick[]): NewEvent[] {
  const events: NewEvent[] = [];
  const firstReport = current.size === 0;
  for (const tick of ticks) {
    for (const kind of ['container', 'unit'] as const) {
      const now = snapshots(tick, kind);
      if (!now) continue;
      const event = (what: string, subject: string, message: string) =>
        events.push({ ts: tick.ts, kind: `${kind}_${what}`, subject, message });
      const seen = new Set<string>();
      for (const { stoppedAt = Number.NaN, ...next } of now) {
        const key = `${kind}:${next.name}`;
        seen.add(key);
        const previous = current.get(key);
        if (previous && previous.lastSeenAt >= tick.ts) continue;
        const text = describeState(next);
        const changed = previous && describeState(previous) !== text;
        if (!previous) {
          if (!firstReport) event('appeared', next.name, `${next.name} appeared: ${text}`);
        } else {
          if (previous.containerId !== next.containerId) {
            const image =
              previous.image === next.image ? 'same image' : `image ${previous.image} → ${next.image}`;
            event('recreated', next.name, `${next.name} was recreated (${image})`);
          } else if (next.restartCount > previous.restartCount) {
            event('restarted', next.name, `${next.name} restarted, ${next.restartCount} restarts in total`);
          }
          if (changed) event('state', next.name, `${next.name}: ${describeState(previous)} → ${text}`);
        }
        const noticed = previous && !changed ? previous.since : tick.ts;
        const since = stoppedAt <= tick.ts ? stoppedAt : noticed;
        current.set(key, { ...next, since, lastSeenAt: tick.ts });
      }
      for (const [key, gone] of current) {
        if (gone.kind !== kind || seen.has(key) || gone.lastSeenAt >= tick.ts) continue;
        event('removed', gone.name, `${gone.name} was removed`);
        current.delete(key);
      }
    }
  }
  return events;
}

export async function loadServices(tx: Queryable, serverId: string): Promise<Map<string, ServiceState>> {
  const rows = await tx.query<ServiceState & { since: Date; lastSeenAt: Date }>(
    `select kind, name, project, service, image, container_id as "containerId", state, health, healthy,
            restart_count as "restartCount", exit_code as "exitCode", oom_killed as "oomKilled", actions, since,
            last_seen_at as "lastSeenAt"
     from services where server_id = $1`,
    [serverId],
  );
  return new Map(
    rows.map((r) => [
      `${r.kind}:${r.name}`,
      { ...r, since: r.since.getTime(), lastSeenAt: r.lastSeenAt.getTime() },
    ]),
  );
}

export async function saveServices(
  tx: Queryable,
  serverId: string,
  states: Iterable<ServiceState>,
): Promise<void> {
  const rows = [...states];
  await tx.query("delete from services where server_id = $1 and not (kind || ':' || name = any($2))", [
    serverId,
    rows.map((r) => `${r.kind}:${r.name}`),
  ]);
  await tx.query(
    `insert into services (server_id, kind, name, project, service, image, container_id, state, health, healthy,
                           restart_count, exit_code, oom_killed, actions, since, last_seen_at)
     select $1, kind, name, project, service, image, "containerId", state, health, healthy, "restartCount",
            "exitCode", "oomKilled", actions, to_timestamp(since / 1000), to_timestamp("lastSeenAt" / 1000)
     from jsonb_to_recordset($2::jsonb) as x(
       kind text, name text, project text, service text, image text, "containerId" text, state text, health text,
       healthy boolean, "restartCount" bigint, "exitCode" integer, "oomKilled" boolean, actions text[],
       since float8, "lastSeenAt" float8)
     on conflict (server_id, kind, name) do update set
       project = excluded.project, service = excluded.service, image = excluded.image,
       container_id = excluded.container_id, state = excluded.state, health = excluded.health,
       healthy = excluded.healthy, restart_count = excluded.restart_count, exit_code = excluded.exit_code,
       oom_killed = excluded.oom_killed, actions = excluded.actions, since = excluded.since,
       last_seen_at = excluded.last_seen_at`,
    [serverId, JSON.stringify(rows)],
  );
}

export interface CheckState extends CheckResult {
  consecutiveFailures: number;
  since: number;
}

export function trackChecks(current: Map<string, CheckState>, results: CheckResult[]): NewEvent[] {
  const events: NewEvent[] = [];
  for (const next of results) {
    const previous = current.get(next.id);
    if (previous && previous.ts >= next.ts) continue;
    const flipped = previous && previous.ok !== next.ok;
    if (next.ok && flipped) {
      const down = formatDuration((next.ts - previous.since) / 1000);
      events.push({
        ts: next.ts,
        kind: 'check_recovered',
        subject: next.id,
        message: `${next.id} recovered after ${down}`,
      });
    } else if (!next.ok && previous?.ok !== false) {
      events.push({
        ts: next.ts,
        kind: 'check_failed',
        subject: next.id,
        message: `${next.id} failed: ${next.message}`,
      });
    }
    current.set(next.id, {
      ...next,
      consecutiveFailures: next.ok ? 0 : (previous?.consecutiveFailures ?? 0) + 1,
      since: previous && !flipped ? previous.since : next.ts,
    });
  }
  return events;
}

export async function loadChecks(tx: Queryable, serverId: string): Promise<Map<string, CheckState>> {
  const rows = await tx.query<{
    id: string;
    ok: boolean;
    consecutive_failures: number;
    since: Date;
    checked_at: Date;
  }>('select id, ok, consecutive_failures, since, checked_at from checks where server_id = $1', [serverId]);
  return new Map(
    rows.map((r) => [
      r.id,
      {
        // Only the fields the comparison needs; the rest is replaced by the next result.
        id: r.id,
        kind: 'http',
        target: '',
        message: '',
        ok: r.ok,
        ts: r.checked_at.getTime(),
        consecutiveFailures: r.consecutive_failures,
        since: r.since.getTime(),
      },
    ]),
  );
}

export async function saveChecks(tx: Queryable, serverId: string, states: CheckState[]): Promise<void> {
  await tx.query(
    `insert into checks (server_id, id, kind, target, service, ok, latency_ms, message, status_code, tls,
                         consecutive_failures, since, checked_at)
     select $1, id, kind, target, service, ok, "latencyMs", message, "statusCode", tls, "consecutiveFailures",
            to_timestamp(since / 1000), to_timestamp(ts / 1000)
     from jsonb_to_recordset($2::jsonb) as x(
       id text, kind text, target text, service text, ok boolean, "latencyMs" float8, message text,
       "statusCode" integer, tls jsonb, "consecutiveFailures" integer, since float8, ts float8)
     on conflict (server_id, id) do update set
       kind = excluded.kind, target = excluded.target, service = excluded.service, ok = excluded.ok,
       latency_ms = excluded.latency_ms, message = excluded.message, status_code = excluded.status_code,
       tls = coalesce(excluded.tls, checks.tls), consecutive_failures = excluded.consecutive_failures,
       since = excluded.since, checked_at = excluded.checked_at
     where excluded.checked_at > checks.checked_at`,
    [serverId, JSON.stringify(states)],
  );
}

export async function saveBackups(tx: Queryable, serverId: string, backups: BackupStatus[]): Promise<void> {
  const newest = new Map<string, BackupStatus>();
  for (const b of backups) if ((newest.get(b.id)?.ts ?? 0) < b.ts) newest.set(b.id, b);
  await tx.query(
    `insert into backups (server_id, id, ok, last_at, size_bytes, max_age_seconds, message, checked_at)
     select $1, id, ok, to_timestamp("lastAt" / 1000), "sizeBytes", "maxAgeSeconds", message, to_timestamp(ts / 1000)
     from jsonb_to_recordset($2::jsonb) as x(
       id text, ok boolean, "lastAt" float8, "sizeBytes" bigint, "maxAgeSeconds" bigint, message text, ts float8)
     on conflict (server_id, id) do update set
       ok = excluded.ok, last_at = excluded.last_at, size_bytes = excluded.size_bytes,
       max_age_seconds = excluded.max_age_seconds, message = excluded.message, checked_at = excluded.checked_at
     where excluded.checked_at > backups.checked_at`,
    [serverId, JSON.stringify([...newest.values()])],
  );
}

export async function saveEvents(tx: Queryable, serverId: string, events: NewEvent[]): Promise<void> {
  if (events.length === 0) return;
  const rows = events.map((e) => ({ ...e, message: truncate(e.message, 1000) }));
  await tx.query(
    `insert into events (server_id, ts, kind, subject, message)
     select $1, to_timestamp(ts / 1000), kind, subject, message
     from jsonb_to_recordset($2::jsonb) as x(ts float8, kind text, subject text, message text)`,
    [serverId, JSON.stringify(rows)],
  );
}
