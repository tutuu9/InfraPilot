import { randomUUID } from 'node:crypto';
import type { Command, CommandResult, SignedCommand } from '@infrapilot/contracts';
import { Injectable } from '@nestjs/common';
import { Db, type Queryable } from '../common/db.js';
import { conflict, notFound } from '../common/errors.js';
import { RedisService } from '../common/redis.js';
import { cleanText, mapStrings, redactor } from '../common/text.js';
import type { AgentIdentity } from './agent-auth.js';
import { CommandKey } from './command-key.js';

export interface NewCommand {
  serverId: string;
  kind: Command['kind'];
  name: string;
  params: Record<string, unknown>;
  ttlSeconds: number;
  requestedBy: string | null;
}

/** Hands signed commands to agents and results back to whoever waits for them. */
@Injectable()
export class Commands {
  constructor(
    private readonly db: Db,
    private readonly redis: RedisService,
    private readonly key: CommandKey,
  ) {}

  /** Call `announce` after the surrounding transaction has committed. */
  async issue(
    command: NewCommand,
    on: Queryable = this.db,
  ): Promise<{ id: string; announce(): Promise<void> }> {
    const agent = await on.maybe<{ id: string }>(
      'select id from agents where server_id = $1 and revoked_at is null',
      [command.serverId],
    );
    if (!agent) throw conflict('This server has no active agent', 'no_agent');
    const issuedAt = Date.now();
    const body: Command = {
      v: 1,
      id: randomUUID(),
      kind: command.kind,
      name: command.name,
      params: command.params,
      issuedAt,
      expiresAt: issuedAt + command.ttlSeconds * 1000,
    };
    const payload = JSON.stringify(body);
    await on.query(
      `insert into commands (id, agent_id, server_id, kind, name, params, payload, signature, requested_by, expires_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        body.id,
        agent.id,
        command.serverId,
        body.kind,
        body.name,
        JSON.stringify(command.params),
        payload,
        this.key.sign(agent.id, payload),
        command.requestedBy,
        new Date(body.expiresAt),
      ],
    );
    return { id: body.id, announce: () => this.redis.signal(`commands:${agent.id}`) };
  }

  /** Long poll. Every command is handed out once. */
  async poll(agentId: string, waitSeconds: number, abort: AbortSignal): Promise<SignedCommand[]> {
    const signal = await this.redis.listen(`commands:${agentId}`);
    try {
      const first = await this.take(agentId);
      if (first.length > 0 || waitSeconds === 0) return first;
      await signal.woken(waitSeconds * 1000, abort);
      // Nobody is left to receive the commands: keep them for the next poll.
      return abort.aborted ? [] : await this.take(agentId);
    } finally {
      signal.close();
    }
  }

  private take(agentId: string): Promise<SignedCommand[]> {
    return this.db.query<SignedCommand>(
      `update commands set delivered_at = now() where id in (
         select id from commands where agent_id = $1 and delivered_at is null and expires_at > now()
         order by issued_at limit 5 for update skip locked
       ) returning payload, signature`,
      [agentId],
    );
  }

  /** Stores and returns the first result; a repeated report changes nothing. */
  async complete(agent: AgentIdentity, commandId: string, result: CommandResult): Promise<CommandResult> {
    const command = await this.db.maybe<{ kind: Command['kind'] }>(
      'select kind from commands where id = $1 and agent_id = $2',
      [commandId, agent.id],
    );
    if (!command) throw notFound('Command');
    // Diagnostics carry log lines and command names. Action results are ids and states, which the
    // redactor would mistake for keys.
    const safe =
      command.kind === 'diagnostic'
        ? mapStrings(result, (text) => redactor.redact(cleanText(text)))
        : mapStrings(result, cleanText);
    const row = await this.db.one<{ result: CommandResult }>(
      `update commands set result = coalesce(result, $2), finished_at = coalesce(finished_at, now())
       where id = $1 returning result`,
      [commandId, JSON.stringify(safe)],
    );
    await this.redis.signal(`result:${commandId}`);
    return row.result;
  }

  async result(commandId: string): Promise<CommandResult | null> {
    const row = await this.db.maybe<{ result: CommandResult | null }>(
      'select result from commands where id = $1',
      [commandId],
    );
    return row?.result ?? null;
  }

  /** Issues a command and waits for its result. Null means the agent did not answer in time. */
  async run(command: NewCommand): Promise<CommandResult | null> {
    const issued = await this.issue(command);
    const signal = await this.redis.listen(`result:${issued.id}`);
    try {
      await issued.announce();
      const deadline = Date.now() + command.ttlSeconds * 1000;
      for (;;) {
        const result = await this.result(issued.id);
        const left = deadline - Date.now();
        if (result || left <= 0) return result;
        await signal.woken(Math.min(left, 5000));
      }
    } finally {
      signal.close();
    }
  }
}
