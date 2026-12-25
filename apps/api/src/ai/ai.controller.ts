import {
  type AiStatus,
  AskRequest,
  type CurrentUser,
  InvestigateRequest,
  type InvestigationDetail,
  type InvestigationSummary,
  ReportRequest,
} from '@infrapilot/contracts';
import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { Access, By, ServerAccess, User } from '../auth/access.js';
import { type Actor, Audit } from '../common/audit.js';
import { Db } from '../common/db.js';
import { notFound, UuidPipe, zod } from '../common/errors.js';
import { Investigator, type NewInvestigation } from './investigator.js';

export const INVESTIGATION = `
  v.id, v.kind, v.server_id as "serverId", s.name as "serverName", v.incident_id as "incidentId", v.question, v.status,
  v.trigger, v.provider, v.model, v.report->>'headline' as headline, v.error, v.created_at as "createdAt",
  v.finished_at as "finishedAt"`;
export const INVESTIGATIONS =
  'from investigations v join servers s on s.id = v.server_id and s.archived_at is null';

const ListQuery = z.object({ incidentId: z.uuid().optional(), serverId: z.uuid().optional() });

@Controller('api')
export class AiController {
  constructor(
    private readonly db: Db,
    private readonly access: ServerAccess,
    private readonly investigator: Investigator,
    private readonly audit: Audit,
  ) {}

  @Access('viewer')
  @Get('ai/status')
  status(): Promise<AiStatus> {
    return this.investigator.status();
  }

  @Access('viewer')
  @Get('investigations')
  async list(
    @User() user: CurrentUser,
    @Query(zod(ListQuery)) query: z.output<typeof ListQuery>,
  ): Promise<InvestigationSummary[]> {
    return this.db.query<InvestigationSummary>(
      `select ${INVESTIGATION} ${INVESTIGATIONS} where ($1::uuid[] is null or v.server_id = any($1))
         and ($2::uuid is null or v.incident_id = $2) and ($3::uuid is null or v.server_id = $3)
       order by v.created_at desc limit 50`,
      [await this.access.scope(user), query.incidentId ?? null, query.serverId ?? null],
    );
  }

  @Access('viewer')
  @Get('investigations/:id')
  async detail(@User() user: CurrentUser, @Param('id', UuidPipe) id: string): Promise<InvestigationDetail> {
    const row = await this.db.maybe<InvestigationDetail>(
      `select ${INVESTIGATION}, v.evidence, v.steps, v.report, v.usage ${INVESTIGATIONS}
       where v.id = $1 and ($2::uuid[] is null or v.server_id = any($2))`,
      [id, await this.access.scope(user)],
    );
    if (!row) throw notFound('Analysis');
    return row;
  }

  @Access('operator')
  @Post('incidents/:id/investigate')
  async incident(
    @User() user: CurrentUser,
    @By() actor: Actor,
    @Param('id', UuidPipe) id: string,
    @Body(zod(InvestigateRequest)) body: z.output<typeof InvestigateRequest>,
  ): Promise<{ id: string }> {
    const incident = await this.db.maybe<{ server_id: string }>(
      'select server_id from incidents where id = $1',
      [id],
    );
    if (!incident) throw notFound('Incident');
    return this.start(user, actor, {
      kind: 'incident',
      serverId: incident.server_id,
      incidentId: id,
      provider: body.provider,
      trigger: 'manual',
    });
  }

  @Access('operator')
  @Post('ai/ask')
  ask(
    @User() user: CurrentUser,
    @By() actor: Actor,
    @Body(zod(AskRequest)) body: z.output<typeof AskRequest>,
  ): Promise<{ id: string }> {
    return this.start(user, actor, { kind: 'question', trigger: 'manual', ...body });
  }

  @Access('operator')
  @Post('ai/reports')
  report(
    @User() user: CurrentUser,
    @By() actor: Actor,
    @Body(zod(ReportRequest)) body: z.output<typeof ReportRequest>,
  ): Promise<{ id: string }> {
    const { period: kind, ...rest } = body;
    return this.start(user, actor, { kind, trigger: 'manual', ...rest });
  }

  private async start(user: CurrentUser, actor: Actor, input: NewInvestigation): Promise<{ id: string }> {
    await this.access.assert(user, input.serverId);
    const id = await this.investigator.create({ ...input, createdBy: user.id });
    await this.audit.write(actor, 'ai.started', id, { kind: input.kind, serverId: input.serverId });
    return { id };
  }
}
