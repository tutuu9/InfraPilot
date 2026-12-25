import type { ActionKind, AiReport, AiToolCall, AiTurn } from '@infrapilot/contracts';
import type { TurnRequest } from './providers.js';

/**
 * A fixed set of rules instead of a model, for tests, demos and installations without an LLM. It uses the
 * same loop, tools and validation as the real providers, and the interface always says "no LLM".
 */

type Context = TurnRequest['context'];
type Hypothesis = AiReport['hypotheses'][number];

const call = (tool: AiToolCall['tool'], args: Partial<AiToolCall> = {}): AiToolCall => ({
  tool,
  metric: null,
  subject: null,
  minutes: null,
  query: null,
  level: null,
  diagnostic: null,
  limit: null,
  ...args,
});

export function scriptedTurn(context: Context): AiTurn {
  if (context.steps.length === 0 && context.kind === 'incident') return firstLook(context);
  return {
    thought_summary: 'The collected evidence is matched against known failure patterns.',
    action: 'final',
    tool_calls: [],
    report: context.kind === 'incident' ? incidentReport(context) : overviewReport(context),
  };
}

function firstLook({ facts }: Context): AiTurn {
  const down = facts.services.find((s) => !s.healthy);
  const calls = [call('list_events', { minutes: 60 })];
  if (down) {
    calls.push(call('run_diagnostic', { diagnostic: 'container_state', subject: down.name }));
    calls.push(call('run_diagnostic', { diagnostic: 'container_logs', subject: down.name, limit: 50 }));
  } else if (facts.alerts.some((a) => a.title.startsWith('CPU'))) {
    calls.push(call('run_diagnostic', { diagnostic: 'top_processes', subject: 'cpu' }));
  } else if (facts.alerts.some((a) => a.title.startsWith('Disk'))) {
    calls.push(call('run_diagnostic', { diagnostic: 'filesystem_usage' }));
  }
  return {
    thought_summary: 'Look at recent changes and at the affected component.',
    action: 'call_tools',
    tool_calls: calls.slice(0, 4),
    report: null,
  };
}

const cite = ({ evidence }: Context, ...kinds: string[]) =>
  evidence.filter((e) => kinds.includes(e.kind)).map((e) => e.id);

function incidentReport(context: Context): AiReport {
  const { alerts, services } = context.facts;
  const hypotheses: Hypothesis[] = [];
  const steps: AiReport['diagnostic_steps'] = [];
  const actions: AiReport['proposed_actions'] = [];
  const add = (statement: string, confidence: Hypothesis['confidence'], evidence: string[]) =>
    hypotheses.push({ statement, confidence, evidence_ids: evidence, counter_evidence: null });

  for (const service of services.filter((s) => !s.healthy).slice(0, 2)) {
    const why = service.oomKilled
      ? 'it was killed because it ran out of memory'
      : service.exitCode === 137
        ? 'it was killed by a signal (exit code 137): a manual kill, a stop timeout or memory pressure'
        : service.exitCode
          ? `its process ended with exit code ${service.exitCode}`
          : `its state is "${service.state}"`;
    add(
      `Container ${service.name} is not serving because ${why}.`,
      'medium',
      cite(context, 'services', 'events', 'diagnostic'),
    );
    steps.push({
      step: `Read the last log lines of ${service.name} before it went down`,
      why: 'They usually name the error.',
    });
    const verb =
      service.state === 'running' ? 'restart' : service.actions.includes('start') ? 'start' : 'restart';
    actions.push({
      kind: `container_${verb}` as ActionKind,
      container: service.name,
      reason: `${service.name} is down and this brings it back while the cause is investigated.`,
    });
  }
  for (const alert of alerts) {
    if (alert.type === 'metric_threshold' || alert.type === 'metric_anomaly') {
      add(
        `Resource pressure: ${alert.title}.`,
        'medium',
        cite(context, 'alerts', 'metrics', 'changes', 'diagnostic'),
      );
      steps.push({
        step: `Find what drives "${alert.title}"`,
        why: 'The largest consumer is the first suspect.',
      });
    } else if (alert.type === 'check_failed') {
      add(
        `${alert.subject} or something it depends on does not work: ${alert.title}.`,
        'low',
        cite(context, 'alerts', 'checks', 'logs'),
      );
    } else if (alert.type === 'tls_expiry') {
      add(`Certificate renewal did not happen: ${alert.title}.`, 'high', cite(context, 'alerts', 'checks'));
      steps.push({
        step: 'Check the certificate renewal job and its log',
        why: 'Renewal normally runs weeks earlier.',
      });
    } else if (alert.type === 'backup_stale') {
      add(
        `The backup job did not finish recently: ${alert.title}.`,
        'high',
        cite(context, 'alerts', 'backups'),
      );
      steps.push({
        step: 'Check the schedule and the last log of the backup job',
        why: 'It shows whether the job ran at all.',
      });
    } else if (alert.type === 'heartbeat') {
      add('The server, its network or the agent stopped.', 'low', cite(context, 'alerts', 'server'));
      steps.push({
        step: 'Check the server in the control panel of its provider',
        why: 'InfraPilot cannot see it from here.',
      });
    } else if (alert.type === 'log_error_rate') {
      add(`Errors increased: ${alert.title}.`, 'low', cite(context, 'alerts', 'logs'));
    }
  }
  const first = hypotheses[0]?.statement ?? 'No known failure pattern matches the evidence.';
  return {
    headline: alerts[0]?.title ?? 'Incident without alerts',
    impact: alerts.some((a) => a.type === 'check_failed')
      ? 'At least one monitored endpoint does not answer correctly.'
      : 'The evidence does not show whether users are affected.',
    root_cause_summary: first,
    confidence: hypotheses[0]?.confidence ?? 'low',
    hypotheses: hypotheses.slice(0, 4),
    diagnostic_steps: steps.slice(0, 5),
    proposed_actions: actions,
    missing_data: ['This analysis was made by fixed rules without a language model.'],
    injection_suspected: false,
    injection_note: null,
  };
}

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

function overviewReport(context: Context): AiReport {
  const lines = context.evidence.flatMap((e) => e.text.split('\n').map((line) => ({ line, id: e.id })));
  const isOver = (line: string) => !line.endsWith('still open');
  const now = lines.filter(
    ({ line }) =>
      line.startsWith('BAD ') ||
      line.includes('would be full') ||
      (line.includes('[critical]') && !isOver(line)),
  );
  const past = lines.filter(({ line }) => line.includes('[critical]') && isOver(line));
  const readable = (line: string) =>
    line.replace(/^BAD /, '').replace(/^#(\d+) (\S+ \S+) \[critical\] /, 'Incident #$1, $2 UTC: ');
  let headline = 'No problems found in the collected data';
  if (now.length > 0) headline = `${count(now.length, 'problem')} right now`;
  else if (past.length > 0) {
    headline = `Nothing is wrong now, ${count(past.length, 'critical incident')} in this period`;
  }
  return {
    headline,
    impact:
      now.length + past.length > 0
        ? 'The evidence does not show whether users were affected.'
        : 'Nothing in the collected data points to an effect on users.',
    root_cause_summary:
      now.length > 0
        ? 'The findings are listed as they were measured, without an explanation.'
        : 'Services, checks and backups look normal at the moment.',
    confidence: 'medium',
    hypotheses: [...now, ...past].slice(0, 4).map(({ line, id }) => ({
      statement: readable(line),
      confidence: 'medium',
      evidence_ids: [id],
      counter_evidence: null,
    })),
    diagnostic_steps: [],
    proposed_actions: [],
    missing_data: ['This summary was made by fixed rules without a language model.'],
    injection_suspected: false,
    injection_note: null,
  };
}
