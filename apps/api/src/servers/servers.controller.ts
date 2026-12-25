import {
  CreateServerRequest,
  type CurrentUser,
  DIAGNOSTICS,
  type DiagnosticResponse,
  type EnrollmentDto,
  LogsQuery,
  MetricsQuery,
  type MetricsResponse,
  type Overview,
  RunDiagnosticRequest,
  type ServerDetail,
  type ServerSummary,
  UpdateServerRequest,
} from '@infrapilot/contracts';
import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import type { z } from 'zod';
import { Commands } from '../agent/commands.js';
import { Enrollment } from '../agent/enrollment.js';
import { Access, By, ServerAccess, User } from '../auth/access.js';
import { type Actor, Audit } from '../common/audit.js';
import { tooMany, UuidPipe, zod } from '../common/errors.js';
import { RedisService } from '../common/redis.js';
import { Metrics } from '../metrics/metrics.js';
import { Servers } from './servers.js';

@Controller('api')
export class ServersController {
  constructor(
    private readonly servers: Servers,
    private readonly access: ServerAccess,
    private readonly enrollment: Enrollment,
    private readonly metrics: Metrics,
    private readonly commands: Commands,
    private readonly audit: Audit,
    private readonly redis: RedisService,
  ) {}

  @Access('viewer')
  @Get('overview')
  async overview(@User() user: CurrentUser): Promise<Overview> {
    return this.servers.overview(await this.access.scope(user));
  }

  @Access('viewer')
  @Get('services')
  async allServices(@User() user: CurrentUser) {
    const scope = await this.access.scope(user);
    const [services, checks, backups] = await Promise.all([
      this.servers.services(scope),
      this.servers.checks(scope),
      this.servers.backups(scope),
    ]);
    return { services, checks, backups };
  }

  @Access('viewer')
  @Get('events')
  async allEvents(@User() user: CurrentUser) {
    return this.servers.events(await this.access.scope(user), null, 50);
  }

  @Access('viewer')
  @Get('servers')
  list(@User() user: CurrentUser): Promise<ServerSummary[]> {
    return this.servers.list(user);
  }

  @Access('admin')
  @Post('servers')
  create(
    @By() actor: Actor,
    @Body(zod(CreateServerRequest)) body: z.output<typeof CreateServerRequest>,
  ): Promise<{ id: string }> {
    return this.servers.create(actor, body);
  }

  @Access('viewer')
  @Get('servers/:id')
  detail(@User() user: CurrentUser, @Param('id', UuidPipe) id: string): Promise<ServerDetail> {
    return this.servers.detail(user, id);
  }

  @Access('admin')
  @Patch('servers/:id')
  @HttpCode(204)
  update(
    @By() actor: Actor,
    @Param('id', UuidPipe) id: string,
    @Body(zod(UpdateServerRequest)) body: z.output<typeof UpdateServerRequest>,
  ): Promise<void> {
    return this.servers.update(actor, id, body);
  }

  @Access('admin')
  @Delete('servers/:id')
  @HttpCode(204)
  archive(@By() actor: Actor, @Param('id', UuidPipe) id: string): Promise<void> {
    return this.servers.archive(actor, id);
  }

  @Access('admin')
  @Post('servers/:id/enrollment')
  async enroll(
    @User() user: CurrentUser,
    @By() actor: Actor,
    @Param('id', UuidPipe) id: string,
  ): Promise<EnrollmentDto> {
    await this.access.assert(user, id);
    return this.enrollment.createToken(id, actor);
  }

  @Access('admin')
  @Delete('servers/:id/agent')
  @HttpCode(204)
  revokeAgent(@By() actor: Actor, @Param('id', UuidPipe) id: string): Promise<void> {
    return this.servers.revokeAgent(actor, id);
  }

  @Access('viewer')
  @Get('servers/:id/metrics')
  async range(
    @User() user: CurrentUser,
    @Param('id', UuidPipe) id: string,
    @Query(zod(MetricsQuery)) query: z.output<typeof MetricsQuery>,
  ): Promise<MetricsResponse> {
    await this.access.assert(user, id);
    return this.metrics.range(id, query);
  }

  @Access('viewer')
  @Get('servers/:id/services')
  async services(@User() user: CurrentUser, @Param('id', UuidPipe) id: string) {
    await this.access.assert(user, id);
    const [services, checks, backups] = await Promise.all([
      this.servers.services(null, id),
      this.servers.checks(null, id),
      this.servers.backups(null, id),
    ]);
    return { services, checks, backups };
  }

  @Access('viewer')
  @Get('servers/:id/events')
  async events(@User() user: CurrentUser, @Param('id', UuidPipe) id: string) {
    await this.access.assert(user, id);
    return this.servers.events(null, id, 100);
  }

  @Access('viewer')
  @Get('servers/:id/logs')
  async logs(
    @User() user: CurrentUser,
    @Param('id', UuidPipe) id: string,
    @Query(zod(LogsQuery)) query: z.output<typeof LogsQuery>,
  ) {
    await this.access.assert(user, id);
    return this.servers.logs(id, query);
  }

  /** Runs one allowlisted, read-only diagnostic on the server and waits for the answer. */
  @Access('operator')
  @Post('servers/:id/diagnostics')
  @HttpCode(200)
  async diagnose(
    @User() user: CurrentUser,
    @By() actor: Actor,
    @Param('id', UuidPipe) id: string,
    @Body(zod(RunDiagnosticRequest)) body: z.output<typeof RunDiagnosticRequest>,
  ): Promise<DiagnosticResponse> {
    await this.access.assert(user, id);
    const params = DIAGNOSTICS[body.name].parse(body.params);
    const wait = await this.redis.hit(`diagnostics:${user.id}`, 30, 60);
    if (wait) throw tooMany(wait);
    await this.audit.write(actor, 'diagnostic.run', id, { name: body.name, params });
    const started = Date.now();
    const result = await this.commands.run({
      serverId: id,
      kind: 'diagnostic',
      name: body.name,
      params,
      ttlSeconds: 25,
      requestedBy: user.id,
    });
    return {
      ok: result?.ok ?? false,
      data: result?.data ?? null,
      error: result
        ? (result.error ?? null)
        : { code: 'timeout', message: 'The agent did not answer in time' },
      durationMs: Date.now() - started,
    };
  }
}
