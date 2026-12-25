import {
  formatDuration,
  formatValue,
  type MetricName,
  metricDefinition,
  type RuleOf,
  type RuleSpec,
  type RuleType,
} from '@infrapilot/contracts';

export const RULE_TYPES: Record<RuleType, string> = {
  metric_threshold: 'A metric crosses a limit',
  metric_anomaly: 'A metric behaves unusually',
  heartbeat: 'A server stops reporting',
  service_state: 'A service is down or unhealthy',
  restart_loop: 'A service keeps restarting',
  check_failed: 'A check fails',
  tls_expiry: 'A certificate is about to expire',
  backup_stale: 'A backup is too old or missing',
  log_error_rate: 'Many errors in a log',
};

/** What a new rule of each type starts with. */
export const RULE_TEMPLATES: { [T in RuleType]: RuleOf<T> } = {
  metric_threshold: {
    type: 'metric_threshold',
    metric: 'cpu.usage_percent',
    op: 'above',
    warning: 85,
    critical: 95,
    clear: 75,
    windowSeconds: 60,
    forSeconds: 300,
    clearForSeconds: 120,
  },
  metric_anomaly: {
    type: 'metric_anomaly',
    metric: 'check.latency_ms',
    direction: 'up',
    sensitivity: 8,
    minDelta: 200,
    severity: 'warning',
    forSeconds: 300,
    clearForSeconds: 300,
  },
  heartbeat: { type: 'heartbeat', severity: 'critical', missingSeconds: 60 },
  service_state: { type: 'service_state', severity: 'critical', forSeconds: 30, clearForSeconds: 30 },
  restart_loop: { type: 'restart_loop', severity: 'critical', restarts: 3, windowSeconds: 600 },
  check_failed: { type: 'check_failed', severity: 'critical', failures: 2, clearForSeconds: 30 },
  tls_expiry: { type: 'tls_expiry', warningDays: 14, criticalDays: 3 },
  backup_stale: { type: 'backup_stale', severity: 'warning' },
  log_error_rate: {
    type: 'log_error_rate',
    severity: 'warning',
    count: 50,
    windowSeconds: 300,
    clearForSeconds: 300,
  },
};

export type FieldKind =
  'metric' | 'severity' | 'op' | 'direction' | 'number' | 'optional' | 'seconds' | 'text';
export const RULE_FIELDS: Record<string, { label: string; kind: FieldKind; hint?: string }> = {
  metric: { label: 'Metric', kind: 'metric' },
  op: { label: 'Fires when the value is', kind: 'op' },
  warning: { label: 'Warning at', kind: 'optional', hint: 'Empty for none' },
  critical: { label: 'Critical at', kind: 'optional', hint: 'Empty for none' },
  clear: { label: 'Recovered at', kind: 'optional', hint: 'Empty means the lowest limit' },
  direction: { label: 'Direction', kind: 'direction' },
  sensitivity: { label: 'How unusual', kind: 'number', hint: '3 is sensitive, 10 is calm' },
  minDelta: { label: 'Ignore changes smaller than', kind: 'number', hint: 'In the unit of the metric' },
  severity: { label: 'Severity', kind: 'severity' },
  missingSeconds: { label: 'Seconds without a report', kind: 'seconds' },
  restarts: { label: 'Restarts', kind: 'number' },
  failures: { label: 'Failures in a row', kind: 'number' },
  count: { label: 'Errors', kind: 'number' },
  warningDays: { label: 'Warning, days before', kind: 'number' },
  criticalDays: { label: 'Critical, days before', kind: 'number' },
  windowSeconds: { label: 'Measured over, seconds', kind: 'seconds' },
  forSeconds: { label: 'Must last, seconds', kind: 'seconds' },
  clearForSeconds: { label: 'Must be fine again for, seconds', kind: 'seconds' },
};

const listed = (parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(', ');

/** One plain sentence about when a rule fires. */
export function describeRule(spec: RuleSpec): string {
  const only = 'subject' in spec && spec.subject ? `only ${spec.subject}` : null;
  const lasting = (seconds: number) => (seconds > 0 ? `for ${formatDuration(seconds)}` : null);
  switch (spec.type) {
    case 'metric_threshold': {
      const { title, unit } = metricDefinition(spec.metric as MetricName);
      const at = (value: number | null, name: string) =>
        value !== null && `${spec.op} ${formatValue(value, unit)} (${name})`;
      const limits = [at(spec.warning, 'warning'), at(spec.critical, 'critical')]
        .filter(Boolean)
        .join(' or ');
      return listed([`${title} ${limits}`, lasting(spec.forSeconds), only]);
    }
    case 'metric_anomaly': {
      const { title, unit } = metricDefinition(spec.metric as MetricName);
      const direction = { up: 'unusually high', down: 'unusually low', both: 'unusual' }[spec.direction];
      return listed([
        `${title} is ${direction} compared with the last 24 hours`,
        `by at least ${formatValue(spec.minDelta, unit)}`,
        lasting(spec.forSeconds),
        only,
      ]);
    }
    case 'heartbeat':
      return `No report for ${formatDuration(spec.missingSeconds)}, or three intervals if that is longer`;
    case 'service_state':
      return listed(['A container or unit is not running or unhealthy', lasting(spec.forSeconds), only]);
    case 'restart_loop':
      return listed([`${spec.restarts} restarts within ${formatDuration(spec.windowSeconds)}`, only]);
    case 'check_failed':
      return listed([`${spec.failures} failures in a row`, only]);
    case 'tls_expiry':
      return listed([`${spec.warningDays} days left (warning) or ${spec.criticalDays} (critical)`, only]);
    case 'backup_stale':
      return listed(['Older than the agent configuration allows, too small or missing', only]);
    case 'log_error_rate':
      return listed([`${spec.count} errors within ${formatDuration(spec.windowSeconds)}`, only]);
  }
}

export function ruleSeverity(spec: RuleSpec): 'critical' | 'warning' | 'info' {
  if ('severity' in spec) return spec.severity;
  if (spec.type === 'metric_threshold') return spec.critical !== null ? 'critical' : 'warning';
  return 'critical';
}
