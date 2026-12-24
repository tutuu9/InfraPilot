import { createHash, timingSafeEqual } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunnerRequest, type RunnerResponse } from '@infrapilot/contracts';
import { runClaude } from './claude.js';
import { enabledFeatures, runCodex } from './codex.js';
import { RunError } from './process.js';

export interface RunnerOptions {
  token: string;
  /** Program and leading arguments. */
  claude: string[];
  codex: string[];
  maxParallel: number;
  log?: (line: string) => void;
}

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const STATUS: Record<RunError['code'], number> = {
  tool_used: 502,
  timeout: 504,
  cancelled: 499,
  not_signed_in: 503,
  limit: 429,
  cli_failed: 502,
};

const digest = (value: string) => createHash('sha256').update(value).digest();

async function readBody(request: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function reply(response: ServerResponse, status: number, body: unknown): void {
  if (response.destroyed) return;
  response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

/** One endpoint: run a CLI on a prompt and return JSON. It knows nothing about servers or databases. */
export function createRunner(options: RunnerOptions): Server {
  const expected = digest(options.token);
  const log = options.log ?? (() => {});
  let running = 0;
  let features: Promise<string[]> | null = null;

  const run = async (request: RunnerRequest, signal: AbortSignal): Promise<RunnerResponse> => {
    const started = Date.now();
    const directory = await mkdtemp(join(tmpdir(), 'infrapilot-run-'));
    try {
      // The working directory stays empty; the schema lives next to it.
      const cwd = join(directory, 'empty');
      await mkdir(cwd);
      if (request.provider === 'claude-cli') {
        const result = await runClaude(options.claude, request, { cwd, signal });
        return { ...result, durationMs: Date.now() - started };
      }
      features ??= enabledFeatures(options.codex);
      const known = await features.catch((error) => {
        features = null;
        throw error;
      });
      const schemaFile = join(directory, 'schema.json');
      await writeFile(schemaFile, JSON.stringify(request.schema));
      const result = await runCodex(options.codex, known, request, { cwd, signal, schemaFile });
      return { ...result, durationMs: Date.now() - started };
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
    }
  };

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (request.method === 'GET' && request.url === '/health') return reply(response, 200, { ok: true });
    if (request.method !== 'POST' || request.url !== '/v1/run') {
      return reply(response, 404, { code: 'not_found', message: 'no such endpoint' });
    }
    const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1] ?? '';
    if (!timingSafeEqual(digest(token), expected)) {
      return reply(response, 401, { code: 'unauthorized', message: 'wrong runner token' });
    }
    const body = await readBody(request);
    if (body === null) return reply(response, 413, { code: 'too_large', message: 'request is too large' });
    let input: RunnerRequest;
    try {
      input = RunnerRequest.parse(JSON.parse(body));
    } catch {
      return reply(response, 400, { code: 'bad_request', message: 'invalid request' });
    }
    if (running >= options.maxParallel) {
      return reply(response, 429, { code: 'busy', message: 'the runner is busy' });
    }
    running += 1;
    const cancel = new AbortController();
    response.on('close', () => cancel.abort());
    try {
      const result = await run(input, cancel.signal);
      log(`${input.provider} finished in ${result.durationMs} ms`);
      reply(response, 200, result);
    } catch (error) {
      const known = error instanceof RunError;
      // Prompts and answers are never logged.
      log(
        `${input.provider} failed: ${known ? `${error.code}: ${error.message}` : ((error as Error).stack ?? error)}`,
      );
      if (known) reply(response, STATUS[error.code], { code: error.code, message: error.message });
      else reply(response, 500, { code: 'internal', message: 'internal error' });
    } finally {
      running -= 1;
    }
  };

  const server = createServer((request, response) => {
    handle(request, response).catch(() => response.destroy());
  });
  server.requestTimeout = 30_000;
  return server;
}
