import type { CurrentUser, Role } from '@infrapilot/contracts';
import { hasRole } from '@infrapilot/contracts';
import {
  type CanActivate,
  createParamDecorator,
  type ExecutionContext,
  Inject,
  Injectable,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyRequest } from 'fastify';
import { AgentAuth, type AgentIdentity } from '../agent/agent-auth.js';
import type { Actor } from '../common/audit.js';
import { CONFIG, type Config } from '../common/config.js';
import { Db } from '../common/db.js';
import { ApiException, forbidden, notFound } from '../common/errors.js';
import { Sessions } from './sessions.js';

const ACCESS = 'infrapilot:access';
export type AccessLevel = 'public' | 'agent' | Role;

/** Every route must say who may call it; a route without this decorator is refused. */
export const Access = (level: AccessLevel) => SetMetadata(ACCESS, level);

export type AuthedRequest = FastifyRequest & {
  user?: CurrentUser;
  sessionId?: string;
  agent?: AgentIdentity;
};

const fromRequest = <T>(pick: (request: AuthedRequest) => T) =>
  createParamDecorator((_: unknown, context: ExecutionContext) =>
    pick(context.switchToHttp().getRequest<AuthedRequest>()),
  );

export const User = fromRequest((request) => request.user);
export const SessionId = fromRequest((request) => request.sessionId);
export const Agent = fromRequest((request) => request.agent);
export const By = fromRequest(
  (request): Actor => ({
    id: request.user?.id ?? null,
    label: request.user?.email ?? 'anonymous',
    ip: request.ip,
  }),
);

@Injectable()
export class AccessGuard implements CanActivate {
  private readonly origin: string;

  constructor(
    private readonly reflector: Reflector,
    private readonly sessions: Sessions,
    private readonly agents: AgentAuth,
    @Inject(CONFIG) config: Config,
  ) {
    this.origin = new URL(config.PUBLIC_URL).origin;
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const level = this.reflector.getAllAndOverride<AccessLevel | undefined>(ACCESS, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!level) throw forbidden('This route has no access rule');
    const request = context.switchToHttp().getRequest<AuthedRequest>();

    if (level === 'agent') {
      request.agent = await this.agents.authenticate(request);
      return true;
    }
    // Agents never send an Origin header, so enrollment is the one public write without this check.
    if (!request.url.startsWith('/agent/')) this.checkOrigin(request);
    if (level === 'public') return true;

    const session = await this.sessions.resolve(request);
    if (!session) throw new ApiException(401, 'unauthorized', 'Sign in to continue');
    request.user = session.user;
    request.sessionId = session.id;
    if (!hasRole(session.user.role, level)) throw forbidden();
    return true;
  }

  /** SameSite cookies already stop most cross-site writes; this also covers sibling subdomains. */
  private checkOrigin(request: FastifyRequest): void {
    if (request.method === 'GET' || request.method === 'HEAD') return;
    if (request.headers.origin !== this.origin) {
      throw new ApiException(403, 'bad_origin', 'Request came from an unexpected origin');
    }
  }
}

/** Which servers a user may see. Unknown and hidden servers look the same: "not found". */
@Injectable()
export class ServerAccess {
  constructor(private readonly db: Db) {}

  /** Null means every server. */
  async scope(user: CurrentUser): Promise<string[] | null> {
    if (user.allServers || hasRole(user.role, 'admin')) return null;
    const rows = await this.db.query<{ server_id: string }>(
      'select server_id from user_server_access where user_id = $1',
      [user.id],
    );
    return rows.map((row) => row.server_id);
  }

  async assert(user: CurrentUser, serverId: string): Promise<void> {
    const scope = await this.scope(user);
    const allowed = scope === null || scope.includes(serverId);
    const exists =
      allowed &&
      (await this.db.maybe('select 1 from servers where id = $1 and archived_at is null', [serverId]));
    if (!exists) throw notFound('Server');
  }
}
