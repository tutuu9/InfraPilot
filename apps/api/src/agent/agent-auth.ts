import { publicKeyFromBase64, requestCanonical, verifyMessage } from '@infrapilot/contracts/node';
import { Injectable } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { Db } from '../common/db.js';
import { ApiException, tooMany } from '../common/errors.js';
import { RedisService } from '../common/redis.js';

const MAX_SKEW_MS = 5 * 60_000;
const NONCE_SECONDS = 600;
/** Leaves room to drain a week of buffered data in a few minutes. */
const REQUESTS_PER_MINUTE = 300;

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

export interface AgentIdentity {
  id: string;
  serverId: string;
}

const refuse = (code: string, message: string, extra = {}) => new ApiException(401, code, message, extra);

@Injectable()
export class AgentAuth {
  constructor(
    private readonly db: Db,
    private readonly redis: RedisService,
  ) {}

  /** The server id comes from the key that signed the request, never from the request itself. */
  async authenticate(request: FastifyRequest): Promise<AgentIdentity> {
    const header = (name: string) => String(request.headers[`x-infrapilot-${name}`] ?? '');
    const agentId = header('agent');
    const nonce = header('nonce');
    const timestamp = Number(header('timestamp'));
    if (!UUID.test(agentId) || !/^[0-9a-f]{32}$/.test(nonce) || !Number.isSafeInteger(timestamp)) {
      throw refuse('unsigned', 'Signature headers are missing or malformed');
    }

    const agent = await this.db.maybe<{ public_key: string; server_id: string }>(
      `select a.public_key, a.server_id from agents a join servers s on s.id = a.server_id
       where a.id = $1 and a.revoked_at is null and s.archived_at is null`,
      [agentId],
    );
    const body = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
    const message = requestCanonical({
      method: request.method,
      path: request.raw.url ?? '',
      agentId,
      timestamp,
      nonce,
      body,
    });
    const genuine =
      agent && verifyMessage(message, header('signature'), publicKeyFromBase64(agent.public_key));
    if (!genuine) throw refuse('bad_signature', 'Unknown agent or wrong signature');

    // Only a genuine agent learns the server time, so it can correct a wrong clock.
    const serverTime = Date.now();
    if (Math.abs(serverTime - timestamp) > MAX_SKEW_MS) {
      throw refuse('clock_skew', 'Request time is too far off', { serverTime });
    }
    const wait = await this.redis.hit(`agent:${agentId}`, REQUESTS_PER_MINUTE, 60);
    if (wait) throw tooMany(wait);
    if (!(await this.redis.claimOnce(`nonce:${agentId}:${nonce}`, NONCE_SECONDS))) {
      throw refuse('replayed', 'This request was already received');
    }
    return { id: agentId, serverId: agent.server_id };
  }
}
