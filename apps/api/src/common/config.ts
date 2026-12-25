import { readFileSync } from 'node:fs';
import { AI_PROVIDERS } from '@infrapilot/contracts';
import { z } from 'zod';

export const VERSION = '0.1.0';

const flag = (fallback: 'true' | 'false') =>
  z
    .enum(['true', 'false'])
    .default(fallback)
    .transform((value) => value === 'true');
const days = (fallback: number) => z.coerce.number().int().min(1).max(3650).default(fallback);
const list = z
  .string()
  .default('')
  .transform((value) =>
    value
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
  );

const Env = z
  .object({
    DATABASE_URL: z.url(),
    /** Kept apart from the URL so it can come from a secret file. */
    DATABASE_PASSWORD: z.string().optional(),
    DATABASE_POOL_SIZE: z.coerce.number().int().min(2).max(100).default(10),
    REDIS_URL: z.url(),
    REDIS_PREFIX: z.string().default('infrapilot'),
    HTTP_HOST: z.string().default('0.0.0.0'),
    HTTP_PORT: z.coerce.number().int().min(0).max(65_535).default(8080),
    /** Address people open in the browser. Decides allowed origins, cookie flags and links in messages. */
    PUBLIC_URL: z.url(),
    TRUST_PROXY: flag('false'),
    /** 32 random bytes, hex encoded. Agents pin the matching public key. */
    COMMAND_KEY: z.string().regex(/^[0-9a-f]{64}$/i, 'expected 64 hex characters'),
    OWNER_EMAIL: z.email().optional(),
    OWNER_PASSWORD: z.string().min(12).optional(),

    RETENTION_RAW_DAYS: days(7),
    RETENTION_5M_DAYS: days(30),
    RETENTION_1H_DAYS: days(400),
    RETENTION_LOG_DAYS: days(14),

    TELEGRAM_BOT_TOKEN: z.string().optional(),
    TELEGRAM_CHAT_ID: z.string().optional(),
    TELEGRAM_API_URL: z.url().default('https://api.telegram.org'),
    NOTIFY_GROUP_WAIT_SECONDS: z.coerce.number().int().min(0).max(600).default(15),
    NOTIFY_REMINDER_MINUTES: z.coerce.number().int().min(5).max(10_080).default(240),
    DEADMAN_URL: z.url().optional(),

    /** Comma separated; the first one is the default. Empty turns the assistant off. */
    AI_PROVIDERS: list.pipe(z.array(z.enum(AI_PROVIDERS))),
    AI_CLAUDE_MODEL: z.string().default('claude-opus-5-6'),
    AI_CODEX_MODEL: z.string().optional(),
    AI_RUNNER_URL: z.url().optional(),
    AI_RUNNER_TOKEN: z.string().min(16).optional(),
    AI_LOCAL_URL: z.url().optional(),
    AI_LOCAL_MODEL: z.string().default('local'),
    AI_LOCAL_API_KEY: z.string().optional(),
    AI_LOCAL_CONTEXT_CHARS: z.coerce.number().int().min(4_000).max(400_000).default(16_000),
    AI_MAX_STEPS: z.coerce.number().int().min(1).max(10).default(5),
    AI_TIMEOUT_SECONDS: z.coerce.number().int().min(10).max(600).default(180),
    AI_DAILY_LIMIT: z.coerce.number().int().min(0).max(1000).default(20),
    /** Start an investigation by itself when a critical incident opens. */
    AI_AUTO_INVESTIGATE: flag('true'),
    /** UTC hour of the scheduled reports; unset turns them off. */
    AI_REPORT_HOUR: z.coerce.number().int().min(0).max(23).optional(),
  })
  .superRefine((env, context) => {
    const needs = (condition: boolean, path: string, message: string) => {
      if (condition) context.addIssue({ code: 'custom', path: [path], message });
    };
    const cli = env.AI_PROVIDERS.some((p) => p === 'claude-cli' || p === 'codex-cli');
    needs(cli && !env.AI_RUNNER_URL, 'AI_RUNNER_URL', 'required for the CLI providers');
    needs(cli && !env.AI_RUNNER_TOKEN, 'AI_RUNNER_TOKEN', 'required for the CLI providers');
    needs(env.AI_PROVIDERS.includes('local') && !env.AI_LOCAL_URL, 'AI_LOCAL_URL', 'required for "local"');
    needs(
      !!env.TELEGRAM_BOT_TOKEN !== !!env.TELEGRAM_CHAT_ID,
      'TELEGRAM_CHAT_ID',
      'set the token and the chat',
    );
  });

export type Config = z.infer<typeof Env>;
export const CONFIG = Symbol('config');

/** `NAME_FILE` names a file holding the value, the usual way to hand over Docker secrets. */
export function loadConfig(source: NodeJS.ProcessEnv = process.env): Config {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (!value) continue;
    if (key.endsWith('_FILE')) {
      const target = key.slice(0, -'_FILE'.length);
      if (target in Env.shape && !source[target]) {
        const content = readFileSync(value, 'utf8').trim();
        if (content) env[target] = content;
      }
    } else {
      env[key] = value;
    }
  }
  const parsed = Env.safeParse(env);
  if (parsed.success) return parsed.data;
  // Values are left out on purpose: they may be secrets.
  const problems = parsed.error.issues.map((issue) => `  ${issue.path.join('.')}: ${issue.message}`);
  throw new Error(`invalid configuration\n${problems.join('\n')}`);
}
