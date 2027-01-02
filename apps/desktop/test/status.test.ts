import type { ServerSummary } from '@infrapilot/contracts';
import { expect, test } from 'vitest';
import type { Server } from '../src/bridge';
import { describe, ending, numbered, summary, when } from '../src/status';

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

test('the summary counts trouble only while monitoring can see it', () => {
  const servers = [
    server(),
    server({ live: live({ openIncidents: 1, worstSeverity: 'warning' }) }),
    server({ monitored: false, live: null }),
  ];
  expect(summary({ servers, phase: 'on' })).toBe('3 servers · 2 monitored · 1 needs attention');
  expect(summary({ servers, phase: 'off' })).toBe('3 servers · 2 monitored');
  expect(summary({ servers: [server()], phase: 'on' })).toBe('1 server · 1 monitored');
});

test('terminals with the same name are told apart', () => {
  expect(numbered('vps', [])).toBe('vps');
  expect(numbered('vps', ['vps', 'vps 3'])).toBe('vps 2');
  expect(numbered('vps', ['vps', 'vps 2'])).toBe('vps 3');
});

test('commands are dated by the calendar, not by 24 hours', () => {
  const now = new Date(2027, 0, 2, 0, 30);
  const at = (...date: [number, number, number, number, number]) => new Date(...date).getTime() / 1000;
  expect(when(at(2027, 0, 2, 0, 5), now)).toEqual({ day: 'Today', time: '00:05' });
  expect(when(at(2027, 0, 1, 23, 55), now).day).toBe('Yesterday');
  expect(when(at(2026, 11, 24, 9, 0), now).day).toBe('24 December 2026');
});

test('leaving a shell after a failed command does not look like a lost connection', () => {
  expect(ending(0)).toBe('The session has ended.');
  expect(ending(130)).toBe('The session has ended.');
  expect(ending(255)).toBe('The connection failed or was lost.');
});
