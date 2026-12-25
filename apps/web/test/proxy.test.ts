import { NextRequest } from 'next/server';
import { expect, test } from 'vitest';
import { config, proxy } from '@/proxy';

const visit = (path: string, cookie?: string) =>
  proxy(new NextRequest(`https://pilot.test${path}`, cookie ? { headers: { cookie } } : {}));

test('visitors without a session go to the sign-in page and come back later', () => {
  const answer = visit('/servers/1?tab=logs');
  expect(answer.status).toBe(307);
  expect(answer.headers.get('location')).toBe('https://pilot.test/login?next=%2Fservers%2F1%3Ftab%3Dlogs');
  expect(visit('/login').status).toBe(200);
  expect(visit('/servers', '__Host-infrapilot=x').status).toBe(200);
  expect(visit('/servers', 'infrapilot-theme=dark').status).toBe(307);
});

test('every page gets a policy that only runs its own scripts', () => {
  const policy = (path: string) =>
    Object.fromEntries(
      visit(path, 'infrapilot=x')
        .headers.get('content-security-policy')!
        .split('; ')
        .map((part) => [part.split(' ')[0]!, part.split(' ').slice(1)]),
    ) as Record<string, string[]>;
  const first = policy('/');
  expect(first['script-src']).toEqual([
    "'self'",
    expect.stringMatching(/^'nonce-.{24}'$/),
    "'strict-dynamic'",
  ]);
  expect(first['script-src']![1]).not.toBe(policy('/')['script-src']![1]);
  expect(first['style-src']).not.toContain("'unsafe-inline'");
  expect(first['connect-src']).toEqual(["'self'"]);
  expect(first['frame-ancestors']).toEqual(["'none'"]);
});

test('the guard covers pages and leaves the API and static files alone', () => {
  const covered = new RegExp(`^${config.matcher[0]!.source}$`);
  for (const path of ['/', '/servers/1', '/apiary', '/login']) expect(path).toMatch(covered);
  for (const path of ['/api/servers', '/_next/static/x.js', '/icon.svg']) expect(path).not.toMatch(covered);
});
