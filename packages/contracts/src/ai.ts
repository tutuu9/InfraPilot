import { z } from 'zod';
import { ACTION_KINDS } from './commands.js';

/**
 * What a model may answer. It has no tools of its own: each turn is one JSON object, and the worker decides
 * whether to run what it asks for.
 *
 * The schema stays flat with nullable fields because OpenAI strict mode requires every property.
 */

export const AI_TOOLS = [
  'get_metric',
  'list_services',
  'list_checks',
  'list_backups',
  'search_logs',
  'list_events',
  'past_incidents',
  'run_diagnostic',
] as const;
export type AiToolName = (typeof AI_TOOLS)[number];

export const AiToolCall = z.object({
  tool: z.enum(AI_TOOLS),
  metric: z.string().nullable(),
  subject: z.string().nullable(),
  minutes: z.number().nullable(),
  query: z.string().nullable(),
  level: z.string().nullable(),
  diagnostic: z.string().nullable(),
  limit: z.number().nullable(),
});
export type AiToolCall = z.infer<typeof AiToolCall>;

export const CONFIDENCE = ['low', 'medium', 'high'] as const;

export const AiReport = z.object({
  headline: z.string(),
  impact: z.string(),
  root_cause_summary: z.string(),
  confidence: z.enum(CONFIDENCE),
  hypotheses: z.array(
    z.object({
      statement: z.string(),
      confidence: z.enum(CONFIDENCE),
      evidence_ids: z.array(z.string()),
      counter_evidence: z.string().nullable(),
    }),
  ),
  diagnostic_steps: z.array(z.object({ step: z.string(), why: z.string() })),
  proposed_actions: z.array(
    z.object({ kind: z.enum(ACTION_KINDS), container: z.string().nullable(), reason: z.string() }),
  ),
  missing_data: z.array(z.string()),
  injection_suspected: z.boolean(),
  injection_note: z.string().nullable(),
});
export type AiReport = z.infer<typeof AiReport>;

export const AiTurn = z.object({
  thought_summary: z.string(),
  action: z.enum(['call_tools', 'final']),
  tool_calls: z.array(AiToolCall),
  report: AiReport.nullable(),
});
export type AiTurn = z.infer<typeof AiTurn>;

export function aiTurnJsonSchema(): Record<string, unknown> {
  const { $schema: _, ...schema } = z.toJSONSchema(AiTurn, { target: 'draft-07' }) as Record<string, unknown>;
  return schema;
}

export const AI_PROVIDERS = ['claude-cli', 'codex-cli', 'local', 'scripted'] as const;
export type AiProviderName = (typeof AI_PROVIDERS)[number];

export const AI_PROVIDER_LABELS: Record<AiProviderName, string> = {
  'claude-cli': 'Claude CLI',
  'codex-cli': 'Codex CLI',
  local: 'Local model',
  scripted: 'Built-in rules (no LLM)',
};

/** Providers that send redacted data to a third party. */
export const CLOUD_PROVIDERS: readonly AiProviderName[] = ['claude-cli', 'codex-cli'];

export interface AiUsage {
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
}

/** ai-runner HTTP contract. */
export const RunnerRequest = z.strictObject({
  provider: z.enum(['claude-cli', 'codex-cli']),
  model: z
    .string()
    .regex(/^[A-Za-z0-9._:-]{1,64}$/)
    .nullable(),
  system: z.string().min(1).max(40_000),
  prompt: z.string().min(1).max(400_000),
  schema: z.record(z.string(), z.unknown()),
  timeoutMs: z.number().int().min(5_000).max(600_000),
});
export type RunnerRequest = z.infer<typeof RunnerRequest>;

export interface RunnerResponse {
  output: unknown;
  model: string | null;
  usage: AiUsage;
  durationMs: number;
}
