import type { EnrollmentDto, EnrollRequest, EnrollResponse } from '@infrapilot/contracts';
import { publicKeyFromBase64 } from '@infrapilot/contracts/node';
import { Injectable } from '@nestjs/common';
import { randomToken, sha256 } from '../auth/sessions.js';
import { type Actor, Audit } from '../common/audit.js';
import { Db } from '../common/db.js';
import { ApiException, badRequest, conflict, tooMany } from '../common/errors.js';
import { RedisService } from '../common/redis.js';
import { cleanText } from '../common/text.js';
import { CommandKey } from './command-key.js';

const TOKEN_MINUTES = 15;

@Injectable()
export class Enrollment {
  constructor(
    private readonly db: Db,
    private readonly audit: Audit,
    private readonly redis: RedisService,
    private readonly commandKey: CommandKey,
  ) {}

  /** Creates a one-time token. Earlier unused tokens of the server stop working. */
  async createToken(serverId: string, actor: Actor): Promise<EnrollmentDto> {
    const token = randomToken();
    return this.db.tx(async (tx) => {
      await tx.query(
        'update enrollment_tokens set used_at = now() where server_id = $1 and used_at is null',
        [serverId],
      );
      const row = await tx.one<{ expires_at: Date }>(
        `insert into enrollment_tokens (server_id, token_hash, created_by, expires_at)
         values ($1, $2, $3, now() + make_interval(mins => $4)) returning expires_at`,
        [serverId, sha256(token), actor.id, TOKEN_MINUTES],
      );
      await this.audit.write(actor, 'server.enrollment_token_created', serverId, {}, tx);
      return { token, expiresAt: row.expires_at.toISOString() };
    });
  }

  async enroll(request: EnrollRequest, ip: string): Promise<EnrollResponse> {
    const wait = await this.redis.hit(`enroll:${ip}`, 10, 60);
    if (wait) throw tooMany(wait);
    try {
      publicKeyFromBase64(request.publicKey);
    } catch {
      throw badRequest('The public key is not a valid Ed25519 key');
    }
    return this.db.tx(async (tx) => {
      const token = await tx.maybe<{ server_id: string }>(
        `update enrollment_tokens t set used_at = now() from servers s
         where t.token_hash = $1 and t.used_at is null and t.expires_at > now()
           and s.id = t.server_id and s.archived_at is null
         returning t.server_id`,
        [sha256(request.token)],
      );
      if (!token) throw new ApiException(401, 'bad_token', 'The enrollment token is wrong, used or expired');
      const serverId = token.server_id;
      if (await tx.maybe('select 1 from agents where public_key = $1', [request.publicKey])) {
        throw conflict('This key is already enrolled');
      }
      // Enrolling again replaces the previous agent of the server.
      await tx.query('update agents set revoked_at = now() where server_id = $1 and revoked_at is null', [
        serverId,
      ]);
      const agent = await tx.one<{ id: string }>(
        'insert into agents (server_id, public_key, version) values ($1, $2, $3) returning id',
        [serverId, request.publicKey, cleanText(request.agentVersion)],
      );
      const actor: Actor = { id: null, label: `agent ${agent.id}`, ip };
      await this.audit.write(
        actor,
        'agent.enrolled',
        serverId,
        { hostname: cleanText(request.hostname) },
        tx,
      );
      return {
        agentId: agent.id,
        serverId,
        commandPublicKey: this.commandKey.publicKey,
        serverTime: Date.now(),
      };
    });
  }
}
