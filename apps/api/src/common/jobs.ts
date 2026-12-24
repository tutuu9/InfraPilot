import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { Queue, type RedisClient } from 'bullmq';
import { Redis } from 'ioredis';
import { CONFIG, type Config } from './config.js';

export const QUEUES = ['evaluate', 'maintenance', 'notify', 'ai'] as const;
export type QueueName = (typeof QUEUES)[number];

export function queueConnection(config: Config): Redis {
  return new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
}

/** The producing side of every queue. Jobs only carry ids; the database holds the state. */
@Injectable()
export class Jobs implements OnModuleDestroy {
  private readonly logger = new Logger('jobs');
  private readonly connection: Redis;
  readonly queues: Record<QueueName, Queue>;

  constructor(@Inject(CONFIG) config: Config) {
    this.connection = queueConnection(config);
    this.connection.on('error', (error: Error) => this.logger.warn(error.message));
    const open = (name: QueueName) =>
      new Queue(name, {
        connection: this.connection as unknown as RedisClient,
        prefix: config.REDIS_PREFIX,
        defaultJobOptions: { removeOnComplete: true, removeOnFail: { age: 7 * 86_400, count: 500 } },
      });
    this.queues = {
      evaluate: open('evaluate'),
      maintenance: open('maintenance'),
      notify: open('notify'),
      ai: open('ai'),
    };
  }

  /** At most one waiting evaluation per server. */
  async evaluate(serverId: string): Promise<void> {
    await this.queues.evaluate.add(
      'evaluate',
      { serverId },
      { jobId: `evaluate-${serverId}`, removeOnFail: true },
    );
  }

  /** The outbox sweep picks the row up again if this job is ever lost. */
  async notify(notificationId: string, delayMs: number): Promise<void> {
    await this.queues.notify.add(
      'deliver',
      { notificationId },
      { jobId: `notify-${notificationId}`, delay: delayMs, removeOnFail: true },
    );
  }

  async investigate(investigationId: string): Promise<void> {
    await this.queues.ai.add('investigate', { investigationId }, { jobId: `ai-${investigationId}` });
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.all(Object.values(this.queues).map((queue) => queue.close()));
    this.connection.disconnect();
  }
}
