import type { AuditDto, Page, SystemStatus } from '@infrapilot/contracts';
import { Controller, Get, Inject, Query } from '@nestjs/common';
import { z } from 'zod';
import { Access } from '../auth/access.js';
import { Audit } from '../common/audit.js';
import { CONFIG, type Config, VERSION } from '../common/config.js';
import { Db } from '../common/db.js';
import { zod } from '../common/errors.js';
import { Jobs } from '../common/jobs.js';
import { RedisService } from '../common/redis.js';
import { WORKER_SEEN } from './housekeeping.js';

const AuditQuery = z.object({
  cursor: z.string().max(20).optional(),
  action: z
    .string()
    .regex(/^[a-z_.]{1,60}$/)
    .optional(),
});

/** Is InfraPilot itself healthy, and who did what. */
@Controller('api')
export class SystemController {
  constructor(
    private readonly db: Db,
    private readonly redis: RedisService,
    private readonly jobs: Jobs,
    private readonly audit: Audit,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  @Access('admin')
  @Get('audit')
  log(@Query(zod(AuditQuery)) query: z.output<typeof AuditQuery>): Promise<Page<AuditDto>> {
    return this.audit.list(query.cursor, query.action);
  }

  @Access('admin')
  @Get('system')
  async status(): Promise<SystemStatus> {
    const [queues, workerSeenAt, outbox] = await Promise.all([
      Promise.all(
        Object.entries(this.jobs.queues).map(async ([name, queue]) => {
          const counts = await queue.getJobCounts('waiting', 'active', 'delayed', 'failed');
          const { waiting = 0, active = 0, delayed = 0, failed = 0 } = counts;
          return { name, waiting, active, delayed, failed };
        }),
      ),
      this.redis.client.get(this.redis.key(WORKER_SEEN)),
      this.db.one<{ pending: number; failed: number; last_error: string | null; bytes: number }>(
        `select count(*) filter (where status = 'pending') as pending,
                count(*) filter (where status = 'failed' and created_at > now() - interval '1 day') as failed,
                (select last_error from notifications where last_error is not null order by created_at desc limit 1) as last_error,
                pg_database_size(current_database()) as bytes
         from notifications`,
      ),
    ]);
    const { config } = this;
    return {
      version: VERSION,
      queues,
      workerSeenAt,
      notifications: {
        channel: 'Telegram',
        configured: Boolean(config.TELEGRAM_BOT_TOKEN && config.TELEGRAM_CHAT_ID),
        pending: outbox.pending,
        failed: outbox.failed,
        lastError: outbox.last_error,
      },
      deadman: Boolean(config.DEADMAN_URL),
      retentionDays: {
        raw: config.RETENTION_RAW_DAYS,
        fiveMinute: config.RETENTION_5M_DAYS,
        hourly: config.RETENTION_1H_DAYS,
        logs: config.RETENTION_LOG_DAYS,
      },
      databaseBytes: outbox.bytes,
    };
  }
}
