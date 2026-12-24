import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import pg from 'pg';
import { CONFIG, type Config } from './config.js';

// Counters and sizes stay far below 2^53, so plain numbers are safe and simpler than strings.
pg.types.setTypeParser(pg.types.builtins.INT8, Number);

export interface Queryable {
  query<T>(text: string, values?: unknown[]): Promise<T[]>;
  /** Exactly one row expected. */
  one<T>(text: string, values?: unknown[]): Promise<T>;
  maybe<T>(text: string, values?: unknown[]): Promise<T | null>;
}

class Executor implements Queryable {
  constructor(private readonly target: pg.Pool | pg.PoolClient) {}

  async query<T>(text: string, values: unknown[] = []): Promise<T[]> {
    return (await this.target.query(text, values)).rows as T[];
  }

  async maybe<T>(text: string, values: unknown[] = []): Promise<T | null> {
    return (await this.query<T>(text, values))[0] ?? null;
  }

  async one<T>(text: string, values: unknown[] = []): Promise<T> {
    const row = await this.maybe<T>(text, values);
    if (!row) throw new Error('query returned no row');
    return row;
  }
}

export function createPool(
  config: Pick<Config, 'DATABASE_URL' | 'DATABASE_PASSWORD' | 'DATABASE_POOL_SIZE'>,
) {
  const url = new URL(config.DATABASE_URL);
  if (config.DATABASE_PASSWORD) url.password = encodeURIComponent(config.DATABASE_PASSWORD);
  const pool = new pg.Pool({
    connectionString: url.toString(),
    max: config.DATABASE_POOL_SIZE,
    connectionTimeoutMillis: 10_000,
    statement_timeout: 30_000,
    application_name: 'infrapilot',
  });
  // An idle connection dropped by the server is replaced on the next query.
  pool.on('error', () => {});
  return pool;
}

@Injectable()
export class Db extends Executor implements OnModuleDestroy {
  readonly pool: pg.Pool;

  constructor(@Inject(CONFIG) config: Config) {
    const pool = createPool(config);
    super(pool);
    this.pool = pool;
  }

  async tx<T>(work: (tx: Queryable) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let broken: Error | undefined;
    try {
      await client.query('begin');
      const result = await work(new Executor(client));
      await client.query('commit');
      return result;
    } catch (error) {
      await client.query('rollback').catch((e: Error) => {
        broken = e;
      });
      throw error;
    } finally {
      client.release(broken);
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool.end();
  }
}
