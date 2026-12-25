import {
  type AlertDto,
  type CurrentUser,
  type IncidentDetail,
  type IncidentSummary,
  type InvestigationSummary,
  NoteRequest,
  type Page,
  type TimelineEntry,
} from '@infrapilot/contracts';
import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { Actions } from '../actions/actions.js';
import { INVESTIGATION, INVESTIGATIONS } from '../ai/ai.controller.js';
import { Access, By, ServerAccess, User } from '../auth/access.js';
import { type Actor, Audit } from '../common/audit.js';
import { Db } from '../common/db.js';
import { conflict, notFound, UuidPipe, zod } from '../common/errors.js';
import { Incidents } from './incidents.js';
import { ALERT, INCIDENT } from './queries.js';

const ListQuery = z.object({
  status: z.enum(['active', 'resolved', 'all']).default('all'),
  serverId: z.uuid().optional(),
  /** Number of the last incident on the previous page. */
  cursor: z.coerce.number().int().positive().optional(),
});
const PAGE = 30;

const AlertsQuery = z.object({
  serverId: z.uuid().optional(),
  state: z.enum(['firing', 'all']).default('firing'),
});

@Controller('api')
export class IncidentsController {
  constructor(
    private readonly db: Db,
    private readonly access: ServerAccess,
    private readonly incidents: Incidents,
    private readonly audit: Audit,
    private readonly actions: Actions,
  ) {}

  @Access('viewer')
  @Get('incidents')
  async list(
    @User() user: CurrentUser,
    @Query(zod(ListQuery)) query: z.output<typeof ListQuery>,
  ): Promise<Page<IncidentSummary>> {
    const rows = await this.db.query<IncidentSummary>(
      `${INCIDENT} where ($1::uuid[] is null or i.server_id = any($1)) and ($2::uuid is null or i.server_id = $2)
         and ($3 = 'all' or (i.status = 'resolved') = ($3 = 'resolved')) and ($4::bigint is null or i.number < $4)
       order by i.number desc limit $5`,
      [await this.access.scope(user), query.serverId ?? null, query.status, query.cursor ?? null, PAGE + 1],
    );
    const items = rows.slice(0, PAGE);
    return { items, nextCursor: rows.length > PAGE ? String(items.at(-1)!.number) : null };
  }

  @Access('viewer')
  @Get('incidents/:id')
  async detail(@User() user: CurrentUser, @Param('id', UuidPipe) id: string): Promise<IncidentDetail> {
    const incident = await this.load(user, id);
    const [alerts, timeline, investigations, actions] = await Promise.all([
      // Alerts found by one evaluation share their time, so the title settles the order.
      this.db.query<AlertDto>(
        `${ALERT} where a.incident_id = $1 order by a.status, a.opened_at desc, a.title, a.id`,
        [id],
      ),
      this.db.query<TimelineEntry>(
        `select e.id::text, e.ts, e.kind, e.message, u.name as actor from incident_events e
         left join users u on u.id = e.actor_id where e.incident_id = $1 order by e.ts, e.id limit 500`,
        [id],
      ),
      this.db.query<InvestigationSummary>(
        `select ${INVESTIGATION} ${INVESTIGATIONS} where v.incident_id = $1 order by v.created_at desc limit 20`,
        [id],
      ),
      this.actions.list(user, id),
    ]);
    return { ...incident, alerts, timeline, investigations, actions };
  }

  /** Says "I am on it" and stops reminders. */
  @Access('operator')
  @Post('incidents/:id/acknowledge')
  @HttpCode(204)
  async acknowledge(
    @User() user: CurrentUser,
    @By() actor: Actor,
    @Param('id', UuidPipe) id: string,
  ): Promise<void> {
    const { number, title, serverId } = await this.load(user, id);
    await this.db.tx(async (tx) => {
      const row = await tx.maybe(
        `update incidents set status = 'acknowledged', acknowledged_at = now(), acknowledged_by = $2
         where id = $1 and status = 'open' returning id`,
        [id, user.id],
      );
      if (!row) throw conflict('Only an open incident can be acknowledged');
      await this.incidents.record(tx, id, 'acknowledged', 'Acknowledged', user.id);
      await this.audit.write(
        actor,
        'incident.acknowledged',
        id,
        { summary: `#${number} ${title}`, serverId },
        tx,
      );
    });
  }

  @Access('operator')
  @Post('incidents/:id/notes')
  @HttpCode(204)
  async note(
    @User() user: CurrentUser,
    @Param('id', UuidPipe) id: string,
    @Body(zod(NoteRequest)) body: z.output<typeof NoteRequest>,
  ): Promise<void> {
    await this.load(user, id);
    await this.incidents.record(this.db, id, 'note', body.text, user.id);
  }

  @Access('viewer')
  @Get('alerts')
  async alerts(
    @User() user: CurrentUser,
    @Query(zod(AlertsQuery)) query: z.output<typeof AlertsQuery>,
  ): Promise<AlertDto[]> {
    return this.db.query<AlertDto>(
      `${ALERT} where ($1::uuid[] is null or a.server_id = any($1)) and ($2::uuid is null or a.server_id = $2)
         and ($3 = 'all' or a.status = 'firing')
       order by a.status, array_position(array['critical', 'warning', 'info'], a.severity), a.opened_at desc, a.title, a.id limit 200`,
      [await this.access.scope(user), query.serverId ?? null, query.state],
    );
  }

  private async load(user: CurrentUser, id: string): Promise<IncidentSummary> {
    const incident = await this.db.maybe<IncidentSummary>(
      `${INCIDENT} where i.id = $1 and ($2::uuid[] is null or i.server_id = any($2))`,
      [id, await this.access.scope(user)],
    );
    if (!incident) throw notFound('Incident');
    return incident;
  }
}
