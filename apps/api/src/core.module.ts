import { type DynamicModule, Module } from '@nestjs/common';
import { Actions } from './actions/actions.js';
import { CommandKey } from './agent/command-key.js';
import { Commands } from './agent/commands.js';
import { EvidenceBuilder } from './ai/evidence.js';
import { Investigator } from './ai/investigator.js';
import { Providers } from './ai/providers.js';
import { Tools } from './ai/tools.js';
import { AlertEngine } from './alerts/engine.js';
import { Incidents } from './alerts/incidents.js';
import { ServerAccess } from './auth/access.js';
import { OwnerBootstrap } from './auth/bootstrap.js';
import { Passwords } from './auth/passwords.js';
import { Audit } from './common/audit.js';
import { CONFIG, type Config } from './common/config.js';
import { Db } from './common/db.js';
import { Jobs } from './common/jobs.js';
import { RedisService } from './common/redis.js';
import { Metrics } from './metrics/metrics.js';
import { Servers } from './servers/servers.js';

const SHARED = [
  Db,
  RedisService,
  Jobs,
  Audit,
  Passwords,
  OwnerBootstrap,
  ServerAccess,
  CommandKey,
  Commands,
  Metrics,
  Incidents,
  AlertEngine,
  Actions,
  Servers,
  EvidenceBuilder,
  Providers,
  Tools,
  Investigator,
];

/** Services used by both the API and the worker process. */
@Module({})
export class CoreModule {
  static with(config: Config): DynamicModule {
    return {
      module: CoreModule,
      global: true,
      providers: [{ provide: CONFIG, useValue: config }, ...SHARED],
      exports: [CONFIG, ...SHARED],
    };
  }
}
