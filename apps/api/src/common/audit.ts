import type { AuditDto, Page } from '@infrapilot/contracts';
import { Injectable } from '@nestjs/common';
import { Db, type Queryable } from './db.js';

export interface Actor {
  id: string | null;
  label: string;
  ip: string | null;
}

export const SYSTEM: Actor = { id: null, label: 'system', ip: null };

@Injectable()
export class Audit {
  constructor(private readonly db: Db) {}

  /** Pass the transaction when the change itself is transactional. Never put secrets into `data`. */
  async write(
    actor: Actor,
    action: string,
    target: string,
    data: Record<string, unknown> = {},
    on: Queryable = this.db,
  ): Promise<void> {
    await on.query(
      'insert into audit_log (actor_id, actor, action, target, ip, data) values ($1, $2, $3, $4, $5, $6)',
      [actor.id, actor.label, action, target, actor.ip, JSON.stringify(data)],
    );
  }

  async list(cursor: string | undefined, action: string | undefined, limit = 50): Promise<Page<AuditDto>> {
    const rows = await this.db.query<AuditDto & { ts: Date }>(
      // "order by id" would sort by the text column of the result, where 99 comes after 129.
      `select a.id::text, a.ts, a.actor, a.action, a.target, s.name as "serverName", a.ip, a.data
       from audit_log a left join servers s on s.id::text = coalesce(a.data->>'serverId', a.target)
       where ($1::bigint is null or a.id < $1) and ($2::text is null or a.action like $2 || '%')
       order by a.id desc limit $3`,
      [cursor && /^\d{1,18}$/.test(cursor) ? cursor : null, action || null, limit + 1],
    );
    const items = rows.slice(0, limit).map((row) => ({ ...row, ts: row.ts.toISOString() }));
    return { items, nextCursor: rows.length > limit ? items.at(-1)!.id : null };
  }
}
