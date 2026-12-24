import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { RunnerRequest } from '@infrapilot/contracts';
import type { CliResult } from './claude.js';
import { cleanEnv, explain, type Launch, RunError, runJsonLines } from './process.js';

const ENV = ['CODEX_API_KEY', 'CODEX_HOME'];
const execute = promisify(execFile);

/**
 * Codex has no single "no tools" switch, so everything the installed version enables is turned off by name.
 * Whatever slips through is caught by the event check below, inside a container that holds nothing to steal.
 */
export async function enabledFeatures(command: string[]): Promise<string[]> {
  const { stdout } = await execute(command[0]!, [...command.slice(1), 'features', 'list'], {
    env: cleanEnv(ENV),
    timeout: 20_000,
    windowsHide: true,
  }).catch((error: Error) => {
    throw new RunError('cli_failed', `could not list Codex features: ${error.message.split('\n')[0]}`);
  });
  const features = stdout
    .split('\n')
    .map((line) => /^(\S+)\s{2,}(.+?)\s+true\s*$/.exec(line))
    .filter((match) => match !== null && match[2] !== 'removed')
    .map((match) => match![1]!);
  if (!features.includes('shell_tool')) {
    throw new RunError(
      'cli_failed',
      'this Codex version lists its features differently; InfraPilot will not run it',
    );
  }
  return features;
}

export function codexArgs(request: RunnerRequest, features: string[], schemaFile: string): string[] {
  const settings = {
    web_search: 'disabled',
    approval_policy: 'never',
    'agents.enabled': false,
    developer_instructions: request.system,
  };
  return [
    'exec',
    ...['--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check'],
    ...['-s', 'read-only'],
    ...[...new Set([...features, 'multi_agent_v2'])].flatMap((name) => ['--disable', name]),
    // JSON strings and booleans are valid TOML values.
    ...Object.entries(settings).flatMap(([key, value]) => ['-c', `${key}=${JSON.stringify(value)}`]),
    ...(request.model ? ['-m', request.model] : []),
    ...['--json', '--output-schema', schemaFile, '-'],
  ];
}

interface CodexEvent {
  type?: string;
  item?: { type?: string; text?: string; message?: string };
  usage?: { input_tokens?: number; output_tokens?: number };
  error?: { message?: string };
  message?: string;
}

/** Expected with these flags: Codex reports that its tool host is off and carries on. */
const HARMLESS = /^Code Mode is unavailable because code-mode host is disabled/;

export async function runCodex(
  command: string[],
  features: string[],
  request: RunnerRequest,
  place: Pick<Launch, 'cwd' | 'signal'> & { schemaFile: string },
): Promise<CliResult> {
  let answer: string | null = null;
  let problem: string | null = null;
  const usage = { inputTokens: 0, outputTokens: 0, costUsd: null };
  const onEvent = (event: CodexEvent) => {
    if (event.type?.startsWith('item.')) {
      const kind = event.item?.type;
      if (kind === 'error') {
        if (!HARMLESS.test(event.item?.message ?? '')) problem = event.item?.message ?? 'unknown error';
      } else if (kind !== 'agent_message' && kind !== 'reasoning') {
        throw new RunError('tool_used', `the model tried to use a tool: ${kind}`);
      }
      if (event.type === 'item.completed' && kind === 'agent_message') answer = event.item?.text ?? null;
    }
    if (event.type === 'turn.completed') {
      usage.inputTokens += event.usage?.input_tokens ?? 0;
      usage.outputTokens += event.usage?.output_tokens ?? 0;
    }
    if (event.type === 'turn.failed') problem = event.error?.message ?? 'the turn failed';
    if (event.type === 'error') problem = event.message ?? 'unknown error';
  };
  const { schemaFile, ...rest } = place;
  const run = runJsonLines(
    {
      command: command[0]!,
      args: [...command.slice(1), ...codexArgs(request, features, schemaFile)],
      env: cleanEnv(ENV),
      input: request.prompt,
      timeoutMs: request.timeoutMs,
      ...rest,
    },
    onEvent,
  );
  const error = await run.then(
    () => null,
    (reason: Error) => reason,
  );
  if (error instanceof RunError && ['tool_used', 'timeout', 'cancelled'].includes(error.code)) throw error;
  if (error && problem) throw explain(problem);
  if (error) throw error;
  if (answer === null)
    throw problem ? explain(problem) : new RunError('cli_failed', 'the CLI returned no answer');
  let output: unknown;
  try {
    output = JSON.parse(answer);
  } catch {
    throw new RunError('cli_failed', 'the CLI returned an answer that is not JSON');
  }
  return { output, model: request.model, usage };
}
