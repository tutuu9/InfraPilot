import type {
  BackupDto,
  Capabilities,
  CheckDto,
  CreateServerRequest,
  CurrentUser,
  EventDto,
  LogDto,
  LogsQuery,
  Overview,
  ServerDetail,
  ServerSummary,
  ServiceDto,
  UpdateServerRequest,
} from '@infrapilot/contracts';
import { LOG_LEVELS } from '@infrapilot/contracts';
import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { ServerAccess } from '../auth/access.js';
import { type Actor, Audit } from '../common/audit.js';
import { Db } from '../common/db.js';
import { conflict, notFound } from '../common/errors.js';

type Scope = string[] | null;

/** JSON turns dates into ISO strings on the way out; the DTO types describe that final shape. */
type Raw<T> = { [K in keyof T]: T[K] | Date };

const FRESH = "interval '5 minutes'";
const latest = (name: string, pick = 'max') =>
  `(select ${pick}(last_value) from metric_series
    where server_id = s.id and name = '${name}' and last_ts > now() - ${FRESH})`;

const SUMMARY = `
  select s.id, s.name, s.description, s.tags, s.status, s.local_llm_only as "localLlmOnly",
         s.last_seen_at as "lastSeenAt", s.created_at as "createdAt",
         ${latest('cpu.usage_percent')} as "cpuPercent",
         ${latest('mem.used_percent')} as "memPercent",
         ${latest('disk.used_percent')} as "diskPercent",
         (select jsonb_build_object('total', count(*), 'unhealthy', count(*) filter (where not healthy))
          from services where server_id = s.id) as services,
         (select count(*) from incidents where server_id = s.id and status <> 'resolved') as "openIncidents",
         (select severity from incidents where server_id = s.id and status <> 'resolved'
          order by array_position(array['critical', 'warning', 'info'], severity) limit 1) as "worstSeverity"
  from servers s where s.archived_at is null`;

@Injectable()
export class Servers {
  constructor(
    private readonly db: Db,
    private readonly audit: Audit,
    private readonly access: ServerAccess,
  ) {}

  async list(user: CurrentUser): Promise<ServerSummary[]> {
    return this.db.query<ServerSummary>(
      `${SUMMARY} and ($1::uuid[] is null or s.id = any($1)) order by lower(s.name)`,
      [await this.access.scope(user)],
    );
  }

  async detail(user: CurrentUser, id: string): Promise<ServerDetail> {
    await this.access.assert(user, id);
    const summary = await this.db.maybe<ServerSummary>(`${SUMMARY} and s.id = $1`, [id]);
    if (!summary) throw notFound('Server');
    const server = await this.db.one<{ host: ServerDetail['host']; warnings: string[] }>(
      'select host, warnings from servers where id = $1',
      [id],
    );
    const agent = await this.db.maybe<{
      version: string;
      capabilities: Capabilities;
      enrolledAt: string;
      bufferedTicks: number | null;
      droppedTicks: number | null;
    }>(
      `select a.version, a.capabilities, a.created_at as "enrolledAt",
              ${latest('agent.buffered_ticks').replace('s.id', 'a.server_id')} as "bufferedTicks",
              ${latest('agent.dropped_ticks').replace('s.id', 'a.server_id')} as "droppedTicks"
       from agents a where a.server_id = $1 and a.revoked_at is null`,
      [id],
    );
    return {
      ...summary,
      host: server.host,
      agent: agent && { ...agent, lastSeenAt: summary.lastSeenAt, warnings: server.warnings },
    };
  }

  async create(actor: Actor, input: z.output<typeof CreateServerRequest>): Promise<{ id: string }> {
    return this.db.tx(async (tx) => {
      const row = await tx.maybe<{ id: string }>(
        `insert into servers (name, description, tags, local_llm_only) values ($1, $2, $3, $4)
         on conflict (lower(name)) where archived_at is null do nothing returning id`,
        [input.name, input.description, input.tags, input.localLlmOnly],
      );
      if (!row) throw conflict('A server with this name already exists');
      await this.audit.write(actor, 'server.created', row.id, { name: input.name }, tx);
      return row;
    });
  }

  async update(actor: Actor, id: string, input: z.output<typeof UpdateServerRequest>): Promise<void> {
    await this.db.tx(async (tx) => {
      if (
        input.name &&
        (await tx.maybe(
          'select 1 from servers where lower(name) = lower($1) and id <> $2 and archived_at is null',
          [input.name, id],
        ))
      ) {
        throw conflict('A server with this name already exists');
      }
      const row = await tx.maybe(
        `update servers set name = coalesce($2, name), description = coalesce($3, description),
           tags = coalesce($4, tags), local_llm_only = coalesce($5, local_llm_only)
         where id = $1 and archived_at is null returning id`,
        [id, input.name, input.description, input.tags, input.localLlmOnly],
      );
      if (!row) throw notFound('Server');
      await this.audit.write(actor, 'server.updated', id, input, tx);
    });
  }

  /** Hides the server and revokes its agent. History stays until retention removes it. */
  async archive(actor: Actor, id: string): Promise<void> {
    await this.db.tx(async (tx) => {
      const row = await tx.maybe<{ name: string }>(
        'update servers set archived_at = now() where id = $1 and archived_at is null returning name',
        [id],
      );
      if (!row) throw notFound('Server');
      await tx.query('update agents set revoked_at = now() where server_id = $1 and revoked_at is null', [
        id,
      ]);
      await tx.query(
        "update alerts set status = 'resolved', resolved_at = now() where server_id = $1 and status = 'firing'",
        [id],
      );
      await tx.query(
        "update incidents set status = 'resolved', resolved_at = now() where server_id = $1 and status <> 'resolved'",
        [id],
      );
      await this.audit.write(actor, 'server.archived', id, { name: row.name }, tx);
    });
  }

  async revokeAgent(actor: Actor, id: string): Promise<void> {
    await this.db.tx(async (tx) => {
      const row = await tx.maybe<{ id: string }>(
        'update agents set revoked_at = now() where server_id = $1 and revoked_at is null returning id',
        [id],
      );
      if (!row) throw notFound('Agent');
      await this.audit.write(actor, 'agent.revoked', id, { agentId: row.id }, tx);
    });
  }

  services(scope: Scope, serverId: string | null = null): Promise<Raw<ServiceDto>[]> {
    const usage = (name: string) =>
      `(select last_value from metric_series where server_id = x.server_id and name = '${name}' and subject = x.name
        and x.kind = 'container' and last_ts > now() - ${FRESH})`;
    return this.db.query(
      `select x.server_id as "serverId", s.name as "serverName", x.kind, x.name, x.project, x.service, x.image, x.state,
              x.health, x.healthy, x.restart_count as "restartCount", x.exit_code as "exitCode",
              x.oom_killed as "oomKilled", x.container_id as "containerId", x.actions, x.since,
              x.last_seen_at as "lastSeenAt", ${usage('container.cpu_percent')} as "cpuPercent",
              ${usage('container.mem_used_bytes')} as "memBytes"
       from services x join servers s on s.id = x.server_id and s.archived_at is null
       where ($1::uuid[] is null or x.server_id = any($1)) and ($2::uuid is null or x.server_id = $2)
       order by lower(s.name), x.project nulls last, x.name`,
      [scope, serverId],
    );
  }

  checks(scope: Scope, serverId: string | null = null): Promise<Raw<CheckDto>[]> {
    return this.db.query(
      `select x.server_id as "serverId", s.name as "serverName", x.id, x.kind, x.target, x.service, x.ok,
              x.latency_ms as "latencyMs", x.message, x.status_code as "statusCode", x.tls,
              x.consecutive_failures as "consecutiveFailures", x.since, x.checked_at as "checkedAt"
       from checks x join servers s on s.id = x.server_id and s.archived_at is null
       where ($1::uuid[] is null or x.server_id = any($1)) and ($2::uuid is null or x.server_id = $2)
         and x.checked_at > now() - interval '7 days'
       order by lower(s.name), x.id`,
      [scope, serverId],
    );
  }

  backups(scope: Scope, serverId: string | null = null): Promise<Raw<BackupDto>[]> {
    return this.db.query(
      `select x.server_id as "serverId", s.name as "serverName", x.id, x.ok, x.last_at as "lastAt",
              x.size_bytes as "sizeBytes", x.max_age_seconds as "maxAgeSeconds", x.message, x.checked_at as "checkedAt"
       from backups x join servers s on s.id = x.server_id and s.archived_at is null
       where ($1::uuid[] is null or x.server_id = any($1)) and ($2::uuid is null or x.server_id = $2)
         and x.checked_at > now() - interval '7 days'
       order by lower(s.name), x.id`,
      [scope, serverId],
    );
  }

  events(scope: Scope, serverId: string | null, limit: number): Promise<Raw<EventDto>[]> {
    return this.db.query(
      `select x.id::text, x.server_id as "serverId", s.name as "serverName", x.ts, x.kind, x.subject, x.message
       from events x join servers s on s.id = x.server_id and s.archived_at is null
       where ($1::uuid[] is null or x.server_id = any($1)) and ($2::uuid is null or x.server_id = $2)
       order by x.ts desc, x.id desc limit $3`,
      [scope, serverId, limit],
    );
  }

  async logs(
    serverId: string,
    query: z.output<typeof LogsQuery>,
  ): Promise<{ items: Raw<LogDto>[]; sources: string[] }> {
    const to = query.to ?? new Date();
    const from = query.from ?? new Date(to.getTime() - 24 * 3_600_000);
    const levels = query.level ? LOG_LEVELS.slice(LOG_LEVELS.indexOf(query.level)) : LOG_LEVELS;
    const items = await this.db.query<Raw<LogDto>>(
      `select l.id::text, ts, source, service, level, message, count from log_entries l
       where server_id = $1 and ts >= $2 and ts <= $3 and level = any($4)
         and ($5::text is null or source = $5)
         and ($6::text is null or message ilike '%' || $6 || '%')
       order by ts desc, l.id desc limit $7`,
      [serverId, from, to, levels, query.source ?? null, query.q ? escapeLike(query.q) : null, query.limit],
    );
    const sources = await this.db.query<{ source: string }>(
      "select subject as source from metric_series where server_id = $1 and name = 'logs.errors' order by 1",
      [serverId],
    );
    return { items, sources: sources.map((row) => row.source) };
  }

  async overview(scope: Scope): Promise<Overview> {
    const visible = 'from servers where archived_at is null and ($1::uuid[] is null or id = any($1))';
    const count = (table: string, bad: string, where = 'true') =>
      `(select jsonb_build_object('total', count(*), 'bad', count(*) filter (where ${bad}))
        from ${table} where ${where} and server_id in (select id ${visible}))`;
    const row = await this.db.one<{
      servers: Overview['servers'];
      incidents: { total: number; bad: number };
      services: { total: number; bad: number };
      checks: { total: number; bad: number };
      backups: { total: number; bad: number };
      actions: { total: number };
    }>(
      `select (select jsonb_build_object('total', count(*), 'online', count(*) filter (where status = 'online'),
                 'offline', count(*) filter (where status = 'offline'),
                 'pending', count(*) filter (where status = 'pending')) ${visible}) as servers,
              ${count('incidents', "severity = 'critical'", "status <> 'resolved'")} as incidents,
              ${count('services', 'not healthy')} as services,
              ${count('checks', 'not ok', "checked_at > now() - interval '7 days'")} as checks,
              ${count('backups', 'not ok', "checked_at > now() - interval '7 days'")} as backups,
              ${count('action_requests', 'false', "status = 'proposed' and expires_at > now()")} as actions`,
      [scope],
    );
    return {
      servers: row.servers,
      incidents: { open: row.incidents.total, critical: row.incidents.bad },
      services: { total: row.services.total, unhealthy: row.services.bad },
      checks: { total: row.checks.total, failing: row.checks.bad },
      backups: { total: row.backups.total, stale: row.backups.bad },
      pendingActions: row.actions.total,
    };
  }
}

export const escapeLike = (text: string) => text.replace(/[\\%_]/g, '\\$&');
