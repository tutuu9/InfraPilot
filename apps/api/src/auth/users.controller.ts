import {
  CreateUserRequest,
  type CurrentUser,
  canManageRole,
  type Role,
  UpdateUserRequest,
  type UserDto,
} from '@infrapilot/contracts';
import { Body, Controller, Get, HttpCode, Param, Patch, Post } from '@nestjs/common';
import type { z } from 'zod';
import { type Actor, Audit } from '../common/audit.js';
import { Db, type Queryable } from '../common/db.js';
import { badRequest, conflict, forbidden, notFound, UuidPipe, zod } from '../common/errors.js';
import { Access, By, User } from './access.js';
import { Passwords } from './passwords.js';
import { Sessions } from './sessions.js';

interface UserRow {
  id: string;
  email: string;
  name: string;
  role: Role;
  all_servers: boolean;
  disabled_at: Date | null;
  created_at: Date;
  last_login_at: Date | null;
  server_ids: string[];
}

const SELECT = `select u.*, array(select server_id::text from user_server_access where user_id = u.id) as server_ids
                from users u`;

const toDto = (row: UserRow): UserDto => ({
  id: row.id,
  email: row.email,
  name: row.name,
  role: row.role,
  allServers: row.all_servers,
  serverIds: row.server_ids,
  disabled: row.disabled_at !== null,
  createdAt: row.created_at.toISOString(),
  lastLoginAt: row.last_login_at?.toISOString() ?? null,
});

@Controller('api/users')
export class UsersController {
  constructor(
    private readonly db: Db,
    private readonly audit: Audit,
    private readonly passwords: Passwords,
    private readonly sessions: Sessions,
  ) {}

  @Access('admin')
  @Get()
  async list(): Promise<UserDto[]> {
    return (await this.db.query<UserRow>(`${SELECT} order by u.created_at`)).map(toDto);
  }

  @Access('admin')
  @Post()
  async create(
    @User() user: CurrentUser,
    @By() actor: Actor,
    @Body(zod(CreateUserRequest)) body: z.output<typeof CreateUserRequest>,
  ): Promise<UserDto> {
    if (!canManageRole(user.role, body.role)) throw forbidden('You cannot grant this role');
    const passwordHash = await this.passwords.hash(body.password);
    return this.db.tx(async (tx) => {
      const created = await tx.maybe<{ id: string }>(
        `insert into users (email, name, password_hash, role, all_servers) values ($1, $2, $3, $4, $5)
         on conflict (email) do nothing returning id`,
        [body.email, body.name, passwordHash, body.role, body.allServers],
      );
      if (!created) throw conflict('An account with this e-mail already exists');
      await this.assignServers(tx, created.id, body.serverIds);
      await this.audit.write(actor, 'user.created', body.email, { role: body.role }, tx);
      return toDto(await tx.one<UserRow>(`${SELECT} where u.id = $1`, [created.id]));
    });
  }

  @Access('admin')
  @Patch(':id')
  @HttpCode(200)
  async update(
    @User() user: CurrentUser,
    @By() actor: Actor,
    @Param('id', UuidPipe) id: string,
    @Body(zod(UpdateUserRequest)) body: z.output<typeof UpdateUserRequest>,
  ): Promise<UserDto> {
    const passwordHash = body.password ? await this.passwords.hash(body.password) : null;
    return this.db.tx(async (tx) => {
      const target = await tx.maybe<UserRow>(`${SELECT} where u.id = $1 for update of u`, [id]);
      if (!target) throw notFound('User');
      if (id === user.id) throw badRequest('Use your profile to change your own account');
      if (!canManageRole(user.role, target.role)) throw forbidden('You cannot change this account');
      if (body.role && !canManageRole(user.role, body.role)) throw forbidden('You cannot grant this role');
      await tx.query(
        `update users set name = coalesce($2, name), role = coalesce($3, role),
           all_servers = coalesce($4, all_servers), password_hash = coalesce($5, password_hash),
           disabled_at = case when $6::boolean is null then disabled_at when $6 then coalesce(disabled_at, now()) end
         where id = $1`,
        [id, body.name, body.role, body.allServers, passwordHash, body.disabled],
      );
      if (body.serverIds) {
        await tx.query('delete from user_server_access where user_id = $1', [id]);
        await this.assignServers(tx, id, body.serverIds);
      }
      if (body.role || body.disabled || passwordHash) await this.sessions.revokeAll(id, tx);
      const { password: _, ...changes } = body;
      await this.audit.write(
        actor,
        'user.updated',
        target.email,
        { ...changes, passwordReset: passwordHash !== null },
        tx,
      );
      return toDto(await tx.one<UserRow>(`${SELECT} where u.id = $1`, [id]));
    });
  }

  private async assignServers(tx: Queryable, userId: string, serverIds: string[]): Promise<void> {
    await tx.query(
      `insert into user_server_access (user_id, server_id)
       select $1, id from servers where id = any($2::uuid[]) on conflict do nothing`,
      [userId, serverIds],
    );
  }
}
