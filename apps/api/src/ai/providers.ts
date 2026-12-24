import {
  type AiProviderName,
  type AiUsage,
  aiTurnJsonSchema,
  type EvidenceItem,
  type InvestigationKind,
  type InvestigationStep,
  type RunnerRequest,
  type RunnerResponse,
} from '@infrapilot/contracts';
import { Inject, Injectable } from '@nestjs/common';
import { CONFIG, type Config } from '../common/config.js';
import { truncate } from '../common/text.js';
import type { Facts } from './evidence.js';
import { scriptedTurn } from './scripted.js';

export interface TurnRequest {
  system: string;
  prompt: string;
  /** Used only by the provider without a model. */
  context: { kind: InvestigationKind; evidence: EvidenceItem[]; steps: InvestigationStep[]; facts: Facts };
}

export interface TurnResponse {
  output: unknown;
  model: string | null;
  usage: AiUsage;
}

export interface Provider {
  name: AiProviderName;
  label: string;
  /** Sends redacted data to a third party. */
  cloud: boolean;
  maxChars: number;
  turn(request: TurnRequest): Promise<TurnResponse>;
}

/** Failures of the provider itself; the message is shown to people. */
export class ProviderError extends Error {}

const CLOUD_MAX_CHARS = 120_000;
const schema = aiTurnJsonSchema();

async function postJson(
  url: string,
  token: string | undefined,
  body: unknown,
  timeoutMs: number,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if ((error as Error).name === 'TimeoutError') throw new ProviderError('the model did not answer in time');
    throw new ProviderError('the model service is unreachable');
  }
  const text = await response.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Handled below: a proxy error page is not JSON.
  }
  if (!response.ok || json === null) {
    const detail = json as { message?: string; error?: { message?: string } } | null;
    const reason = detail?.message ?? detail?.error?.message ?? 'unexpected answer';
    throw new ProviderError(
      `the model service answered ${response.status}: ${truncate(String(reason), 300)}`,
    );
  }
  return json;
}

@Injectable()
export class Providers {
  readonly all: Provider[];

  constructor(@Inject(CONFIG) config: Config) {
    const available: Record<AiProviderName, () => Provider> = {
      'claude-cli': () => cli(config, 'claude-cli', 'Claude CLI', config.AI_CLAUDE_MODEL),
      'codex-cli': () => cli(config, 'codex-cli', 'Codex CLI', config.AI_CODEX_MODEL ?? null),
      local: () => local(config),
      scripted: () => ({
        name: 'scripted',
        label: 'Built-in rules (no LLM)',
        cloud: false,
        maxChars: CLOUD_MAX_CHARS,
        turn: async ({ context }) => ({
          output: scriptedTurn(context),
          model: null,
          usage: { inputTokens: 0, outputTokens: 0, costUsd: null },
        }),
      }),
    };
    this.all = config.AI_PROVIDERS.map((name) => available[name]());
  }

  get(name: string): Provider | null {
    return this.all.find((provider) => provider.name === name) ?? null;
  }

  /** The requested provider, or the first one the server's policy allows. */
  choose(requested: string | null, localOnly: boolean): Provider | 'unknown' | 'not_allowed' {
    if (requested) {
      const provider = this.get(requested);
      if (!provider) return 'unknown';
      return localOnly && provider.cloud ? 'not_allowed' : provider;
    }
    return this.all.find((provider) => !(localOnly && provider.cloud)) ?? 'not_allowed';
  }
}

function cli(config: Config, name: RunnerRequest['provider'], label: string, model: string | null): Provider {
  const timeoutMs = config.AI_TIMEOUT_SECONDS * 1000;
  return {
    name,
    label,
    cloud: true,
    maxChars: CLOUD_MAX_CHARS,
    turn: async ({ system, prompt }) => {
      const body: RunnerRequest = { provider: name, model, system, prompt, schema, timeoutMs };
      const url = new URL('/v1/run', config.AI_RUNNER_URL).toString();
      // The runner enforces the limit itself; the margin only covers a hung runner.
      const reply = (await postJson(url, config.AI_RUNNER_TOKEN, body, timeoutMs + 15_000)) as RunnerResponse;
      return { output: reply.output, model: reply.model, usage: reply.usage };
    },
  };
}

function local(config: Config): Provider {
  const base = config.AI_LOCAL_URL!.replace(/\/+$/, '').replace(/\/v1$/, '');
  return {
    name: 'local',
    label: 'Local model',
    cloud: false,
    maxChars: config.AI_LOCAL_CONTEXT_CHARS,
    turn: async ({ system, prompt }) => {
      const reply = (await postJson(
        `${base}/v1/chat/completions`,
        config.AI_LOCAL_API_KEY,
        {
          model: config.AI_LOCAL_MODEL,
          temperature: 0.2,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: prompt },
          ],
          response_format: { type: 'json_schema', json_schema: { name: 'turn', strict: true, schema } },
        },
        config.AI_TIMEOUT_SECONDS * 1000,
      )) as {
        model?: string;
        choices?: { message?: { content?: string } }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      return {
        output: parseContent(reply.choices?.[0]?.message?.content ?? ''),
        model: reply.model ?? config.AI_LOCAL_MODEL,
        usage: {
          inputTokens: reply.usage?.prompt_tokens ?? 0,
          outputTokens: reply.usage?.completion_tokens ?? 0,
          costUsd: null,
        },
      };
    },
  };
}

/** Servers without schema support may wrap the object in a code fence or in reasoning text. */
export function parseContent(content: string): unknown {
  const text = content.replace(/<think>[\s\S]*?<\/think>/g, '');
  const from = text.indexOf('{');
  const to = text.lastIndexOf('}');
  if (from === -1 || to < from) return null;
  try {
    return JSON.parse(text.slice(from, to + 1));
  } catch {
    return null;
  }
}
