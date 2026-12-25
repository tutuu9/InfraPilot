import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { Redis } from 'ioredis';
import { CONFIG, type Config } from './config.js';

/** Counters, nonces and wake-up signals. Nothing here is needed to rebuild state. */
@Injectable()
export class RedisService implements OnModuleDestroy {
  readonly client: Redis;
  private readonly subscriber: Redis;
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly prefix: string;

  constructor(@Inject(CONFIG) config: Config) {
    const logger = new Logger('redis');
    this.prefix = config.REDIS_PREFIX;
    this.client = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 2 });
    this.subscriber = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
    for (const connection of [this.client, this.subscriber]) {
      connection.on('error', (error: Error) => logger.warn(error.message));
    }
    this.subscriber.on('message', (channel: string) => {
      for (const wake of this.listeners.get(channel) ?? []) wake();
    });
  }

  key(...parts: string[]): string {
    return [this.prefix, ...parts].join(':');
  }

  /** False when the value was already seen within the window. */
  async claimOnce(key: string, seconds: number): Promise<boolean> {
    return (await this.client.set(this.key('once', key), '1', 'EX', seconds, 'NX')) === 'OK';
  }

  /** Counts a hit in a fixed window. Returns seconds to wait, or null while under the limit. */
  async hit(key: string, limit: number, seconds: number): Promise<number | null> {
    const full = this.key('rate', key);
    const results = await this.client.multi().incr(full).expire(full, seconds, 'NX').ttl(full).exec();
    const [count, , ttl] = (results ?? []).map(([, value]) => Number(value));
    return (count ?? 0) > limit ? Math.max(ttl ?? seconds, 1) : null;
  }

  async forget(key: string): Promise<void> {
    await this.client.del(this.key('rate', key));
  }

  async signal(topic: string): Promise<void> {
    await this.client.publish(this.key('signal', topic), '1');
  }

  /**
   * Resolves on the next signal for `topic`, on timeout, or when aborted. Listening starts before this
   * returns, so check the database after calling it and before awaiting `woken`.
   */
  async listen(
    topic: string,
  ): Promise<{ woken(ms: number, abort?: AbortSignal): Promise<void>; close(): void }> {
    const channel = this.key('signal', topic);
    let pending = false;
    let notify = () => {
      pending = true;
    };
    const wake = () => notify();
    const existing = this.listeners.get(channel);
    if (existing) {
      existing.add(wake);
    } else {
      this.listeners.set(channel, new Set([wake]));
    }
    await this.subscriber.subscribe(channel);
    return {
      woken: (ms, abort) => {
        if (pending || abort?.aborted) {
          pending = false;
          return Promise.resolve();
        }
        return new Promise((resolve) => {
          const finish = () => {
            clearTimeout(timer);
            abort?.removeEventListener('abort', finish);
            notify = () => {
              pending = true;
            };
            resolve();
          };
          const timer = setTimeout(finish, ms);
          abort?.addEventListener('abort', finish);
          notify = finish;
        });
      },
      close: () => {
        const set = this.listeners.get(channel);
        set?.delete(wake);
        if (set?.size === 0) {
          this.listeners.delete(channel);
          this.subscriber.unsubscribe(channel).catch(() => {});
        }
      },
    };
  }

  onModuleDestroy(): void {
    this.client.disconnect();
    this.subscriber.disconnect();
  }
}
