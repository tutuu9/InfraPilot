import type { AiUsage, RunnerRequest } from '@infrapilot/contracts';
import { cleanEnv, explain, type Launch, RunError, runJsonLines } from './process.js';

export interface CliResult {
  output: unknown;
  model: string | null;
  usage: AiUsage;
}

/** The only tool the CLI may have: it is how the answer in the requested schema comes back. */
const ANSWER_TOOL = 'StructuredOutput';

export function claudeArgs(request: RunnerRequest): string[] {
  return [
    '-p',
    ...['--tools', ''],
    '--strict-mcp-config',
    '--safe-mode',
    '--disable-slash-commands',
    '--no-session-persistence',
    ...['--permission-mode', 'dontAsk'],
    ...['--output-format', 'stream-json', '--verbose'],
    ...['--system-prompt', request.system],
    ...['--json-schema', JSON.stringify(request.schema)],
    ...(request.model ? ['--model', request.model] : []),
  ];
}

interface ClaudeEvent {
  type?: string;
  subtype?: string;
  tools?: string[];
  mcp_servers?: unknown[];
  model?: string;
  message?: { content?: { type?: string; name?: string }[] };
  is_error?: boolean;
  result?: string;
  structured_output?: unknown;
  total_cost_usd?: number;
  usage?: {
    input_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
    output_tokens?: number;
  };
}

export async function runClaude(
  command: string[],
  request: RunnerRequest,
  place: Pick<Launch, 'cwd' | 'signal'>,
): Promise<CliResult> {
  let started = false;
  let model: string | null = null;
  let final: ClaudeEvent | null = null;
  const onEvent = (event: ClaudeEvent) => {
    if (event.type === 'system' && event.subtype === 'init') {
      const extra = (event.tools ?? ['unknown']).filter((tool) => tool !== ANSWER_TOOL);
      if (extra.length > 0 || (event.mcp_servers ?? []).length > 0) {
        throw new RunError(
          'tool_used',
          `the CLI started with tools enabled: ${extra.join(', ') || 'MCP servers'}`,
        );
      }
      started = true;
      model = event.model ?? null;
    }
    for (const block of event.type === 'assistant' ? (event.message?.content ?? []) : []) {
      if (block.type?.endsWith('tool_use') && block.name !== ANSWER_TOOL) {
        throw new RunError('tool_used', `the model tried to use a tool: ${block.name}`);
      }
    }
    if (event.type === 'result') final = event;
  };
  const run = runJsonLines(
    {
      command: command[0]!,
      args: [...command.slice(1), ...claudeArgs(request)],
      env: {
        ...cleanEnv(['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR']),
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_AUTOUPDATER: '1',
      },
      input: request.prompt,
      timeoutMs: request.timeoutMs,
      ...place,
    },
    onEvent,
  );
  // A failed run may still end with a result event that explains it better than the exit code.
  const error = await run.then(
    () => null,
    (reason: Error) => reason,
  );
  const result = final as ClaudeEvent | null;
  if (error instanceof RunError && ['tool_used', 'timeout', 'cancelled'].includes(error.code)) throw error;
  if (result?.is_error) throw explain(result.result ?? result.subtype ?? 'the CLI reported an error');
  if (error) throw error;
  if (!started || !result) throw new RunError('cli_failed', 'the CLI ended without a result');
  if (result.structured_output === undefined)
    throw new RunError('cli_failed', 'the CLI returned no structured answer');
  const { usage } = result;
  return {
    output: result.structured_output,
    model,
    usage: {
      inputTokens:
        (usage?.input_tokens ?? 0) +
        (usage?.cache_creation_input_tokens ?? 0) +
        (usage?.cache_read_input_tokens ?? 0),
      outputTokens: usage?.output_tokens ?? 0,
      costUsd: result.total_cost_usd ?? null,
    },
  };
}
