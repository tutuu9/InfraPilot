import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { NestFactory } from '@nestjs/core';
import { OwnerBootstrap } from './auth/bootstrap.js';
import { loadConfig } from './common/config.js';
import { Db } from './common/db.js';
import { migrate } from './common/migrate.js';
import { CoreModule } from './core.module.js';

const USAGE = `usage:
  node dist/cli.js generate-key                 print a new command-signing key
  node dist/cli.js migrate                      apply pending migrations
  node dist/cli.js create-owner <email>         create or recover an owner; the password is read from stdin`;

const [command, argument] = process.argv.slice(2);

if (command === 'generate-key') {
  console.log(randomBytes(32).toString('hex'));
} else if (command === 'migrate' || (command === 'create-owner' && argument)) {
  const app = await NestFactory.createApplicationContext(CoreModule.with(loadConfig()), {
    logger: ['error'],
  });
  try {
    const applied = await migrate(app.get(Db).pool);
    if (command === 'migrate') {
      console.log(applied.length > 0 ? `applied ${applied.join(', ')}` : 'the schema is up to date');
    } else {
      const password = readFileSync(0, 'utf8').trim();
      if (password.length < 12) throw new Error('the password needs at least 12 characters');
      await app.get(OwnerBootstrap).createOwner(argument!, password);
      console.log(`owner ${argument} is ready`);
    }
  } finally {
    await app.close();
  }
} else {
  console.error(USAGE);
  process.exitCode = 2;
}
