import {
  type ActionDto,
  ApproveActionRequest,
  type CurrentUser,
  ProposeActionRequest,
  type UnusedImage,
} from '@infrapilot/contracts';
import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { Access, By, ServerAccess, User } from '../auth/access.js';
import type { Actor } from '../common/audit.js';
import { Db } from '../common/db.js';
import { notFound, UuidPipe, zod } from '../common/errors.js';
import { Actions } from './actions.js';

const ListQuery = z.object({ incidentId: z.uuid().optional() });

@Controller('api')
export class ActionsController {
  constructor(
    private readonly db: Db,
    private readonly actions: Actions,
    private readonly access: ServerAccess,
  ) {}

  @Access('viewer')
  @Get('actions')
  list(
    @User() user: CurrentUser,
    @Query(zod(ListQuery)) query: z.output<typeof ListQuery>,
  ): Promise<ActionDto[]> {
    return this.actions.list(user, query.incidentId ?? null);
  }

  @Access('operator')
  @Get('servers/:id/unused-images')
  async images(@User() user: CurrentUser, @Param('id', UuidPipe) id: string): Promise<UnusedImage[]> {
    await this.access.assert(user, id);
    return this.actions.unusedImages(id, user.id);
  }

  @Access('operator')
  @Post('actions')
  async propose(
    @User() user: CurrentUser,
    @By() actor: Actor,
    @Body(zod(ProposeActionRequest)) body: z.output<typeof ProposeActionRequest>,
  ): Promise<{ id: string }> {
    await this.access.assert(user, body.serverId);
    if (
      body.incidentId &&
      !(await this.db.maybe('select 1 from incidents where id = $1 and server_id = $2', [
        body.incidentId,
        body.serverId,
      ]))
    ) {
      throw notFound('Incident');
    }
    const { serverId, incidentId, reason } = body;
    return {
      id: await this.actions.propose(body.action, { origin: 'user', actor, serverId, incidentId, reason }),
    };
  }

  @Access('operator')
  @Post('actions/:id/approve')
  @HttpCode(204)
  approve(
    @User() user: CurrentUser,
    @By() actor: Actor,
    @Param('id', UuidPipe) id: string,
    @Body(zod(ApproveActionRequest)) body: z.output<typeof ApproveActionRequest>,
  ): Promise<void> {
    return this.actions.approve(user, actor, id, body.password, body.paramsHash);
  }

  @Access('operator')
  @Post('actions/:id/reject')
  @HttpCode(204)
  reject(@User() user: CurrentUser, @By() actor: Actor, @Param('id', UuidPipe) id: string): Promise<void> {
    return this.actions.reject(user, actor, id);
  }
}
