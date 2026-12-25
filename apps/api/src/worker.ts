import 'reflect-metadata';
import { setTimeout as sleep } from 'node:timers/promises';
import { ConsoleLogger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { loadConfig } from './common/config.js';
import { Db } from './common/db.js';
import { Processors } from './system/processors.js';
import { WorkerModule } from './worker.module.js';

const logger = new ConsoleLogger({ json: true, logLevels: ['log', 'warn', 'error'] });
const app = await NestFactory.createApplicationContext(WorkerModule.with(loadConfig()), { logger });
app.enableShutdownHooks();

// The API owns the schema; wait until it has finished migrating.
const db = app.get(Db);
while (!(await db.maybe("select 1 from audit_log where action = 'rules.seeded' limit 1").catch(() => null))) {
  logger.log('waiting for the API to prepare the database', 'worker');
  await sleep(2000);
}
await app.get(Processors).start();
