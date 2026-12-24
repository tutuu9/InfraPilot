import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { Harness, ORIGIN, OWNER, PASSWORD } from './support/harness.js';

let h: Harness;
beforeAll(async () => {
  h = await Harness.start();
});
afterAll(() => h.stop());

describe('sessions', () => {
  test('the cookie is strict and only its hash is stored', async () => {
    const reply = await h.call(null, 'POST', '/api/auth/login', {
      email: OWNER.toUpperCase(),
      password: PASSWORD,
    });
    expect(reply.status).toBe(204);
    const cookie = reply.headers.get('set-cookie')!;
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Strict/);
    const token = /infrapilot=([^;]+)/.exec(cookie)![1]!;
    const { found } = await h.db.one<{ found: number }>(
      "select count(*) as found from sessions where encode(token_hash, 'escape') like '%' || $1 || '%'",
      [token],
    );
    expect(found).toBe(0);
  });

  test('an unknown account and a wrong password look the same', async () => {
    const wrong = await h.call(null, 'POST', '/api/auth/login', { email: OWNER, password: 'nope nope nope' });
    const unknown = await h.call(null, 'POST', '/api/auth/login', {
      email: 'who@infrapilot.test',
      password: 'nope',
    });
    expect(wrong.status).toBe(401);
    expect(unknown.body).toEqual(wrong.body);
  });

  test('guessing is slowed down', async () => {
    const attempt = () =>
      h.call(null, 'POST', '/api/auth/login', { email: 'victim@infrapilot.test', password: 'x' });
    const statuses = [];
    for (let i = 0; i < 6; i++) statuses.push((await attempt()).status);
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429]);
    expect(Number((await attempt()).headers.get('retry-after'))).toBeGreaterThan(0);
  });

  test('logout ends the session on the server', async () => {
    const { email } = await h.addUser('viewer');
    expect((await h.call(email, 'GET', '/api/auth/me')).body.email).toBe(email);
    expect((await h.call(email, 'POST', '/api/auth/logout')).status).toBe(204);
    expect((await h.call(email, 'GET', '/api/auth/me')).status).toBe(401);
  });

  test('writes from another origin are refused, even with a valid session', async () => {
    for (const origin of ['https://evil.example', 'null', '']) {
      const reply = await h.call(OWNER, 'POST', '/api/servers', { name: 'csrf' }, { origin });
      expect(reply.body.code).toBe('bad_origin');
    }
    expect((await h.call(OWNER, 'POST', '/api/servers', { name: 'fine' }, { origin: ORIGIN })).status).toBe(
      201,
    );
  });
});

describe('accounts', () => {
  test('changing the password signs out every other session', async () => {
    const { email } = await h.addUser('viewer');
    const other = await h.call(null, 'POST', '/api/auth/login', { email, password: PASSWORD });
    const cookie = other.headers.get('set-cookie')!.split(';')[0]!;
    const body = { currentPassword: PASSWORD, newPassword: 'another long password' };
    expect(
      (await h.call(email, 'POST', '/api/auth/password', { ...body, currentPassword: 'wrong' })).status,
    ).toBe(403);
    expect((await h.call(email, 'POST', '/api/auth/password', body)).status).toBe(204);
    expect((await h.call(email, 'GET', '/api/auth/me')).status).toBe(200);
    expect((await h.raw('GET', '/api/auth/me', { cookie })).status).toBe(401);
  });

  test('disabling or demoting an account ends its sessions', async () => {
    const operator = await h.addUser('operator');
    expect((await h.owner('PATCH', `/api/users/${operator.id}`, { role: 'viewer' })).status).toBe(200);
    expect((await h.call(operator.email, 'GET', '/api/auth/me')).status).toBe(401);
    await h.owner('PATCH', `/api/users/${operator.id}`, { disabled: true });
    expect((await h.login(operator.email)).status).toBe(401);
  });

  test('admins cannot create, change or become peers and superiors', async () => {
    const admin = await h.addUser('admin');
    const peer = await h.addUser('admin');
    const { id: ownerId } = (await h.owner('GET', '/api/auth/me')).body;
    const as = (method: string, path: string, body: unknown) => h.call(admin.email, method, path, body);
    const user = { email: 'x@infrapilot.test', name: 'x', password: PASSWORD };
    expect((await as('POST', '/api/users', { ...user, role: 'admin' })).status).toBe(403);
    expect((await as('POST', '/api/users', { ...user, role: 'owner' })).status).toBe(403);
    expect((await as('PATCH', `/api/users/${peer.id}`, { role: 'viewer' })).status).toBe(403);
    expect((await as('PATCH', `/api/users/${ownerId}`, { password: 'taken over by me' })).status).toBe(403);
    expect((await as('PATCH', `/api/users/${admin.id}`, { role: 'owner' })).status).toBe(400);
    const viewer = await h.addUser('viewer');
    expect((await as('PATCH', `/api/users/${viewer.id}`, { role: 'admin' })).status).toBe(403);
    expect((await as('PATCH', `/api/users/${viewer.id}`, { role: 'operator' })).status).toBe(200);
  });

  test('audit records who did what, without passwords, and cannot be rewritten', async () => {
    const viewer = await h.addUser('viewer');
    await h.owner('PATCH', `/api/users/${viewer.id}`, { password: 'a brand new secret' });
    const rows = await h.db.query<{ actor: string; data: unknown }>(
      "select actor, data from audit_log where action = 'user.updated' and target = $1",
      [viewer.email],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.actor).toBe(OWNER);
    expect(JSON.stringify(rows)).not.toContain('brand new');
    for (const sql of ['delete from audit_log', "update audit_log set actor = 'x'", 'truncate audit_log']) {
      await expect(h.db.query(sql)).rejects.toThrow('append-only');
    }
  });
});
