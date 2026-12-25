import type { EventDto, InvestigationDetail, LogDto } from '@infrapilot/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { EventList } from '@/components/lists';
import { Logs } from '@/components/logs';
import { Analysis } from '@/components/report';

/** What a stranger can put into a log through a request header. */
const ATTACK = '<img src=x onerror=alert(1)><script>alert(2)</script>[click](https://evil.test)';
const AT = '2026-01-01T12:00:00.000Z';

function render(node: ReactNode, cache: [readonly unknown[], unknown][] = []): string {
  const client = new QueryClient();
  for (const [key, data] of cache) client.setQueryData(key, data);
  return renderToStaticMarkup(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

function expectPlainText(html: string) {
  expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  expect(html).not.toMatch(/<(img|script|iframe)/i);
  expect(html).not.toMatch(/href="(?!\/)/);
}

test('log lines are shown as text', () => {
  const entry: LogDto = {
    id: '1',
    ts: AT,
    source: 'api',
    service: null,
    level: 'error',
    message: ATTACK,
    count: 1,
  };
  const pages = { pages: [{ items: [entry], sources: ['api'] }], pageParams: [null] };
  expectPlainText(render(<Logs serverId="s" />, [[['logs', 's', '', '', ''], pages]]));
});

test('events are shown as text', () => {
  const event: EventDto = {
    id: '1',
    serverId: 's',
    serverName: 'vps',
    ts: AT,
    kind: 'service',
    subject: 'api',
    message: ATTACK,
  };
  expectPlainText(render(<EventList events={[event]} showServer />));
});

test('an analysis is shown as text, whatever the model or the evidence says', () => {
  const run: InvestigationDetail = {
    id: 'i',
    kind: 'incident',
    serverId: 's',
    serverName: 'vps',
    incidentId: null,
    question: ATTACK,
    status: 'succeeded',
    trigger: 'manual',
    provider: 'claude-cli',
    model: ATTACK,
    headline: ATTACK,
    error: null,
    createdAt: AT,
    finishedAt: AT,
    usage: null,
    evidence: [{ id: 'E1', kind: 'logs', title: ATTACK, text: ATTACK, untrusted: true }],
    steps: [
      {
        index: 1,
        thought: ATTACK,
        tools: [{ name: ATTACK, args: { query: ATTACK }, evidenceId: null, error: ATTACK }],
        durationMs: 1,
      },
    ],
    report: {
      headline: ATTACK,
      impact: ATTACK,
      root_cause_summary: ATTACK,
      confidence: 'low',
      hypotheses: [
        {
          statement: ATTACK,
          confidence: 'low',
          evidence_ids: ['E1'],
          counter_evidence: ATTACK,
          supported: true,
        },
      ],
      diagnostic_steps: [{ step: ATTACK, why: ATTACK }],
      proposed_actions: [],
      missing_data: [ATTACK],
      injection_suspected: true,
      injection_note: ATTACK,
    },
  };
  expectPlainText(render(<Analysis id="i" />, [[['/investigations/i'], run]]));
});
