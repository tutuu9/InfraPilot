import { z } from 'zod';
import { METRIC_NAMES, type MetricName } from './metrics.js';

export const SEVERITIES = ['info', 'warning', 'critical'] as const;
export type Severity = (typeof SEVERITIES)[number];
export const severityRank = (severity: Severity) => SEVERITIES.indexOf(severity);

const metric = z.enum(METRIC_NAMES as [MetricName, ...MetricName[]]);
const seconds = z.number().int().min(0).max(86_400);
const severity = z.enum(SEVERITIES);
/** Restricts a rule to one mount, container, check and so on. */
const subject = z.string().min(1).max(200).optional();

export const RuleSpec = z
  .discriminatedUnion('type', [
    z.strictObject({
      type: z.literal('metric_threshold'),
      metric,
      op: z.enum(['above', 'below']),
      warning: z.number().nullable(),
      critical: z.number().nullable(),
      /** Value that counts as recovered; defaults to the lowest threshold. */
      clear: z.number().nullable().default(null),
      windowSeconds: z.number().int().min(15).max(3600).default(60),
      forSeconds: seconds,
      clearForSeconds: seconds,
      subject,
    }),
    z.strictObject({
      type: z.literal('metric_anomaly'),
      metric,
      direction: z.enum(['up', 'down', 'both']).default('both'),
      /** Robust z-score against the previous 24 hours. */
      sensitivity: z.number().min(3).max(50),
      /** Deviations smaller than this are ignored however unusual they are. */
      minDelta: z.number().nonnegative(),
      severity,
      forSeconds: seconds,
      clearForSeconds: seconds,
      subject,
    }),
    z.strictObject({
      type: z.literal('heartbeat'),
      severity,
      missingSeconds: z.number().int().min(30).max(3600),
    }),
    z.strictObject({
      type: z.literal('service_state'),
      severity,
      forSeconds: seconds,
      clearForSeconds: seconds,
      subject,
    }),
    z.strictObject({
      type: z.literal('restart_loop'),
      severity,
      restarts: z.number().int().min(1).max(100),
      windowSeconds: z.number().int().min(60).max(3600),
      subject,
    }),
    z.strictObject({
      type: z.literal('check_failed'),
      severity,
      failures: z.number().int().min(1).max(20),
      clearForSeconds: seconds,
      subject,
    }),
    z.strictObject({
      type: z.literal('tls_expiry'),
      warningDays: z.number().min(0).max(90),
      criticalDays: z.number().min(0).max(90),
      subject,
    }),
    z.strictObject({ type: z.literal('backup_stale'), severity, subject }),
    z.strictObject({
      type: z.literal('log_error_rate'),
      severity,
      count: z.number().int().min(1).max(100_000),
      windowSeconds: z.number().int().min(60).max(3600),
      clearForSeconds: seconds,
      subject,
    }),
  ])
  // Contradicting limits would make a rule fire, or stay silent, in a way nobody asked for.
  .superRefine((r, ctx) => {
    const reject = (field: string, message: string) =>
      ctx.addIssue({ code: 'custom', path: [field], message });
    if (r.type === 'tls_expiry' && r.criticalDays > r.warningDays) {
      reject('criticalDays', 'the critical limit must not come before the warning');
    }
    if (r.type !== 'metric_threshold') return;
    const first = r.warning ?? r.critical;
    if (first === null) return reject('warning', 'set a warning or a critical limit');
    const beyond = (a: number, b: number) => (r.op === 'above' ? a > b : a < b);
    if (r.warning !== null && r.critical !== null && !beyond(r.critical, r.warning)) {
      reject('critical', `the critical limit must be ${r.op} the warning limit`);
    }
    if (r.clear !== null && beyond(r.clear, first)) {
      reject('clear', `the recovery limit must not be ${r.op} the first limit`);
    }
  });
export type RuleSpec = z.infer<typeof RuleSpec>;
export type RuleType = RuleSpec['type'];
export type RuleOf<T extends RuleType> = Extract<RuleSpec, { type: T }>;

export const RuleInput = z.strictObject({
  name: z.string().trim().min(1).max(120),
  enabled: z.boolean().default(true),
  /** Null applies the rule to every server. */
  serverId: z.uuid().nullable().default(null),
  spec: RuleSpec,
});
export type RuleInput = z.infer<typeof RuleInput>;

/** Expiry and backup warnings are chores; they never join an outage incident. */
export function incidentCategory(type: RuleType): 'operational' | 'maintenance' {
  return type === 'tls_expiry' || type === 'backup_stale' ? 'maintenance' : 'operational';
}

const spec = (value: z.input<typeof RuleSpec>) => RuleSpec.parse(value);

export const DEFAULT_RULES: { name: string; spec: RuleSpec }[] = [
  {
    name: 'Server is not reporting',
    spec: spec({ type: 'heartbeat', severity: 'critical', missingSeconds: 60 }),
  },
  {
    name: 'High CPU usage',
    spec: spec({
      type: 'metric_threshold',
      metric: 'cpu.usage_percent',
      op: 'above',
      warning: 85,
      critical: 95,
      clear: 75,
      forSeconds: 300,
      clearForSeconds: 120,
    }),
  },
  {
    name: 'High memory usage',
    spec: spec({
      type: 'metric_threshold',
      metric: 'mem.used_percent',
      op: 'above',
      warning: 90,
      critical: 96,
      clear: 86,
      forSeconds: 300,
      clearForSeconds: 120,
    }),
  },
  {
    name: 'Disk is filling up',
    spec: spec({
      type: 'metric_threshold',
      metric: 'disk.used_percent',
      op: 'above',
      warning: 85,
      critical: 93,
      clear: 82,
      forSeconds: 60,
      clearForSeconds: 60,
    }),
  },
  {
    name: 'Inodes are running out',
    spec: spec({
      type: 'metric_threshold',
      metric: 'disk.inodes_used_percent',
      op: 'above',
      warning: 85,
      critical: 95,
      clear: 82,
      forSeconds: 60,
      clearForSeconds: 60,
    }),
  },
  {
    name: 'Container is close to its memory limit',
    spec: spec({
      type: 'metric_threshold',
      metric: 'container.mem_percent',
      op: 'above',
      warning: 90,
      critical: 97,
      clear: 85,
      forSeconds: 300,
      clearForSeconds: 120,
    }),
  },
  {
    name: 'Service is down or unhealthy',
    spec: spec({
      type: 'service_state',
      severity: 'critical',
      forSeconds: 30,
      clearForSeconds: 30,
    }),
  },
  {
    name: 'Service keeps restarting',
    spec: spec({ type: 'restart_loop', severity: 'critical', restarts: 3, windowSeconds: 600 }),
  },
  {
    name: 'Check is failing',
    spec: spec({ type: 'check_failed', severity: 'critical', failures: 2, clearForSeconds: 30 }),
  },
  { name: 'Certificate expires soon', spec: spec({ type: 'tls_expiry', warningDays: 14, criticalDays: 3 }) },
  { name: 'Backup is missing or stale', spec: spec({ type: 'backup_stale', severity: 'warning' }) },
  {
    name: 'Burst of log errors',
    spec: spec({
      type: 'log_error_rate',
      severity: 'warning',
      count: 30,
      windowSeconds: 300,
      clearForSeconds: 120,
    }),
  },
  {
    name: 'Unusual response time',
    spec: spec({
      type: 'metric_anomaly',
      metric: 'check.latency_ms',
      direction: 'up',
      sensitivity: 8,
      minDelta: 250,
      severity: 'warning',
      forSeconds: 120,
      clearForSeconds: 120,
    }),
  },
];
