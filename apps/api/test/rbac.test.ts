import { hasRole, type Role } from '@infrapilot/contracts';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { Harness } from './support/harness.js';

/**
 * Every route of the API with the least role that may use it. A route missing here fails the test, so a new
 * endpoint cannot ship without a decision about who may call it.
 */
const ROUTES: Record<string, Role | 'public' | 'agent'> = {
  'GET /api/health': 'public',
  'POST /api/auth/login': 'public',
  'POST /api/auth/logout': 'viewer',
  'GET /api/auth/me': 'viewer',
  'POST /api/auth/password': 'viewer',
  'GET /api/users': 'admin',
  'POST /api/users': 'admin',
  'PATCH /api/users/:id': 'admin',
  'POST /agent/v1/enroll': 'public',
  'POST /agent/v1/ingest': 'agent',
  'GET /agent/v1/commands': 'agent',
  'POST /agent/v1/commands/:id/result': 'agent',
  'GET /api/overview': 'viewer',
  'GET /api/services': 'viewer',
  'GET /api/events': 'viewer',
  'GET /api/servers': 'viewer',
  'POST /api/servers': 'admin',
  'GET /api/servers/:id': 'viewer',
  'PATCH /api/servers/:id': 'admin',
  'DELETE /api/servers/:id': 'admin',
  'POST /api/servers/:id/enrollment': 'admin',
  'DELETE /api/servers/:id/agent': 'admin',
  'GET /api/servers/:id/metrics': 'viewer',
  'GET /api/servers/:id/services': 'viewer',
  'GET /api/servers/:id/events': 'viewer',
  'GET /api/servers/:id/logs': 'viewer',
  'POST /api/servers/:id/diagnostics': 'operator',
  'GET /api/servers/:id/unused-images': 'operator',
  'GET /api/actions': 'viewer',
  'POST /api/actions': 'operator',
  'POST /api/actions/:id/approve': 'operator',
  'POST /api/actions/:id/reject': 'operator',
  'GET /api/ai/status': 'viewer',
  'POST /api/ai/ask': 'operator',
  'POST /api/ai/reports': 'operator',
  'GET /api/investigations': 'viewer',
  'GET /api/investigations/:id': 'viewer',
  'POST /api/incidents/:id/investigate': 'operator',
  'GET /api/audit': 'admin',
  'GET /api/system': 'admin',
  'GET /api/incidents': 'viewer',
  'GET /api/incidents/:id': 'viewer',
  'POST /api/incidents/:id/acknowledge': 'operator',
  'POST /api/incidents/:id/notes': 'operator',
  'GET /api/alerts': 'viewer',
  'GET /api/rules': 'viewer',
  'POST /api/rules': 'admin',
  'PUT /api/rules/:id': 'admin',
  'DELETE /api/rules/:id': 'admin',
  'GET /api/silences': 'viewer',
  'POST /api/silences': 'operator',
  'DELETE /api/silences/:id': 'operator',
};

let h: Harness;
beforeAll(async () => {
  h = await Harness.start();
});
afterAll(() => h.stop());

const ID = '00000000-0000-4000-8000-000000000000';
const entries = Object.entries(ROUTES).map(([route, level]) => {
  const [method, path] = route.split(' ') as [string, string];
  return { route, method, path: path.replaceAll(':id', ID), level };
});

test('every route is listed', () => {
  const actual = h.routes
    .filter((r) => !['HEAD', 'OPTIONS'].includes(r.method))
    .map((r) => `${r.method} ${r.path}`);
  expect([...new Set(actual)].sort()).toEqual(Object.keys(ROUTES).sort());
});

test('nothing but public routes answers without a sign-in', async () => {
  for (const { route, method, path, level } of entries) {
    if (level === 'public') continue;
    const reply = await h.call(null, method, path, method === 'GET' ? undefined : {});
    expect(reply.status, route).toBe(401);
  }
});

test.each(['viewer', 'operator', 'admin'] as const)('%s reaches exactly the allowed routes', async (role) => {
  for (const { route, method, path, level } of entries) {
    if (level === 'public' || level === 'agent') continue;
    // A new session each time, because some of these calls end it.
    const { email } = await h.addUser(role, [], false);
    const reply = await h.call(email, method, path, method === 'GET' ? undefined : {});
    if (hasRole(role, level)) expect(reply.status, route).not.toBe(403);
    else expect(reply.body.code, route).toBe('forbidden');
  }
});

test('people only see the servers assigned to them', async () => {
  const [mine, other] = [await h.addAgent(), await h.addAgent()];
  for (const agent of [mine, other]) {
    await agent.ingest({
      metrics: [{ n: 'cpu.usage_percent', v: 1 }],
      checks: [{ id: 'web', kind: 'tcp', target: 'x', ts: Date.now(), ok: true, message: 'ok' }],
    });
  }
  const { email } = await h.addUser('operator', [mine.serverId]);
  const get = (path: string) => h.call(email, 'GET', path);
  expect((await get('/api/servers')).body.map((s: any) => s.id)).toEqual([mine.serverId]);
  expect((await get('/api/services')).body.checks.map((c: any) => c.serverId)).toEqual([mine.serverId]);
  expect(new Set((await get('/api/events')).body.map((e: any) => e.serverId))).toEqual(
    new Set([mine.serverId]),
  );
  expect((await get('/api/overview')).body.servers.total).toBe(1);

  const range = `from=${new Date(Date.now() - 3_600_000).toISOString()}&to=${new Date().toISOString()}`;
  for (const path of ['', '/services', '/events', '/logs', `/metrics?names=cpu.usage_percent&${range}`]) {
    expect((await get(`/api/servers/${mine.serverId}${path}`)).status, path).toBe(200);
    expect((await get(`/api/servers/${other.serverId}${path}`)).status, path).toBe(404);
  }
  const run = await h.call(email, 'POST', `/api/servers/${other.serverId}/diagnostics`, {
    name: 'socket_states',
  });
  expect(run.status).toBe(404);
});
