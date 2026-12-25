import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { type Role, SIGNED_CONTENT_TYPE } from '@infrapilot/contracts';
import {
  privateKeyFromSeed,
  publicKeyBase64,
  requestCanonical,
  signMessage,
} from '@infrapilot/contracts/node';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createApp, prepareDatabase } from '../../src/app.js';
import { type Config, loadConfig } from '../../src/common/config.js';
import { Db } from '../../src/common/db.js';
import { createDatabase, REDIS_URL } from './database.js';

export const ORIGIN = 'http://infrapilot.test';
export const PASSWORD = 'correct horse battery';
export const OWNER = 'owner@infrapilot.test';

export async function testConfig(
  overrides: Record<string, string> = {},
): Promise<{ config: Config; drop(): Promise<void> }> {
  const database = await createDatabase();
  const config = loadConfig({
    DATABASE_URL: database.url,
    DATABASE_POOL_SIZE: '6',
    REDIS_URL,
    REDIS_PREFIX: database.name,
    PUBLIC_URL: ORIGIN,
    COMMAND_KEY: '07'.repeat(32),
    OWNER_EMAIL: OWNER,
    OWNER_PASSWORD: PASSWORD,
    TRUST_PROXY: 'true',
    ...overrides,
  });
  return { config, drop: database.drop };
}

/** Rate limits are per address; tests act as many different people. */
const randomIp = () => `10.1.${randomInt(256)}.${randomInt(256)}`;

export interface Reply<T = any> {
  status: number;
  body: T;
  headers: Headers;
}

export class Harness {
  private readonly cookies = new Map<string, string>();
  readonly routes: { method: string; path: string }[] = [];

  private constructor(
    readonly app: NestFastifyApplication,
    readonly config: Config,
    readonly url: string,
    private readonly drop: () => Promise<void>,
  ) {}

  static async start(overrides: Record<string, string> = {}): Promise<Harness> {
    const { config, drop } = await testConfig(overrides);
    const routes: { method: string; path: string }[] = [];
    const app = await createApp(config, {
      logger: false,
      onRoute: (method, path) => routes.push({ method, path }),
    });
    await prepareDatabase(app);
    await app.listen(0, '127.0.0.1');
    const harness = new Harness(app, config, (await app.getUrl()).replace('[::1]', '127.0.0.1'), drop);
    harness.routes.push(...routes);
    await harness.login(OWNER);
    return harness;
  }

  get db(): Db {
    return this.app.get(Db);
  }

  async stop(): Promise<void> {
    await this.app.close();
    await this.drop();
  }

  async raw(
    method: string,
    path: string,
    headers: Record<string, string>,
    body?: Buffer | string,
  ): Promise<Reply> {
    const response = await fetch(this.url + path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: body as Uint8Array<ArrayBuffer> }),
    });
    const text = await response.text();
    const json = response.headers.get('content-type')?.includes('json');
    return { status: response.status, body: json ? JSON.parse(text) : text, headers: response.headers };
  }

  /** Calls the API as a signed-in user, or anonymously with `null`. */
  async call<T = any>(
    as: string | null,
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<Reply<T>> {
    const cookie = as ? this.cookies.get(as) : undefined;
    if (as && !cookie) throw new Error(`${as} is not signed in`);
    return this.raw(
      method,
      path,
      {
        origin: ORIGIN,
        ...(cookie ? { cookie } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      body === undefined ? undefined : JSON.stringify(body),
    );
  }

  owner<T = any>(method: string, path: string, body?: unknown): Promise<Reply<T>> {
    return this.call<T>(OWNER, method, path, body);
  }

  async login(email: string, password = PASSWORD): Promise<Reply> {
    const reply = await this.call(
      null,
      'POST',
      '/api/auth/login',
      { email, password },
      { 'x-forwarded-for': randomIp() },
    );
    const cookie = reply.headers.get('set-cookie')?.split(';')[0];
    if (cookie) this.cookies.set(email, cookie);
    return reply;
  }

  async addUser(
    role: Role,
    serverIds: string[] = [],
    allServers = false,
  ): Promise<{ id: string; email: string }> {
    const email = `${role}-${randomBytes(4).toString('hex')}@infrapilot.test`;
    const reply = await this.owner('POST', '/api/users', {
      email,
      name: role,
      role,
      password: PASSWORD,
      serverIds,
      allServers,
    });
    if (reply.status !== 201) throw new Error(JSON.stringify(reply.body));
    await this.login(email);
    return { id: reply.body.id, email };
  }

  async addServer(name = `server-${randomBytes(4).toString('hex')}`): Promise<string> {
    const reply = await this.owner('POST', '/api/servers', { name });
    if (reply.status !== 201) throw new Error(JSON.stringify(reply.body));
    return reply.body.id;
  }

  async addAgent(serverId?: string): Promise<FakeAgent> {
    const id = serverId ?? (await this.addServer());
    const token = (await this.owner('POST', `/api/servers/${id}/enrollment`)).body.token;
    return FakeAgent.enroll(this, token);
  }
}

/** Speaks the agent protocol exactly like the Rust agent. */
export class FakeAgent {
  epoch = randomUUID();
  capabilities = { diagnostics: ['top_processes'], imagePrune: false };
  seq = 0;

  private constructor(
    private readonly harness: Harness,
    private readonly key: ReturnType<typeof privateKeyFromSeed>,
    readonly id: string,
    readonly serverId: string,
    readonly commandPublicKey: string,
  ) {}

  static async enroll(harness: Harness, token: string, ip = randomIp()): Promise<FakeAgent> {
    const key = privateKeyFromSeed(randomBytes(32));
    const reply = await harness.raw(
      'POST',
      '/agent/v1/enroll',
      { 'content-type': 'application/json', 'x-forwarded-for': ip },
      JSON.stringify({
        token,
        publicKey: publicKeyBase64(key),
        agentVersion: '0.1.0',
        hostname: 'test-host',
      }),
    );
    if (reply.status !== 200) throw new Error(`enroll: ${reply.status} ${JSON.stringify(reply.body)}`);
    return new FakeAgent(harness, key, reply.body.agentId, reply.body.serverId, reply.body.commandPublicKey);
  }

  signedHeaders(
    method: string,
    path: string,
    body: Buffer,
    options: { timestamp?: number; nonce?: string } = {},
  ) {
    const timestamp = options.timestamp ?? Date.now();
    const nonce = options.nonce ?? randomBytes(16).toString('hex');
    const message = requestCanonical({ method, path, agentId: this.id, timestamp, nonce, body });
    return {
      'x-infrapilot-agent': this.id,
      'x-infrapilot-timestamp': String(timestamp),
      'x-infrapilot-nonce': nonce,
      'x-infrapilot-signature': signMessage(message, this.key),
      ...(method === 'GET' ? {} : { 'content-type': SIGNED_CONTENT_TYPE }),
    };
  }

  async send(method: string, path: string, payload?: unknown): Promise<Reply> {
    const body = payload === undefined ? Buffer.alloc(0) : gzipSync(JSON.stringify(payload));
    const headers = this.signedHeaders(method, path, body);
    return this.harness.raw(method, path, headers, payload === undefined ? undefined : body);
  }

  batch(ticks: Record<string, unknown>[]) {
    return {
      v: 1,
      epoch: this.epoch,
      agentVersion: '0.1.0',
      intervalSeconds: 15,
      capabilities: this.capabilities,
      ticks: ticks.map((tick) => ({ seq: ++this.seq, ts: Date.now(), ...tick })),
    };
  }

  /** Answers commands until stopped and records them, like a running agent. */
  serve(answer: (command: any) => object): { commands: any[]; stop(): Promise<void> } {
    const commands: any[] = [];
    let running = true;
    const loop = (async () => {
      while (running) {
        const reply = await this.send('GET', '/agent/v1/commands?wait=1');
        for (const { payload } of reply.body.commands ?? []) {
          const command = JSON.parse(payload);
          commands.push(command);
          const result = { startedAt: 1, finishedAt: 2, ok: true, ...answer(command) };
          await this.send('POST', `/agent/v1/commands/${command.id}/result`, result);
        }
      }
    })();
    return {
      commands,
      stop: async () => {
        running = false;
        await loop;
      },
    };
  }

  ingest(...ticks: Record<string, unknown>[]): Promise<Reply> {
    return this.send('POST', '/agent/v1/ingest', this.batch(ticks));
  }
}

export const container = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  id: 'a1'.repeat(32),
  image: `${name}:1`,
  project: 'demo',
  service: name,
  state: 'running',
  restartCount: 0,
  longRunning: true,
  oomKilled: false,
  actions: [],
  ...extra,
});

export const check = (id: string, ok: boolean, extra: Record<string, unknown> = {}) => ({
  id,
  kind: 'http',
  target: `http://${id}/health`,
  ts: Date.now(),
  ok,
  latencyMs: 12,
  message: ok ? 'HTTP 200' : 'HTTP 503',
  statusCode: ok ? 200 : 503,
  ...extra,
});
