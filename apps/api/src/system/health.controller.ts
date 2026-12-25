import { Controller, Get } from '@nestjs/common';
import { Access } from '../auth/access.js';
import { VERSION } from '../common/config.js';
import { Db } from '../common/db.js';
import { RedisService } from '../common/redis.js';

@Controller('api/health')
export class HealthController {
  constructor(
    private readonly db: Db,
    private readonly redis: RedisService,
  ) {}

  /** Fails with 500 when a dependency is down, which is what a container health check needs. */
  @Access('public')
  @Get()
  async health(): Promise<{ status: 'ok'; version: string }> {
    await Promise.all([this.db.query('select 1'), this.redis.client.ping()]);
    return { status: 'ok', version: VERSION };
  }
}
