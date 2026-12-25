import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const DEMO = fileURLToPath(new URL('..', import.meta.url));

/** Runs docker and returns its output; `show` prints it live instead. */
export function docker(args, { show = false, allowFailure = false } = {}) {
  const result = spawnSync('docker', args, {
    cwd: DEMO,
    encoding: 'utf8',
    stdio: show ? 'inherit' : 'pipe',
    // One image at a time: a demo should not take over the machine.
    env: { ...process.env, COMPOSE_PARALLEL_LIMIT: '1', COMPOSE_PROGRESS: 'plain' },
  });
  if (result.error) throw new Error(`docker is not available: ${result.error.message}`);
  if (result.status !== 0 && !allowFailure) {
    throw new Error(`docker ${args.join(' ')} failed\n${result.stderr ?? ''}`);
  }
  return (result.stdout ?? '').trim();
}

export const compose = (args, options) => docker(['compose', '-f', 'compose.yml', ...args], options);
