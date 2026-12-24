import 'reflect-metadata';
import cookie from '@fastify/cookie';
import { SIGNED_CONTENT_TYPE } from '@infrapilot/contracts';
import type { INestApplication, LoggerService } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { AlertEngine } from './alerts/engine.js';
import { ApiModule } from './api.module.js';
import { OwnerBootstrap } from './auth/bootstrap.js';
import type { Config } from './common/config.js';
import { Db } from './common/db.js';
import { migrate } from './common/migrate.js';
import { Metrics } from './metrics/metrics.js';

const JSON_LIMIT = 256 * 1024;
const SIGNED_LIMIT = 3 * 1024 * 1024;

export async function createApp(
  config: Config,
  options: { logger?: LoggerService | false; onRoute?: (method: string, path: string) => void } = {},
): Promise<NestFastifyApplication> {
  const adapter = new FastifyAdapter({ trustProxy: config.TRUST_PROXY, bodyLimit: JSON_LIMIT });
  const fastify = adapter.getInstance();
  fastify.addHook('onRoute', (route) => {
    for (const method of [route.method].flat()) options.onRoute?.(method, route.path);
  });
  // Kept as raw bytes: the signature covers exactly what was sent.
  fastify.addContentTypeParser(
    SIGNED_CONTENT_TYPE,
    { parseAs: 'buffer', bodyLimit: SIGNED_LIMIT },
    (_request, body, done) => done(null, body),
  );
  fastify.addHook('onSend', async (_request, reply) => {
    reply.header('cache-control', 'no-store');
    reply.header('x-content-type-options', 'nosniff');
    reply.header('content-security-policy', "default-src 'none'; frame-ancestors 'none'");
  });
  const app = await NestFactory.create<NestFastifyApplication>(ApiModule.with(config), adapter, {
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    abortOnError: false,
  });
  await app.register(cookie);
  app.enableShutdownHooks();
  return app;
}

export async function prepareDatabase(app: INestApplication): Promise<void> {
  await migrate(app.get(Db).pool);
  await app.get(Metrics).maintainPartitions();
  await app.get(OwnerBootstrap).run();
  await app.get(AlertEngine).seedRules();
}
