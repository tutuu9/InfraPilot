import { createHash, randomBytes } from 'node:crypto';
import type { CurrentUser, Role } from '@infrapilot/contracts';
import { Inject, Injectable } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { CONFIG, type Config } from '../common/config.js';
import { Db, type Queryable } from '../common/db.js';

const LIFETIME_SECONDS = 7 * 86_400;

export const sha256 = (value: string) => createHash('sha256').update(value).digest();
export const randomToken = () => randomBytes(32).toString('base64url');

@Injectable()
export class Sessions {
  private readonly secure: boolean;
  /** The `__Host-` prefix makes browsers refuse the cookie from a subdomain or over plain HTTP. */
  readonly cookie: string;

  constructor(
    private readonly db: Db,
    @Inject(CONFIG) config: Config,
  ) {
    this.secure = new URL(config.PUBLIC_URL).protocol === 'https:';
    this.cookie = this.secure ? '__Host-infrapilot' : 'infrapilot';
  }

  async start(userId: string, request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const token = randomToken();
    await this.db.query(
      `insert into sessions (user_id, token_hash, ip, user_agent, expires_at)
       values ($1, $2, $3, $4, now() + make_interval(secs => $5))`,
      [
        userId,
        sha256(token),
        request.ip,
        String(request.headers['user-agent'] ?? '').slice(0, 200),
        LIFETIME_SECONDS,
      ],
    );
    reply.setCookie(this.cookie, token, {
      path: '/',
      httpOnly: true,
      sameSite: 'strict',
      secure: this.secure,
      maxAge: LIFETIME_SECONDS,
    });
  }

  async resolve(request: FastifyRequest): Promise<{ id: string; user: CurrentUser } | null> {
    const token = request.cookies[this.cookie];
    if (!token) return null;
    const row = await this.db.maybe<{
      session_id: string;
      stale: boolean;
      id: string;
      email: string;
      name: string;
      role: Role;
      all_servers: boolean;
    }>(
      `select s.id as session_id, s.last_seen_at < now() - interval '5 minutes' as stale,
              u.id, u.email, u.name, u.role, u.all_servers
       from sessions s join users u on u.id = s.user_id
       where s.token_hash = $1 and s.expires_at > now() and u.disabled_at is null`,
      [sha256(token)],
    );
    if (!row) return null;
    if (row.stale)
      await this.db.query('update sessions set last_seen_at = now() where id = $1', [row.session_id]);
    const { id, email, name, role, all_servers: allServers } = row;
    return { id: row.session_id, user: { id, email, name, role, allServers } };
  }

  async end(sessionId: string, reply: FastifyReply): Promise<void> {
    await this.db.query('delete from sessions where id = $1', [sessionId]);
    reply.clearCookie(this.cookie, { path: '/', secure: this.secure });
  }

  /** Signs the user out everywhere, optionally keeping the session that asked for it. */
  async revokeAll(userId: string, on: Queryable = this.db, keep: string | null = null): Promise<void> {
    await on.query('delete from sessions where user_id = $1 and ($2::uuid is null or id <> $2)', [
      userId,
      keep,
    ]);
  }
}
