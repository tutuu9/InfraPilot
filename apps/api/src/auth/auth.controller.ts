import { ChangePasswordRequest, type CurrentUser, LoginRequest } from '@infrapilot/contracts';
import { Body, Controller, Get, HttpCode, Post, Req, Res } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { type Actor, Audit } from '../common/audit.js';
import { Db } from '../common/db.js';
import { ApiException, zod } from '../common/errors.js';
import { Access, By, SessionId, User } from './access.js';
import { Passwords } from './passwords.js';
import { Sessions } from './sessions.js';

@Controller('api/auth')
export class AuthController {
  constructor(
    private readonly db: Db,
    private readonly audit: Audit,
    private readonly passwords: Passwords,
    private readonly sessions: Sessions,
  ) {}

  @Access('public')
  @Post('login')
  @HttpCode(204)
  async login(
    @Body(zod(LoginRequest)) body: z.output<typeof LoginRequest>,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<void> {
    const actor: Actor = { id: null, label: body.email, ip: request.ip };
    try {
      const userId = await this.passwords.login(body.email, body.password, request.ip);
      await this.sessions.start(userId, request, reply);
      await this.audit.write({ ...actor, id: userId }, 'auth.login', body.email);
    } catch (error) {
      if (error instanceof ApiException) {
        await this.audit.write(actor, 'auth.login_failed', body.email, { reason: error.code });
      }
      throw error;
    }
  }

  @Access('viewer')
  @Post('logout')
  @HttpCode(204)
  async logout(
    @SessionId() sessionId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<void> {
    await this.sessions.end(sessionId, reply);
  }

  @Access('viewer')
  @Get('me')
  me(@User() user: CurrentUser): CurrentUser {
    return user;
  }

  @Access('viewer')
  @Post('password')
  @HttpCode(204)
  async changePassword(
    @User() user: CurrentUser,
    @SessionId() sessionId: string,
    @By() actor: Actor,
    @Body(zod(ChangePasswordRequest)) body: z.output<typeof ChangePasswordRequest>,
  ): Promise<void> {
    await this.passwords.confirm(user, body.currentPassword);
    const passwordHash = await this.passwords.hash(body.newPassword);
    await this.db.tx(async (tx) => {
      await tx.query('update users set password_hash = $2 where id = $1', [user.id, passwordHash]);
      await this.sessions.revokeAll(user.id, tx, sessionId);
      await this.audit.write(actor, 'auth.password_changed', user.email, {}, tx);
    });
  }
}
