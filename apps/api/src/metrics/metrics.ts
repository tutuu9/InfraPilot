import { isMetricName, type MetricsQuery, type MetricsResponse } from '@infrapilot/contracts';
import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { CONFIG, type Config } from '../common/config.js';
import { Db, type Queryable } from '../common/db.js';
import { badRequest } from '../common/errors.js';
import { maintainPartitions, type PartitionedTable } from './partitions.js';

const STEPS = [15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10_800, 21_600, 43_200, 86_400];
/** One or two missing samples are jitter, not an outage. */
const GAP_FILL_SECONDS = 90;
const MAX_SERIES = 60;

@Injectable()
export class Metrics {
  constructor(
    private readonly db: Db,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  private get tables(): PartitionedTable[] {
    const c = this.config;
    return [
      { table: 'metric_samples', period: 'day', retentionDays: c.RETENTION_RAW_DAYS },
      { table: 'metric_5m', period: 'month', retentionDays: c.RETENTION_5M_DAYS },
      { table: 'metric_1h', period: 'month', retentionDays: c.RETENTION_1H_DAYS },
      { table: 'log_entries', period: 'day', retentionDays: c.RETENTION_LOG_DAYS },
    ];
  }

  async maintainPartitions(): Promise<void> {
    for (const spec of this.tables) await maintainPartitions(this.db, spec);
  }

  /** Picks the finest table that covers the range and buckets it into at most `points` steps. */
  async range(serverId: string, query: z.output<typeof MetricsQuery>): Promise<MetricsResponse> {
    const names = query.names.filter(isMetricName);
    if (names.length === 0) throw badRequest('Unknown metric');
    const from = query.from.getTime() / 1000;
    const to = Math.min(query.to.getTime(), Date.now()) / 1000;
    if (!(to > from)) throw badRequest('The time range is empty');

    const age = Date.now() / 1000 - from;
    const wanted = STEPS.find((s) => (to - from) / s <= query.points) ?? 86_400;
    const [resolution, base, table] =
      wanted < 300 && age <= this.config.RETENTION_RAW_DAYS * 86_400
        ? (['raw', 15, 'metric_samples'] as const)
        : wanted < 3600 && age <= this.config.RETENTION_5M_DAYS * 86_400
          ? (['5m', 300, 'metric_5m'] as const)
          : (['1h', 3600, 'metric_1h'] as const);
    const agent = await this.db.maybe<{ seconds: number }>(
      'select interval_seconds as seconds from agents where server_id = $1 order by created_at desc limit 1',
      [serverId],
    );
    const interval = agent?.seconds ?? base;
    const step = STEPS.find((s) => s >= Math.max(wanted, base, interval)) ?? 86_400;
    const [average, maximum] = resolution === 'raw' ? ['value', 'value'] : ['avg', 'max'];

    const series = await this.db.query<{ id: number; name: (typeof names)[number]; subject: string }>(
      `select id, name, subject from metric_series
       where server_id = $1 and name = any($2) and ($3::text is null or subject = $3)
       order by name, subject limit ${MAX_SERIES}`,
      [serverId, names, query.subject ?? null],
    );
    const first = Math.floor(from / step) * step;
    const length = Math.ceil((to - first) / step);
    const rows = await this.db.query<{ id: number; bucket: number; avg: number; max: number }>(
      `select series_id as id, floor(extract(epoch from ts)::float8 / $4)::int as bucket,
              avg(${average}) as avg, max(${maximum}) as max
       from ${table} where series_id = any($1) and ts >= to_timestamp($2) and ts < to_timestamp($3)
       group by 1, 2`,
      [series.map((s) => s.id), first, to, step],
    );
    const index = new Map(series.map((s, i) => [s.id, i]));
    const result = series.map((s) => ({
      name: s.name,
      subject: s.subject || null,
      avg: new Array<number | null>(length).fill(null),
      max: new Array<number | null>(length).fill(null),
    }));
    for (const row of rows) {
      const target = result[index.get(row.id)!]!;
      const at = row.bucket - first / step;
      if (at < 0 || at >= length) continue;
      target.avg[at] = round(row.avg);
      target.max[at] = round(row.max);
    }
    const holes = Math.floor(Math.max(GAP_FILL_SECONDS, interval * 3) / step);
    const kept = result.filter((s) => s.avg.some((v) => v !== null));
    for (const s of kept) {
      fillShortGaps(s.avg, holes);
      fillShortGaps(s.max, holes);
    }
    return {
      stepSeconds: step,
      resolution,
      ts: Array.from({ length }, (_, i) => first + i * step),
      series: kept,
    };
  }

  /** Recomputes the 5-minute and hourly tables for every hour that received samples. */
  async rollup(maxHours = 200): Promise<number> {
    let done = 0;
    while (done < maxHours) {
      const worked = await this.db.tx((tx) => this.rollupNext(tx));
      if (!worked) break;
      done += 1;
    }
    return done;
  }

  private async rollupNext(tx: Queryable): Promise<boolean> {
    const dirty = await tx.maybe<{ server_id: string; hour: Date }>(
      `delete from rollup_dirty where (server_id, hour) in (
         select server_id, hour from rollup_dirty order by marked_at limit 1 for update skip locked
       ) returning server_id, hour`,
    );
    if (!dirty) return false;
    const args = [dirty.server_id, dirty.hour, new Date(dirty.hour.getTime() + 3_600_000)];
    const upsert =
      'on conflict (series_id, ts) do update set avg = excluded.avg, min = excluded.min, max = excluded.max, count = excluded.count';
    await tx.query(
      `insert into metric_5m (series_id, ts, avg, min, max, count)
       select s.series_id, date_bin('5 minutes', s.ts, timestamptz '2000-01-01 00:00:00+00'),
              avg(s.value), min(s.value), max(s.value), count(*)
       from metric_samples s join metric_series m on m.id = s.series_id
       where m.server_id = $1 and s.ts >= $2 and s.ts < $3 group by 1, 2 ${upsert}`,
      args,
    );
    await tx.query(
      `insert into metric_1h (series_id, ts, avg, min, max, count)
       select s.series_id, $2::timestamptz, sum(s.avg * s.count) / sum(s.count), min(s.min), max(s.max), sum(s.count)
       from metric_5m s join metric_series m on m.id = s.series_id
       where m.server_id = $1 and s.ts >= $2 and s.ts < $3 group by 1 ${upsert}`,
      args,
    );
    return true;
  }
}

const round = (value: number) => Number(value.toPrecision(6));

function fillShortGaps(values: (number | null)[], longest: number): void {
  let last = -1;
  for (let i = 0; i < values.length; i++) {
    if (values[i] === null) continue;
    const missing = i - last - 1;
    if (last >= 0 && missing > 0 && missing <= longest) values.fill(values[last]!, last + 1, i);
    last = i;
  }
}
