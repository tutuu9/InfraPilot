import type { Queryable } from '../common/db.js';

type Period = 'day' | 'month';

const start = (time: Date, period: Period) =>
  new Date(Date.UTC(time.getUTCFullYear(), time.getUTCMonth(), period === 'day' ? time.getUTCDate() : 1));

const next = (time: Date, period: Period) =>
  period === 'day'
    ? new Date(time.getTime() + 86_400_000)
    : new Date(Date.UTC(time.getUTCFullYear(), time.getUTCMonth() + 1, 1));

export interface PartitionedTable {
  table: 'metric_samples' | 'metric_5m' | 'metric_1h' | 'log_entries';
  period: Period;
  retentionDays: number;
}

/** Creates partitions for the whole retention window plus two days, and drops the ones past it. */
export async function maintainPartitions(
  db: Queryable,
  spec: PartitionedTable,
  now = new Date(),
): Promise<void> {
  const { table, period, retentionDays } = spec;
  const oldest = start(new Date(now.getTime() - retentionDays * 86_400_000), period);
  const prefix = `${table}_p`;
  const existing = await db.query<{ name: string }>(
    'select c.relname as name from pg_inherits i join pg_class c on c.oid = i.inhrelid where i.inhparent = $1::regclass',
    [table],
  );
  const names = new Set(existing.map((row) => row.name));

  for (let from = oldest; from.getTime() < now.getTime() + 2 * 86_400_000; from = next(from, period)) {
    const name = `${prefix}${from.toISOString().slice(0, 10).replaceAll('-', '')}`;
    if (names.has(name)) continue;
    // Identifiers and dates are generated above, never taken from input.
    await db.query(
      `create table if not exists ${name} partition of ${table}
       for values from ('${from.toISOString()}') to ('${next(from, period).toISOString()}')`,
    );
  }
  for (const name of names) {
    const match = new RegExp(`^${prefix}(\\d{4})(\\d{2})(\\d{2})$`).exec(name);
    if (!match) continue;
    const from = new Date(`${match[1]}-${match[2]}-${match[3]}T00:00:00Z`);
    if (from < oldest) await db.query(`drop table if exists ${name}`);
  }
}
