import type { ServerSummary } from '@infrapilot/contracts';
import { expect, test } from 'vitest';
import type { Server } from '../src/bridge';
import { describe, ending } from '../src/status';

const live = (part: Partial<ServerSummary> = {}) =>
  ({ status: 'online', openIncidents: 0, worstSeverity: null, ...part }) as ServerSummary;
const server = (part: Partial<Server> = {}): Server => ({
  id: 'a',
  name: 'vps',
  customName: null,
  address: 'me@vps',
  key: null,
  monitored: true,
  busy: false,
  link: 'connected',
  live: live(),
  ...part,
});

test('a server is only called online when fresh data says so', () => {
  expect(describe(server(), 'on')).toEqual({ tone: 'good', text: 'Online' });
  for (const unknown of [
    describe(server({ monitored: false, live: null }), 'on'),
    describe(server(), 'off'),
    describe(server(), 'failed'),
    describe(server(), 'starting'),
    describe(server({ live: null }), 'on'),
    describe(server({ live: live({ status: 'pending' }) }), 'on'),
  ]) {
    expect(unknown.tone).toBe('muted');
  }
});

test('trouble shows its severity, and a silent agent is told apart from a lost connection', () => {
  const troubled = live({ openIncidents: 2, worstSeverity: 'critical' });
  expect(describe(server({ live: troubled }), 'on')).toEqual({ tone: 'critical', text: '2 open incidents' });
  const warned = live({ openIncidents: 1, worstSeverity: 'warning' });
  expect(describe(server({ live: warned }), 'on').tone).toBe('warning');
  const offline = live({ status: 'offline' });
  expect(describe(server({ live: offline }), 'on').text).toBe('Agent is silent');
  expect(describe(server({ live: offline, link: 'connecting' }), 'on').text).toBe('Not reachable');
});

test('leaving a shell after a failed command does not look like a lost connection', () => {
  expect(ending(0)).toBe('The session has ended.');
  expect(ending(130)).toBe('The session has ended.');
  expect(ending(255)).toBe('The connection failed or was lost.');
});
