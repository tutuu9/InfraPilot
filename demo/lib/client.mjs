import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEMO } from './docker.mjs';

export const URL_BASE = 'http://localhost:8480';
export const RUN = join(DEMO, '.run');

export function readEnv(name) {
  const file = join(RUN, name);
  if (!existsSync(file)) throw new Error('the demo is not set up; run "pnpm demo:up" first');
  return Object.fromEntries(
    readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );
}

/** Signs in as the owner and calls the same API the dashboard uses. */
export async function signIn() {
  const { OWNER_EMAIL: email, OWNER_PASSWORD: password } = readEnv('control.env');
  let cookie = '';
  const call = async (method, path, body) => {
    const response = await fetch(URL_BASE + path, {
      method,
      headers: {
        origin: URL_BASE,
        cookie,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    const json = text && response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : null;
    if (!response.ok) {
      const error = new Error(`${method} ${path}: ${response.status} ${json?.message ?? text.slice(0, 200)}`);
      throw Object.assign(error, { status: response.status, code: json?.code });
    }
    cookie ||= response.headers.get('set-cookie')?.split(';')[0] ?? '';
    return json;
  };
  await call('POST', '/api/auth/login', { email, password });
  return {
    password,
    get: (path) => call('GET', path),
    post: (path, body) => call('POST', path, body),
    put: (path, body) => call('PUT', path, body),
    delete: (path) => call('DELETE', path),
  };
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls until `check` returns something truthy. */
export async function until(what, check, seconds = 60) {
  const deadline = Date.now() + seconds * 1000;
  let last;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
      last = undefined;
    } catch (error) {
      last = error;
    }
    await sleep(1000);
  }
  throw new Error(`timed out after ${seconds} s: ${what}${last ? ` (${last.message})` : ''}`);
}
