import { Inject, Injectable, Logger } from '@nestjs/common';
import { Audit, SYSTEM } from '../common/audit.js';
import { CONFIG, type Config } from '../common/config.js';
import { Db } from '../common/db.js';
import { Passwords } from './passwords.js';

/** Creates the first account from the environment. Does nothing once any owner exists. */
@Injectable()
export class OwnerBootstrap {
  private readonly logger = new Logger('bootstrap');

  constructor(
    private readonly db: Db,
    private readonly audit: Audit,
    private readonly passwords: Passwords,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  async run(): Promise<void> {
    if (await this.db.maybe("select 1 from users where role = 'owner' limit 1")) return;
    const { OWNER_EMAIL: email, OWNER_PASSWORD: password } = this.config;
    if (!email || !password) {
      this.logger.warn(
        'no owner account yet: set OWNER_EMAIL and OWNER_PASSWORD_FILE, or run "cli create-owner"',
      );
      return;
    }
    await this.createOwner(email, password);
    this.logger.log('owner account created');
  }

  async createOwner(rawEmail: string, password: string): Promise<void> {
    const email = rawEmail.toLowerCase();
    await this.db.query(
      `insert into users (email, name, password_hash, role, all_servers) values ($1, 'Owner', $2, 'owner', true)
       on conflict (email) do update set password_hash = excluded.password_hash, role = 'owner', disabled_at = null`,
      [email, await this.passwords.hash(password)],
    );
    await this.audit.write(SYSTEM, 'user.owner_bootstrapped', email);
  }
}
