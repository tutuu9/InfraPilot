import { Inject, Injectable, Logger } from '@nestjs/common';
import { Incidents } from '../alerts/incidents.js';
import { CONFIG, type Config } from '../common/config.js';
import { Db } from '../common/db.js';
import { RedisService } from '../common/redis.js';
import { Metrics } from '../metrics/metrics.js';

export const WORKER_SEEN = 'worker-seen';

@Injectable()
export class Housekeeping {
  private readonly logger = new Logger('housekeeping');

  constructor(
    private readonly db: Db,
    private readonly redis: RedisService,
    private readonly metrics: Metrics,
    private readonly incidents: Incidents,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  /** Hourly: new partitions, retention, leftovers. */
  async clean(): Promise<void> {
    await this.metrics.maintainPartitions();
    const statements = [
      'delete from sessions where expires_at < now()',
      "delete from enrollment_tokens where expires_at < now() - interval '1 day'",
      "delete from commands where issued_at < now() - interval '30 days'",
      "delete from notifications where created_at < now() - interval '30 days' and status in ('sent', 'skipped', 'failed')",
      "delete from events where ts < now() - interval '90 days'",
      "delete from silences where ends_at < now() - interval '30 days'",
    ];
    for (const sql of statements) await this.db.query(sql);
    await this.db.query('delete from metric_series where last_ts < now() - make_interval(days => $1)', [
      this.config.RETENTION_1H_DAYS,
    ]);
  }

  /** Every minute: critical incidents nobody took, and proof of life for the outside world. */
  async pulse(): Promise<void> {
    await this.redis.client.set(this.redis.key(WORKER_SEEN), new Date().toISOString());
    await this.remind();
    if (this.config.DEADMAN_URL) {
      const answer = await fetch(this.config.DEADMAN_URL, { signal: AbortSignal.timeout(10_000) }).catch(
        () => null,
      );
      if (!answer?.ok) this.logger.warn('the dead-man switch did not accept the ping');
      await answer?.body?.cancel();
    }
  }

  async remind(): Promise<void> {
    const minutes = this.config.NOTIFY_REMINDER_MINUTES;
    const due = await this.db.query<{ id: string; round: number }>(
      `select i.id, floor(extract(epoch from now() - i.opened_at) / 60 / $1::int)::int as round from incidents i
       join servers s on s.id = i.server_id and s.archived_at is null
       where i.status = 'open' and i.severity = 'critical'
         and greatest(i.opened_at, (select max(sent_at) from notifications where incident_id = i.id))
             < now() - make_interval(mins => $1::int)`,
      [minutes],
    );
    for (const { id, round } of due) {
      const notification = await this.incidents.enqueue(this.db, id, 'reminder', String(round));
      if (notification) await this.incidents.dispatch([{ id: notification, delayMs: 0 }]);
    }
  }
}
