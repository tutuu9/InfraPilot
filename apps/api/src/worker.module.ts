import { type DynamicModule, Module } from '@nestjs/common';
import { Notifier } from './alerts/notifier.js';
import { Telegram } from './alerts/telegram.js';
import type { Config } from './common/config.js';
import { CoreModule } from './core.module.js';
import { Housekeeping } from './system/housekeeping.js';
import { Processors } from './system/processors.js';

@Module({})
export class WorkerModule {
  static with(config: Config): DynamicModule {
    return {
      module: WorkerModule,
      imports: [CoreModule.with(config)],
      providers: [Telegram, Notifier, Housekeeping, Processors],
    };
  }
}
