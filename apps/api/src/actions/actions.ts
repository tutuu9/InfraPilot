import { createHash } from 'node:crypto';
import {
  type ActionDto,
  type ActionKind,
  ActionProposal,
  type CommandResult,
  type CurrentUser,
  type UnusedImage,
  verbOf,
} from '@infrapilot/contracts';
import { Injectable } from '@nestjs/common';
import { Commands } from '../agent/commands.js';
import { describeState } from '../agent/state.js';
import { formatValue } from '../alerts/conditions.js';
import { Incidents } from '../alerts/incidents.js';
import { ServerAccess } from '../auth/access.js';
import { Passwords } from '../auth/passwords.js';
import { type Actor, Audit, SYSTEM } from '../common/audit.js';
import { Db } from '../common/db.js';
import { ApiException, badRequest, conflict, notFound } from '../common/errors.js';
import { truncate } from '../common/text.js';

const APPROVAL_MINUTES = 10;
/** Long enough for one agent poll, short enough that an approval never runs much later. */
const COMMAND_TTL_SECONDS = 60;
const RESULT_DEADLINE = "interval '5 minutes'";

export const ACTION = `
  select r.id, r.server_id as "serverId", s.name as "serverName", r.incident_id as "incidentId", r.kind, r.summary,
         r.details, r.reason, r.origin, p.name as "proposedBy",
         case when r.status = 'approved' and c.delivered_at is not null then 'running'
              when r.status = 'proposed' and r.expires_at <= now() then 'expired' else r.status end as status,
         r.params_hash as "paramsHash", r.created_at as "createdAt", r.expires_at as "expiresAt",
         d.name as "decidedBy", r.decided_at as "decidedAt", r.finished_at as "finishedAt", r.outcome
  from action_requests r join servers s on s.id = r.server_id and s.archived_at is null
  left join users p on p.id = r.proposed_by left join users d on d.id = r.decided_by
  left join commands c on c.id = r.command_id`;

interface Prepared {
  kind: ActionKind;
  params: Record<string, unknown>;
  summary: string;
  details: string[];
}

interface Origin {
  origin: 'user' | 'assistant';
  actor: Actor;
  serverId: string;
  incidentId: string | null;
  investigationId?: string;
  reason: string;
}

@Injectable()
export class Actions {
  constructor(
    private readonly db: Db,
    private readonly audit: Audit,
    private readonly access: ServerAccess,
    private readonly passwords: Passwords,
    private readonly commands: Commands,
    private readonly incidents: Incidents,
  ) {}

  /** Asks the agent which images nothing uses. Reads only. */
  async unusedImages(serverId: string, requestedBy: string | null): Promise<UnusedImage[]> {
    const agent = await this.db.maybe<{ allowed: boolean }>(
      `select coalesce((capabilities->>'imagePrune')::boolean, false) as allowed from agents
       where server_id = $1 and revoked_at is null`,
      [serverId],
    );
    if (!agent?.allowed)
      throw conflict('Image clean-up is not enabled in the agent configuration', 'not_enabled');
    const result = await this.commands.run({
      serverId,
      kind: 'action',
      name: 'image_prune_preview',
      params: {},
      ttlSeconds: 25,
      requestedBy,
    });
    if (!result) throw new ApiException(504, 'timeout', 'The agent did not answer in time');
    if (!result.ok) throw conflict(result.error?.message ?? 'The agent refused', result.error?.code);
    return result.data as UnusedImage[];
  }

  /** Records a proposal. Nothing runs until a person approves exactly these parameters. */
  async propose(input: unknown, from: Origin): Promise<string> {
    const proposal = ActionProposal.parse(input);
    const prepared =
      proposal.kind === 'image_prune'
        ? await this.prepareImages(from, proposal.imageIds)
        : await this.prepareContainer(from.serverId, proposal.kind, proposal.container);
    const params = JSON.stringify(prepared.params);
    const paramsHash = createHash('sha256')
      .update(`${from.serverId}\n${prepared.kind}\n${params}`)
      .digest('hex');
    return this.db.tx(async (tx) => {
      await tx.query('select pg_advisory_xact_lock(hashtextextended($1, 11))', [from.serverId]);
      const same = await tx.maybe<{ id: string }>(
        `select id from action_requests where params_hash = $1
           and (status = 'approved' or (status = 'proposed' and expires_at > now()))`,
        [paramsHash],
      );
      if (same) return same.id;
      const row = await tx.one<{ id: string }>(
        `insert into action_requests (server_id, incident_id, investigation_id, kind, params, params_hash, summary, details,
                                      reason, origin, proposed_by, expires_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now() + make_interval(mins => $12)) returning id`,
        [
          from.serverId,
          from.incidentId,
          from.investigationId ?? null,
          prepared.kind,
          params,
          paramsHash,
          prepared.summary,
          prepared.details,
          truncate(from.reason, 500),
          from.origin,
          from.actor.id,
          APPROVAL_MINUTES,
        ],
      );
      await this.audit.write(
        from.actor,
        'action.proposed',
        row.id,
        { summary: prepared.summary, params },
        tx,
      );
      if (from.incidentId) {
        const who = from.origin === 'assistant' ? 'The assistant suggested' : 'Proposed';
        await this.incidents.record(
          tx,
          from.incidentId,
          'action',
          `${who}: ${prepared.summary}`,
          from.actor.id,
        );
      }
      return row.id;
    });
  }

  private async prepareContainer(
    serverId: string,
    kind: Exclude<ActionKind, 'image_prune'>,
    name: string,
  ): Promise<Prepared> {
    const verb = verbOf(kind)!;
    const row = await this.db.maybe<{
      container_id: string;
      image: string;
      state: string;
      health: string | null;
      exit_code: number | null;
      oom_killed: boolean;
      actions: string[];
      server: string;
    }>(
      `select x.container_id, x.image, x.state, x.health, x.exit_code, x.oom_killed, x.actions, s.name as server
       from services x join servers s on s.id = x.server_id
       where x.server_id = $1 and x.kind = 'container' and x.name = $2`,
      [serverId, name],
    );
    if (!row) throw notFound('Container');
    if (!row.actions.includes(verb)) {
      throw conflict(`"${verb}" is not enabled for ${name} in the agent configuration`, 'not_enabled');
    }
    const state = describeState({
      state: row.state,
      health: row.health,
      exitCode: row.exit_code,
      oomKilled: row.oom_killed,
    });
    const impact = {
      restart: 'The container stops and starts again; open connections are lost.',
      start: 'The container starts with its existing configuration.',
      stop: 'The container stops and stays down until someone starts it.',
    }[verb];
    return {
      kind,
      params: { container: name, expectedId: row.container_id, expectedState: row.state },
      summary: `${verb[0]!.toUpperCase()}${verb.slice(1)} container ${name} on ${row.server}`,
      details: [
        `Current state: ${state}`,
        `Image: ${row.image}`,
        `Container id: ${row.container_id.slice(0, 12)}`,
        impact,
      ],
    };
  }

  private async prepareImages(from: Origin, wanted: string[]): Promise<Prepared> {
    const unused = new Map(
      (await this.unusedImages(from.serverId, from.actor.id)).map((image) => [image.id, image] as const),
    );
    const ids = [...new Set(wanted)].sort();
    const missing = ids.filter((id) => !unused.has(id));
    if (missing.length > 0)
      throw badRequest(`${missing.length} of the images are in use or gone; refresh the list`);
    const images = ids.map((id) => unused.get(id)!);
    const { name } = await this.db.one<{ name: string }>('select name from servers where id = $1', [
      from.serverId,
    ]);
    const size = images.reduce((sum, image) => sum + image.sizeBytes, 0);
    return {
      kind: 'image_prune',
      params: { imageIds: ids },
      summary: `Delete ${ids.length} unused image${ids.length === 1 ? '' : 's'} on ${name}, up to ${formatValue(size, 'bytes')}`,
      details: [
        ...images.map(
          (i) =>
            `${i.tags.join(', ') || 'untagged'} · ${formatValue(i.sizeBytes, 'bytes')} · ${i.id.slice(7, 19)}`,
        ),
        'Deleted images have to be pulled or built again if they are needed. Volumes and containers are not touched.',
      ],
    };
  }

  async list(user: CurrentUser, incidentId: string | null): Promise<ActionDto[]> {
    return this.db.query<ActionDto>(
      `${ACTION} where ($1::uuid[] is null or r.server_id = any($1)) and ($2::uuid is null or r.incident_id = $2)
       order by r.created_at desc limit 100`,
      [await this.access.scope(user), incidentId],
    );
  }

  async approve(
    user: CurrentUser,
    actor: Actor,
    id: string,
    password: string,
    paramsHash: string,
  ): Promise<void> {
    await this.load(user, id);
    await this.passwords.confirm(user, password);
    const announce = await this.db.tx(async (tx) => {
      const row = await tx.maybe<{
        server_id: string;
        incident_id: string | null;
        kind: ActionKind;
        params: Record<string, unknown>;
        params_hash: string;
        summary: string;
        status: string;
        live: boolean;
      }>('select *, expires_at > now() as live from action_requests where id = $1 for update', [id]);
      if (row?.status !== 'proposed') throw conflict('This action was already decided');
      if (!row.live) throw conflict('This proposal has expired; propose it again', 'expired');
      if (row.params_hash !== paramsHash)
        throw conflict('The action is not the one you were shown', 'changed');
      const command = await this.commands.issue(
        {
          serverId: row.server_id,
          kind: 'action',
          name: row.kind,
          params: row.params,
          ttlSeconds: COMMAND_TTL_SECONDS,
          requestedBy: user.id,
        },
        tx,
      );
      await tx.query(
        `update action_requests set status = 'approved', decided_by = $2, decided_at = now(), command_id = $3
         where id = $1`,
        [id, user.id, command.id],
      );
      await this.audit.write(actor, 'action.approved', id, { summary: row.summary, params: row.params }, tx);
      if (row.incident_id) {
        await this.incidents.record(tx, row.incident_id, 'action', `Approved: ${row.summary}`, user.id);
      }
      return command.announce;
    });
    await announce();
  }

  async reject(user: CurrentUser, actor: Actor, id: string): Promise<void> {
    await this.load(user, id);
    await this.db.tx(async (tx) => {
      const row = await tx.maybe<{ summary: string; incident_id: string | null }>(
        `update action_requests set status = 'rejected', decided_by = $2, decided_at = now(), finished_at = now()
         where id = $1 and status = 'proposed' returning summary, incident_id`,
        [id, user.id],
      );
      if (!row) throw conflict('This action was already decided');
      await this.audit.write(actor, 'action.rejected', id, { summary: row.summary }, tx);
      if (row.incident_id) {
        await this.incidents.record(tx, row.incident_id, 'action', `Rejected: ${row.summary}`, user.id);
      }
    });
  }

  /** Called when the agent reports back; checks the state it saw afterwards instead of trusting "ok". */
  async finish(commandId: string, result: CommandResult): Promise<void> {
    const row = await this.db.maybe<{ id: string; kind: ActionKind }>(
      "select id, kind from action_requests where command_id = $1 and status = 'approved'",
      [commandId],
    );
    if (!row) return;
    const [ok, outcome] = judge(row.kind, result);
    await this.close(row.id, ok ? 'succeeded' : 'failed', outcome);
  }

  /** Approvals nobody used, commands nobody picked up, results that never came. */
  async expire(): Promise<void> {
    const forgotten = await this.db.query<{ id: string }>(
      "select id from action_requests where status = 'proposed' and expires_at <= now()",
    );
    for (const { id } of forgotten) await this.close(id, 'expired', 'Nobody approved it in time');
    const lost = await this.db.query<{ id: string; delivered: boolean }>(
      `select r.id, c.delivered_at is not null as delivered from action_requests r join commands c on c.id = r.command_id
       where r.status = 'approved' and c.result is null
         and ((c.delivered_at is null and c.expires_at <= now()) or c.delivered_at < now() - ${RESULT_DEADLINE})`,
    );
    for (const { id, delivered } of lost) {
      if (delivered)
        await this.close(
          id,
          'failed',
          'The agent took the command but never reported back. Check the server.',
        );
      else
        await this.close(
          id,
          'expired',
          'The agent did not pick the command up in time. Nothing was changed.',
        );
    }
  }

  private async close(
    id: string,
    status: 'succeeded' | 'failed' | 'expired',
    outcome: string,
  ): Promise<void> {
    await this.db.tx(async (tx) => {
      const row = await tx.maybe<{ summary: string; incident_id: string | null }>(
        `update action_requests set status = $2, outcome = $3, finished_at = now()
         where id = $1 and status in ('proposed', 'approved') returning summary, incident_id`,
        [id, status, truncate(outcome, 1000)],
      );
      if (!row) return;
      await this.audit.write(SYSTEM, `action.${status}`, id, { summary: row.summary, outcome }, tx);
      if (row.incident_id) {
        await this.incidents.record(tx, row.incident_id, 'action', `${row.summary}: ${status}. ${outcome}`);
      }
    });
  }

  private async load(user: CurrentUser, id: string): Promise<ActionDto> {
    const action = await this.db.maybe<ActionDto>(
      `${ACTION} where r.id = $1 and ($2::uuid[] is null or r.server_id = any($2))`,
      [id, await this.access.scope(user)],
    );
    if (!action) throw notFound('Action');
    return action;
  }
}

function judge(kind: ActionKind, result: CommandResult): [boolean, string] {
  if (!result.ok)
    return [false, `${result.error?.message ?? 'Unknown error'} (${result.error?.code ?? 'failed'})`];
  if (kind === 'image_prune') {
    const { removed = [], failed = [] } = (result.data ?? {}) as { removed?: unknown[]; failed?: unknown[] };
    const note = failed.length > 0 ? `, ${failed.length} could not be deleted` : '';
    return [failed.length === 0, `${removed.length} images deleted${note}`];
  }
  const after = (result.data as { after?: { state?: string } } | undefined)?.after?.state ?? 'unknown';
  const wanted = kind === 'container_stop' ? 'exited' : 'running';
  return [after === wanted, `The container is ${after} after the action`];
}
