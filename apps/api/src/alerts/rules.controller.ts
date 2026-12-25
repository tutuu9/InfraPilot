import {
  type CurrentUser,
  type RuleDto,
  RuleInput,
  type SilenceDto,
  SilenceRequest,
} from '@infrapilot/contracts';
import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put } from '@nestjs/common';
import type { z } from 'zod';
import { Access, By, ServerAccess, User } from '../auth/access.js';
import { type Actor, Audit } from '../common/audit.js';
import { Db } from '../common/db.js';
import { forbidden, notFound, UuidPipe, zod } from '../common/errors.js';

const RULE = `
  select r.id, r.name, r.enabled, r.server_id as "serverId", s.name as "serverName", r.spec,
         (select count(*) from alerts a where a.rule_id = r.id and a.status = 'firing'
            and ($1::uuid[] is null or a.server_id = any($1))) as "firingCount",
         r.updated_at as "updatedAt"
  from alert_rules r left join servers s on s.id = r.server_id`;

@Controller('api')
export class RulesController {
  constructor(
    private readonly db: Db,
    private readonly access: ServerAccess,
    private readonly audit: Audit,
  ) {}

  @Access('viewer')
  @Get('rules')
  async list(@User() user: CurrentUser): Promise<RuleDto[]> {
    return this.db.query<RuleDto>(
      `${RULE} where $1::uuid[] is null or r.server_id is null or r.server_id = any($1) order by r.created_at, r.id`,
      [await this.access.scope(user)],
    );
  }

  @Access('admin')
  @Post('rules')
  async create(@By() actor: Actor, @Body(zod(RuleInput)) body: RuleInput): Promise<{ id: string }> {
    await this.checkServer(body.serverId);
    const row = await this.db.one<{ id: string }>(
      'insert into alert_rules (name, enabled, server_id, spec) values ($1, $2, $3, $4) returning id',
      [body.name, body.enabled, body.serverId, JSON.stringify(body.spec)],
    );
    await this.audit.write(actor, 'rule.created', body.name, { ...body });
    return row;
  }

  /** The next evaluation resolves alerts the changed rule no longer covers. */
  @Access('admin')
  @Put('rules/:id')
  @HttpCode(204)
  async update(
    @By() actor: Actor,
    @Param('id', UuidPipe) id: string,
    @Body(zod(RuleInput)) body: RuleInput,
  ): Promise<void> {
    await this.checkServer(body.serverId);
    const row = await this.db.maybe(
      `update alert_rules set name = $2, enabled = $3, server_id = $4, spec = $5, updated_at = now()
       where id = $1 returning id`,
      [id, body.name, body.enabled, body.serverId, JSON.stringify(body.spec)],
    );
    if (!row) throw notFound('Rule');
    await this.audit.write(actor, 'rule.updated', body.name, { ...body });
  }

  @Access('admin')
  @Delete('rules/:id')
  @HttpCode(204)
  async remove(@By() actor: Actor, @Param('id', UuidPipe) id: string): Promise<void> {
    const row = await this.db.maybe<{ name: string }>(
      'delete from alert_rules where id = $1 returning name',
      [id],
    );
    if (!row) throw notFound('Rule');
    await this.audit.write(actor, 'rule.deleted', row.name);
  }

  @Access('viewer')
  @Get('silences')
  async silences(@User() user: CurrentUser): Promise<SilenceDto[]> {
    return this.db.query<SilenceDto>(
      `select z.id, z.server_id as "serverId", s.name as "serverName", z.rule_id as "ruleId", r.name as "ruleName",
              z.subject, z.reason, z.starts_at as "startsAt", z.ends_at as "endsAt", u.name as "createdBy"
       from silences z left join servers s on s.id = z.server_id left join alert_rules r on r.id = z.rule_id
       left join users u on u.id = z.created_by
       where z.ends_at > now() and ($1::uuid[] is null or z.server_id is null or z.server_id = any($1))
       order by z.ends_at`,
      [await this.access.scope(user)],
    );
  }

  /** Mutes notifications. Alerts and incidents are still recorded. */
  @Access('operator')
  @Post('silences')
  async silence(
    @User() user: CurrentUser,
    @By() actor: Actor,
    @Body(zod(SilenceRequest)) body: z.output<typeof SilenceRequest>,
  ): Promise<{ id: string }> {
    await this.assertScope(user, body.serverId);
    await this.checkServer(body.serverId);
    // An unknown rule must not turn into "every rule".
    if (body.ruleId && !(await this.db.maybe('select 1 from alert_rules where id = $1', [body.ruleId]))) {
      throw notFound('Rule');
    }
    const row = await this.db.one<{ id: string }>(
      `insert into silences (server_id, rule_id, subject, reason, ends_at, created_by)
       values ($1, $2, $3, $4, now() + make_interval(mins => $5), $6)
       returning id`,
      [body.serverId, body.ruleId, body.subject, body.reason, body.minutes, user.id],
    );
    await this.audit.write(actor, 'silence.created', row.id, { summary: body.reason, ...body });
    return row;
  }

  @Access('operator')
  @Delete('silences/:id')
  @HttpCode(204)
  async unsilence(
    @User() user: CurrentUser,
    @By() actor: Actor,
    @Param('id', UuidPipe) id: string,
  ): Promise<void> {
    const row = await this.db.maybe<{ server_id: string | null; reason: string }>(
      'select server_id, reason from silences where id = $1',
      [id],
    );
    if (!row) throw notFound('Silence');
    await this.assertScope(user, row.server_id);
    await this.db.query('delete from silences where id = $1', [id]);
    await this.audit.write(actor, 'silence.deleted', id, { summary: row.reason, serverId: row.server_id });
  }

  /** A silence without a server mutes everything, so it takes access to everything. */
  private async assertScope(user: CurrentUser, serverId: string | null): Promise<void> {
    if (serverId) await this.access.assert(user, serverId);
    else if ((await this.access.scope(user)) !== null) throw forbidden('Choose one of your servers');
  }

  private async checkServer(serverId: string | null): Promise<void> {
    if (
      serverId &&
      !(await this.db.maybe('select 1 from servers where id = $1 and archived_at is null', [serverId]))
    ) {
      throw notFound('Server');
    }
  }
}
