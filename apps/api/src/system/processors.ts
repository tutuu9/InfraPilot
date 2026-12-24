import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { type Job, type RedisClient, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import { Actions } from '../actions/actions.js';
import { Investigator } from '../ai/investigator.js';
import { AlertEngine } from '../alerts/engine.js';
import { Notifier } from '../alerts/notifier.js';
import { CONFIG, type Config } from '../common/config.js';
import { Jobs, type QueueName, queueConnection } from '../common/jobs.js';
import { Metrics } from '../metrics/metrics.js';
import { Housekeeping } from './housekeeping.js';

const SECOND = 1000;
const MINUTE = 60 * SECOND;

/** Connects queues to the services that do the work. */
@Injectable()
export class Processors implements OnModuleDestroy {
  private readonly logger = new Logger('worker');
  private readonly workers: Worker[] = [];
  private readonly connections: Redis[] = [];

  constructor(
    private readonly jobs: Jobs,
    private readonly alerts: AlertEngine,
    private readonly actions: Actions,
    private readonly investigator: Investigator,
    private readonly notifier: Notifier,
    private readonly metrics: Metrics,
    private readonly housekeeping: Housekeeping,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  /** Repeating jobs of the maintenance queue. */
  private readonly schedule: Record<string, { every: number; run: () => Promise<unknown> }> = {
    heartbeats: { every: 5 * SECOND, run: () => this.alerts.sweepHeartbeats() },
    outbox: { every: 5 * SECOND, run: () => this.notifier.sweep() },
    approvals: { every: 10 * SECOND, run: () => this.actions.expire() },
    analyses: { every: 10 * SECOND, run: () => this.analyses() },
    pulse: { every: MINUTE, run: () => this.housekeeping.pulse() },
    rollup: { every: 5 * MINUTE, run: () => this.metrics.rollup() },
    clean: { every: 60 * MINUTE, run: () => this.housekeeping.clean() },
  };

  async start(): Promise<void> {
    this.work('evaluate', 4, (job) => this.alerts.evaluate(job.data.serverId));
    this.work('notify', 2, (job) => this.notifier.deliver(job.data.notificationId));
    this.work('ai', 1, (job) => this.investigator.run(job.data.investigationId));
    this.work('maintenance', 3, async (job) => {
      await this.schedule[job.name]?.run();
    });
    const queue = this.jobs.queues.maintenance;
    const known = new Set(Object.keys(this.schedule));
    for (const { key } of await queue.getJobSchedulers())
      if (!known.has(key)) await queue.removeJobScheduler(key);
    for (const [name, { every }] of Object.entries(this.schedule)) {
      await queue.upsertJobScheduler(
        name,
        { every },
        { name, opts: { removeOnComplete: true, removeOnFail: 20 } },
      );
    }
    await this.housekeeping.pulse();
    this.logger.log('worker started');
  }

  private async analyses(): Promise<void> {
    await this.investigator.recover();
    await this.investigator.startAutomatic();
    await this.investigator.startScheduled();
  }

  private work(name: QueueName, concurrency: number, run: (job: Job) => Promise<unknown>): void {
    const connection = queueConnection(this.config);
    connection.on('error', (error: Error) => this.logger.warn(error.message));
    this.connections.push(connection);
    const worker = new Worker(name, async (job) => void (await run(job)), {
      connection: connection as unknown as RedisClient,
      prefix: this.config.REDIS_PREFIX,
      concurrency,
    });
    worker.on('failed', (job, error) =>
      this.logger.error(`${name}/${job?.name}: ${error.stack ?? error.message}`),
    );
    worker.on('error', (error) => this.logger.warn(`${name}: ${error.message}`));
    this.workers.push(worker);
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.all(this.workers.map((worker) => worker.close()));
    for (const connection of this.connections) connection.disconnect();
  }
}
