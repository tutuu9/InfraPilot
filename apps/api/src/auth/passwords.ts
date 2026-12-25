import type { CurrentUser } from '@infrapilot/contracts';
import { Injectable } from '@nestjs/common';
import { Algorithm, hash, verify } from '@node-rs/argon2';
import { Db } from '../common/db.js';
import { ApiException, tooMany } from '../common/errors.js';
import { RedisService } from '../common/redis.js';

// OWASP baseline for Argon2id.
const OPTIONS = { algorithm: Algorithm.Argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 };
/** Compared against when the account does not exist, so both cases take equally long. */
const DUMMY = hash('no such account', OPTIONS);

const WINDOW = 15 * 60;

@Injectable()
export class Passwords {
  constructor(
    private readonly db: Db,
    private readonly redis: RedisService,
  ) {}

  hash(password: string): Promise<string> {
    return hash(password, OPTIONS);
  }

  /** Returns the user id. The error never says whether the account exists. */
  async login(email: string, password: string, ip: string): Promise<string> {
    const pair = `login:${email}:${ip}`;
    for (const [key, limit] of [
      [pair, 5],
      [`login-ip:${ip}`, 30],
      [`login-account:${email}`, 50],
    ] as const) {
      const wait = await this.redis.hit(key, limit, WINDOW);
      if (wait) throw tooMany(wait);
    }
    const user = await this.db.maybe<{ id: string; password_hash: string }>(
      'select id, password_hash from users where email = $1 and disabled_at is null',
      [email],
    );
    const matches = await verify(user?.password_hash ?? (await DUMMY), password);
    if (!user || !matches) throw new ApiException(401, 'bad_credentials', 'Wrong e-mail or password');
    await this.redis.forget(pair);
    await this.db.query('update users set last_login_at = now() where id = $1', [user.id]);
    return user.id;
  }

  /** Asks for the password again before a sensitive step. */
  async confirm(user: CurrentUser, password: string): Promise<void> {
    const wait = await this.redis.hit(`confirm:${user.id}`, 5, WINDOW);
    if (wait) throw tooMany(wait);
    const row = await this.db.one<{ password_hash: string }>(
      'select password_hash from users where id = $1',
      [user.id],
    );
    if (!(await verify(row.password_hash, password))) {
      throw new ApiException(403, 'bad_password', 'The password is wrong');
    }
    await this.redis.forget(`confirm:${user.id}`);
  }
}
