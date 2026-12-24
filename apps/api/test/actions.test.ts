import { afterAll, beforeAll, expect, test } from 'vitest';
import { Actions } from '../src/actions/actions.js';
import { container, type FakeAgent, Harness, PASSWORD } from './support/harness.js';

let h: Harness;
beforeAll(async () => {
  h = await Harness.start();
});
afterAll(() => h.stop());

const DOWN = container('api', { state: 'exited', exitCode: 137, actions: ['restart', 'start'] });

async function setup(extra: Record<string, unknown> = {}): Promise<FakeAgent> {
  const agent = await h.addAgent();
  await agent.ingest({ containers: [DOWN, container('db')], ...extra });
  return agent;
}
const propose = (agent: FakeAgent, kind = 'container_restart', name = 'api') =>
  h.owner('POST', '/api/actions', {
    serverId: agent.serverId,
    action: { kind, container: name },
    reason: 'it is down',
  });
const find = async (id: string) => (await h.owner('GET', '/api/actions')).body.find((a: any) => a.id === id);
const approve = (id: string, paramsHash: string, password = PASSWORD) =>
  h.owner('POST', `/api/actions/${id}/approve`, { password, paramsHash });
const poll = async (agent: FakeAgent) =>
  (await agent.send('GET', '/agent/v1/commands?wait=0')).body.commands.map((c: any) => JSON.parse(c.payload));
const answer = (agent: FakeAgent, id: string, result: object) =>
  agent.send('POST', `/agent/v1/commands/${id}/result`, { startedAt: 1, finishedAt: 2, ...result });

test('proposal, approval, execution, verification and audit', async () => {
  const agent = await setup();
  const { id } = (await propose(agent)).body;
  const action = await find(id);
  expect(action).toMatchObject({ status: 'proposed', origin: 'user' });
  expect(action.summary).toMatch(/^Restart container api on /);
  expect(action.details[0]).toBe('Current state: exited with code 137');
  expect(await poll(agent)).toEqual([]);

  expect((await approve(id, action.paramsHash)).status).toBe(204);
  const [command] = await poll(agent);
  expect(command).toMatchObject({
    kind: 'action',
    name: 'container_restart',
    params: { container: 'api', expectedId: 'a1'.repeat(32), expectedState: 'exited' },
  });
  expect(command.expiresAt - command.issuedAt).toBe(60_000);
  expect((await find(id)).status).toBe('running');
  await answer(agent, command.id, { ok: true, data: { after: { state: 'running' } } });
  expect(await find(id)).toMatchObject({
    status: 'succeeded',
    outcome: 'The container is running after the action',
  });
  const audit = await h.db.query<{ action: string }>(
    'select action from audit_log where target = $1 order by id',
    [id],
  );
  expect(audit.map((a) => a.action)).toEqual(['action.proposed', 'action.approved', 'action.succeeded']);
});

test('"ok" from the agent is not enough: the state afterwards decides', async () => {
  const agent = await setup();
  const { id } = (await propose(agent)).body;
  await approve(id, (await find(id)).paramsHash);
  const [command] = await poll(agent);
  await answer(agent, command.id, { ok: true, data: { after: { state: 'restarting' } } });
  expect((await find(id)).status).toBe('failed');
});

test('an approval needs the password and the exact parameters, once', async () => {
  const agent = await setup();
  const { id } = (await propose(agent)).body;
  const { paramsHash } = await find(id);
  expect((await approve(id, paramsHash, 'wrong password')).body.code).toBe('bad_password');
  expect((await approve(id, 'f'.repeat(64))).body.code).toBe('changed');
  expect(await poll(agent)).toEqual([]);
  const twice = await Promise.all([approve(id, paramsHash), approve(id, paramsHash)]);
  expect(twice.map((r) => r.status).sort()).toEqual([204, 409]);
  expect(await poll(agent)).toHaveLength(1);
});

test('an expired or rejected proposal cannot be approved', async () => {
  const agent = await setup();
  const { id } = (await propose(agent)).body;
  const { paramsHash } = await find(id);
  await h.db.query("update action_requests set expires_at = now() - interval '1 second' where id = $1", [id]);
  expect((await approve(id, paramsHash)).body.code).toBe('expired');
  await h.app.get(Actions).expire();
  expect((await find(id)).outcome).toBe('Nobody approved it in time');

  const second = (await propose(agent)).body.id;
  expect(second).not.toBe(id);
  expect((await h.owner('POST', `/api/actions/${second}/reject`)).status).toBe(204);
  expect((await approve(second, paramsHash)).status).toBe(409);
  expect(await poll(agent)).toEqual([]);
});

test('a command nobody picked up never runs later', async () => {
  const agent = await setup();
  const { id } = (await propose(agent)).body;
  await approve(id, (await find(id)).paramsHash);
  await h.db.query("update commands set expires_at = now() - interval '1 second' where server_id = $1", [
    agent.serverId,
  ]);
  await h.app.get(Actions).expire();
  expect(await find(id)).toMatchObject({ status: 'expired' });
  expect(await poll(agent)).toEqual([]);
});

test('only what the local configuration allows can be proposed', async () => {
  const agent = await setup();
  expect((await propose(agent, 'container_stop')).body.code).toBe('not_enabled');
  expect((await propose(agent, 'container_restart', 'db')).body.code).toBe('not_enabled');
  expect((await propose(agent, 'container_restart', 'unknown')).status).toBe(404);
  expect((await propose(agent, 'exec')).status).toBe(400);
  const prune = await h.owner('GET', `/api/servers/${agent.serverId}/unused-images`);
  expect(prune.body.code).toBe('not_enabled');
});

test('asking twice gives one proposal', async () => {
  const agent = await setup();
  const [a, b] = await Promise.all([propose(agent), propose(agent)]);
  expect(a.body.id).toBe(b.body.id);
});

test('image clean-up approves an explicit, verified list', async () => {
  const agent = await h.addAgent();
  const batch = agent.batch([{ containers: [] }]);
  await agent.send('POST', '/agent/v1/ingest', {
    ...batch,
    capabilities: { diagnostics: [], imagePrune: true },
  });
  const image = (digit: string) => ({
    id: `sha256:${`${digit}f`.repeat(32)}`,
    tags: [`old:${digit}`],
    sizeBytes: 1048576,
    created: 1,
  });
  const serve = async () => {
    const reply = await agent.send('GET', '/agent/v1/commands?wait=5');
    const command = JSON.parse(reply.body.commands[0].payload);
    expect(command.name).toBe('image_prune_preview');
    await answer(agent, command.id, { ok: true, data: [image('1'), image('2')] });
  };
  const ask = (ids: string[]) =>
    h.owner('POST', '/api/actions', {
      serverId: agent.serverId,
      action: { kind: 'image_prune', imageIds: ids },
      reason: 'disk',
    });
  const [foreign] = await Promise.all([ask([image('1').id, image('9').id]), serve()]);
  expect(foreign.status).toBe(400);
  const [reply] = await Promise.all([ask([image('1').id]), serve()]);
  const action = await find(reply.body.id);
  expect(action.summary).toMatch(/^Delete 1 unused image on .*, up to 1 MiB$/);
  expect(action.details[0]).toContain('old:1');
  await approve(action.id, action.paramsHash);
  const [command] = await poll(agent);
  expect(command.params).toEqual({ imageIds: [image('1').id] });
});

test('operators act only on their servers', async () => {
  const [mine, other] = [await setup(), await setup()];
  const { id } = (await propose(other)).body;
  const { paramsHash } = await find(id);
  const { email } = await h.addUser('operator', [mine.serverId]);
  const body = {
    serverId: other.serverId,
    action: { kind: 'container_restart', container: 'api' },
    reason: 'x',
  };
  expect((await h.call(email, 'POST', '/api/actions', body)).status).toBe(404);
  expect(
    (await h.call(email, 'POST', `/api/actions/${id}/approve`, { password: PASSWORD, paramsHash })).status,
  ).toBe(404);
  expect((await h.call(email, 'POST', `/api/actions/${id}/reject`)).status).toBe(404);
  expect((await h.call(email, 'POST', '/api/actions', { ...body, serverId: mine.serverId })).status).toBe(
    201,
  );
});
