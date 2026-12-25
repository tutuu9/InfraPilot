import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import {
  Batch,
  CommandResult,
  EnrollRequest,
  type EnrollResponse,
  type IngestResponse,
  type SignedCommand,
} from '@infrapilot/contracts';
import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { Actions } from '../actions/actions.js';
import { Access, Agent } from '../auth/access.js';
import { ApiException, badRequest, UuidPipe, zod } from '../common/errors.js';
import { cleanText, mapStrings } from '../common/text.js';
import type { AgentIdentity } from './agent-auth.js';
import { Commands } from './commands.js';
import { Enrollment } from './enrollment.js';
import { Ingest } from './ingest.js';

const gunzipAsync = promisify(gunzip);
const MAX_INFLATED = 16 * 1024 * 1024;

/** Runs after the signature check, so only an enrolled agent can make the server inflate anything. */
async function unpack(body: unknown): Promise<unknown> {
  if (!Buffer.isBuffer(body)) throw new ApiException(415, 'unsupported_media_type', 'Expected a signed body');
  let text: string;
  try {
    text = (await gunzipAsync(body, { maxOutputLength: MAX_INFLATED })).toString('utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') {
      throw new ApiException(413, 'too_large', 'The body is too large');
    }
    throw badRequest('The body is not valid gzip');
  }
  try {
    return mapStrings(JSON.parse(text), cleanText);
  } catch {
    throw badRequest('The body is not valid JSON');
  }
}

@Controller('agent/v1')
export class AgentController {
  constructor(
    private readonly enrollment: Enrollment,
    private readonly ingest: Ingest,
    private readonly commands: Commands,
    private readonly actions: Actions,
  ) {}

  @Access('public')
  @Post('enroll')
  @HttpCode(200)
  enroll(
    @Body(zod(EnrollRequest)) body: EnrollRequest,
    @Req() request: FastifyRequest,
  ): Promise<EnrollResponse> {
    return this.enrollment.enroll(body, request.ip);
  }

  @Access('agent')
  @Post('ingest')
  @HttpCode(200)
  async receive(@Agent() agent: AgentIdentity, @Body() body: unknown): Promise<IngestResponse> {
    return this.ingest.accept(agent, Batch.parse(await unpack(body)));
  }

  @Access('agent')
  @Get('commands')
  async poll(
    @Agent() agent: AgentIdentity,
    @Query('wait') wait: string | undefined,
    @Req() request: FastifyRequest,
  ): Promise<{ commands: SignedCommand[] }> {
    const seconds = Math.min(Math.max(Number(wait) || 0, 0), 25);
    const abort = new AbortController();
    request.raw.once('close', () => abort.abort());
    return { commands: await this.commands.poll(agent.id, seconds, abort.signal) };
  }

  @Access('agent')
  @Post('commands/:id/result')
  @HttpCode(200)
  async result(
    @Agent() agent: AgentIdentity,
    @Param('id', UuidPipe) id: string,
    @Body() body: unknown,
  ): Promise<{ ok: true }> {
    await this.actions.finish(
      id,
      await this.commands.complete(agent, id, CommandResult.parse(await unpack(body))),
    );
    return { ok: true };
  }
}
