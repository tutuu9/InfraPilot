import { type DynamicModule, Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { AgentController } from './agent/agent.controller.js';
import { AgentAuth } from './agent/agent-auth.js';
import { Enrollment } from './agent/enrollment.js';
import { Ingest } from './agent/ingest.js';
import { IncidentsController } from './alerts/incidents.controller.js';
import { RulesController } from './alerts/rules.controller.js';
import { AccessGuard } from './auth/access.js';
import { AuthController } from './auth/auth.controller.js';
import { Sessions } from './auth/sessions.js';
import { UsersController } from './auth/users.controller.js';
import type { Config } from './common/config.js';
import { ErrorFilter } from './common/errors.js';
import { CoreModule } from './core.module.js';
import { ServersController } from './servers/servers.controller.js';
import { Servers } from './servers/servers.js';
import { HealthController } from './system/health.controller.js';

@Module({})
export class ApiModule {
  static with(config: Config): DynamicModule {
    return {
      module: ApiModule,
      imports: [CoreModule.with(config)],
      controllers: [
        HealthController,
        AuthController,
        UsersController,
        AgentController,
        ServersController,
        IncidentsController,
        RulesController,
      ],
      providers: [
        AgentAuth,
        Sessions,
        Enrollment,
        Ingest,
        Servers,
        { provide: APP_GUARD, useClass: AccessGuard },
        { provide: APP_FILTER, useClass: ErrorFilter },
      ],
    };
  }
}
