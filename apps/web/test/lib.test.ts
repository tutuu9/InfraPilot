import { type MetricsResponse, RuleSpec } from '@infrapilot/contracts';
import { expect, test } from 'vitest';
import { formatAgo } from '@/lib/format';
import { inside } from '@/lib/paths';
import { describeRule, RULE_TEMPLATES, ruleSeverity } from '@/lib/rules';
import { assignSlots, busiest, type Line, latest, linesOf } from '@/lib/series';
import { usefulVerbs } from '@/lib/verbs';

const line = (key: string, ...peaks: (number | null)[]): Line => ({ key, label: key, values: peaks, peaks });

test('after signing in, people stay on this site', () => {
  expect(inside('/servers/1?tab=logs')).toBe('/servers/1?tab=logs');
  for (const next of [
    null,
    '',
    'servers',
    '//evil.test',
    '/\\evil.test',
    'https://evil.test',
    'javascript:1',
  ]) {
    expect(inside(next)).toBe('/');
  }
});

test('a line keeps its colour while others come and go', () => {
  const first = assignSlots(new Map(), ['a', 'b', 'c']);
  expect([...first]).toEqual([
    ['a', 1],
    ['b', 2],
    ['c', 3],
  ]);
  const second = assignSlots(first, ['c', 'd']);
  expect(second.get('c')).toBe(3);
  expect(second.get('d')).toBe(1);
  expect(assignSlots(second, ['b', 'c', 'd']).get('b')).toBe(2);
});

test('only the busiest lines are drawn, in their own order', () => {
  const lines = [line('low', 1, 2), line('empty', null), line('high', 9, 1), line('mid', null, 5)];
  expect(busiest(lines, 2).map((l) => l.key)).toEqual(['high', 'mid']);
  expect(busiest(lines, 4)).toBe(lines);
});

test('lines follow the requested order and are named after their subject', () => {
  const data = {
    stepSeconds: 15,
    resolution: 'raw',
    ts: [0, 15],
    series: [
      { name: 'disk.used_percent', subject: '/', avg: [1, null], max: [2, null] },
      { name: 'cpu.iowait_percent', subject: null, avg: [3, 4], max: [3, 4] },
      { name: 'cpu.usage_percent', subject: null, avg: [5, 6], max: [5, 6] },
    ],
  } satisfies MetricsResponse;
  const cpu = linesOf(data, { 'cpu.usage_percent': 'Usage', 'cpu.iowait_percent': 'I/O wait' });
  expect(cpu.map((l) => l.label)).toEqual(['Usage', 'I/O wait']);
  expect(linesOf(data, { 'disk.used_percent': 'Used' })[0]!.label).toBe('/');
  expect(linesOf(undefined, { 'disk.used_percent': 'Used' })).toEqual([]);
  expect(latest([1, 2, null])).toBe(2);
  expect(latest([null])).toBeNull();
});

test('only actions that make sense in the current state are offered', () => {
  const actions = ['restart', 'start', 'stop'] as const;
  expect(usefulVerbs({ state: 'running', actions: [...actions] })).toEqual(['restart', 'stop']);
  expect(usefulVerbs({ state: 'exited', actions: [...actions] })).toEqual(['start']);
  expect(usefulVerbs({ state: 'exited', actions: ['restart', 'stop'] })).toEqual(['restart']);
  expect(usefulVerbs({ state: 'running', actions: [] })).toEqual([]);
});

test('every rule template is a valid rule with a description', () => {
  for (const template of Object.values(RULE_TEMPLATES)) {
    expect(RuleSpec.safeParse(template).error, template.type).toBeUndefined();
    expect(describeRule(template)).toMatch(/^\S.{10,}/);
  }
  expect(describeRule(RULE_TEMPLATES.metric_threshold)).toBe(
    'CPU usage above 85% (warning) or above 95% (critical), for 5m',
  );
  expect(ruleSeverity({ ...RULE_TEMPLATES.metric_threshold, critical: null })).toBe('warning');
});

test('times read like speech', () => {
  const now = Date.parse('2026-01-01T12:00:00Z');
  expect(formatAgo('2026-01-01T11:59:55Z', now)).toBe('just now');
  expect(formatAgo('2026-01-01T11:00:00Z', now)).toBe('1h ago');
  expect(formatAgo('2026-01-01T12:10:00Z', now)).toBe('in 10m');
});
