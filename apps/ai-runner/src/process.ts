import { type ChildProcess, spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const STDERR_TAIL = 2000;

/** A failure with a code the caller can act on and a message people can read. */
export class RunError extends Error {
  constructor(
    readonly code: 'tool_used' | 'timeout' | 'cancelled' | 'not_signed_in' | 'limit' | 'cli_failed',
    message: string,
  ) {
    super(message);
  }
}

export interface Launch {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  input: string;
  timeoutMs: number;
  signal: AbortSignal;
}

/** Only what a CLI needs to start and find its own login. Nothing else from this process leaks into it. */
export function cleanEnv(extra: string[]): NodeJS.ProcessEnv {
  const names = [
    ...[
      'PATH',
      'HOME',
      'LANG',
      'TZ',
      'TMPDIR',
      'HTTPS_PROXY',
      'NO_PROXY',
      'SSL_CERT_FILE',
      'NODE_EXTRA_CA_CERTS',
    ],
    ...['SYSTEMROOT', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'PATHEXT', 'COMSPEC'],
    ...extra,
  ];
  const wanted = new Set(names);
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => wanted.has(name.toUpperCase())));
}

function stop(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  try {
    // The CLI runs in its own process group, so its children go with it.
    if (process.platform === 'win32') child.kill('SIGKILL');
    else process.kill(-child.pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
}

/** Runs a program without a shell and hands over each JSON line. An exception in `onEvent` kills it. */
export function runJsonLines(
  launch: Launch,
  onEvent: (event: Record<string, unknown>) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(launch.command, launch.args, {
      cwd: launch.cwd,
      env: launch.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    let failure: Error | null = null;
    const abort = (error: Error) => {
      failure ??= error;
      stop(child);
    };
    const timer = setTimeout(
      () => abort(new RunError('timeout', `no answer within ${launch.timeoutMs / 1000} seconds`)),
      launch.timeoutMs,
    );
    const cancel = () => abort(new RunError('cancelled', 'the request was cancelled'));
    launch.signal.addEventListener('abort', cancel, { once: true });
    if (launch.signal.aborted) cancel();

    const decoder = new StringDecoder('utf8');
    let pending = '';
    let received = 0;
    const line = (text: string) => {
      if (failure || text.trim() === '') return;
      let event: unknown;
      try {
        event = JSON.parse(text);
      } catch {
        return; // Banners and warnings are not events.
      }
      if (typeof event !== 'object' || event === null) return;
      try {
        onEvent(event as Record<string, unknown>);
      } catch (error) {
        abort(error as Error);
      }
    };
    child.stdout.on('data', (chunk: Buffer) => {
      received += chunk.length;
      if (received > MAX_OUTPUT_BYTES)
        return abort(new RunError('cli_failed', 'the CLI wrote too much output'));
      const lines = (pending + decoder.write(chunk)).split('\n');
      pending = lines.pop()!;
      for (const text of lines) line(text);
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-STDERR_TAIL);
    });
    // A CLI that exits early closes its input; the exit code tells the story.
    child.stdin.on('error', () => {});
    child.stdin.end(launch.input);

    const finish = (error: Error | null) => {
      clearTimeout(timer);
      launch.signal.removeEventListener('abort', cancel);
      if (error) reject(error);
      else resolve();
    };
    child.on('error', (error) =>
      finish(new RunError('cli_failed', `could not start the CLI: ${error.message}`)),
    );
    child.on('close', (code) => {
      line(pending);
      if (failure) finish(failure);
      else if (code !== 0)
        finish(explain(stderr.trim().split('\n').at(-1) || `the CLI exited with code ${code}`));
      else finish(null);
    });
  });
}

/** Sorts CLI messages into the few cases that need different help. */
export function explain(message: string): RunError {
  const text = message.replace(/\s+/g, ' ').slice(0, 400);
  if (/log ?in|logged|sign ?in|unauthorized|authentication|api key|\b401\b/i.test(text)) {
    return new RunError('not_signed_in', `the CLI is not signed in: ${text}`);
  }
  if (/usage limit|rate.?limit|quota|\b429\b|credit balance/i.test(text)) {
    return new RunError('limit', `the account limit is reached: ${text}`);
  }
  return new RunError('cli_failed', text);
}
