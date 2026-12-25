import { z } from 'zod';
import type { AiProviderName, AiReport, AiUsage } from './ai.js';
import type { ActionKind, ActionProposal } from './commands.js';
import { DiagnosticRequest } from './commands.js';
import type { MetricName } from './metrics.js';
import { ROLES, type Role } from './roles.js';
import type { RuleSpec, Severity } from './rules.js';
import type { ActionVerb, Capabilities, HostInfo, LogLevel, TlsInfo } from './wire.js';

/** Requests are validated with Zod, responses are plain types. Timestamps are ISO strings. */

const password = z.string().min(12, 'use at least 12 characters').max(256);
const email = z
  .email()
  .max(254)
  .transform((value) => value.toLowerCase());
const name = z.string().trim().min(1).max(120);

// ---- accounts

export const LoginRequest = z.strictObject({ email, password: z.string().min(1).max(256) });
export const ChangePasswordRequest = z.strictObject({
  currentPassword: z.string().min(1).max(256),
  newPassword: password,
});
export const CreateUserRequest = z.strictObject({
  email,
  name,
  password,
  role: z.enum(ROLES),
  allServers: z.boolean().default(false),
  serverIds: z.array(z.uuid()).max(500).default([]),
});
export const UpdateUserRequest = z.strictObject({
  name: name.optional(),
  role: z.enum(ROLES).optional(),
  disabled: z.boolean().optional(),
  allServers: z.boolean().optional(),
  serverIds: z.array(z.uuid()).max(500).optional(),
  password: password.optional(),
});

export interface CurrentUser {
  id: string;
  email: string;
  name: string;
  role: Role;
  allServers: boolean;
}
export interface UserDto extends CurrentUser {
  serverIds: string[];
  disabled: boolean;
  createdAt: string;
  lastLoginAt: string | null;
}

// ---- servers

export const CreateServerRequest = z.strictObject({
  name,
  description: z.string().trim().max(500).default(''),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
  localLlmOnly: z.boolean().default(false),
});
export const UpdateServerRequest = z.strictObject({
  name: name.optional(),
  description: z.string().trim().max(500).optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  localLlmOnly: z.boolean().optional(),
});

export type ServerStatus = 'pending' | 'online' | 'offline';

export interface ServerSummary {
  id: string;
  name: string;
  description: string;
  tags: string[];
  status: ServerStatus;
  localLlmOnly: boolean;
  lastSeenAt: string | null;
  createdAt: string;
  cpuPercent: number | null;
  memPercent: number | null;
  /** The fullest file system. */
  diskPercent: number | null;
  services: { total: number; unhealthy: number };
  openIncidents: number;
  worstSeverity: Severity | null;
}

export interface ServerDetail extends ServerSummary {
  host: HostInfo | null;
  agent: {
    version: string;
    capabilities: Capabilities;
    enrolledAt: string;
    lastSeenAt: string | null;
    bufferedTicks: number | null;
    droppedTicks: number | null;
    warnings: string[];
  } | null;
}

export interface EnrollmentDto {
  token: string;
  expiresAt: string;
}

export interface ServiceDto {
  serverId: string;
  serverName: string;
  kind: 'container' | 'unit';
  name: string;
  project: string | null;
  service: string | null;
  image: string | null;
  state: string;
  health: string | null;
  healthy: boolean;
  restartCount: number;
  exitCode: number | null;
  oomKilled: boolean;
  containerId: string | null;
  actions: ActionVerb[];
  since: string;
  lastSeenAt: string;
  cpuPercent: number | null;
  memBytes: number | null;
}

export interface CheckDto {
  serverId: string;
  serverName: string;
  id: string;
  kind: 'http' | 'tcp' | 'tls' | 'postgres';
  target: string;
  service: string | null;
  ok: boolean;
  latencyMs: number | null;
  message: string;
  statusCode: number | null;
  tls: TlsInfo | null;
  consecutiveFailures: number;
  since: string;
  checkedAt: string;
}

export interface BackupDto {
  serverId: string;
  serverName: string;
  id: string;
  ok: boolean;
  lastAt: string | null;
  sizeBytes: number | null;
  maxAgeSeconds: number;
  message: string;
  checkedAt: string;
}

/** Everything an agent watches on one server, or on all of them. */
export interface WatchedDto {
  services: ServiceDto[];
  checks: CheckDto[];
  backups: BackupDto[];
}

export const MetricsQuery = z.object({
  names: z
    .string()
    .max(1000)
    .transform((value) => value.split(',')),
  from: z.coerce.date(),
  to: z.coerce.date(),
  points: z.coerce.number().int().min(10).max(1000).default(240),
  subject: z.string().max(200).optional(),
});

export interface MetricsResponse {
  stepSeconds: number;
  resolution: 'raw' | '5m' | '1h';
  /** Bucket starts, Unix seconds. Every series has one value per bucket, null where nothing was recorded. */
  ts: number[];
  series: { name: MetricName; subject: string | null; avg: (number | null)[]; max: (number | null)[] }[];
}

export const LogsQuery = z.object({
  q: z.string().max(200).optional(),
  level: z.enum(['debug', 'info', 'warn', 'error', 'fatal']).optional(),
  source: z.string().max(128).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});

export interface LogDto {
  id: string;
  ts: string;
  source: string;
  service: string | null;
  level: LogLevel;
  message: string;
  count: number;
}

export interface EventDto {
  id: string;
  serverId: string;
  serverName: string;
  ts: string;
  kind: string;
  subject: string;
  message: string;
}

// ---- alerts and incidents

export type IncidentStatus = 'open' | 'acknowledged' | 'resolved';

export interface AlertDto {
  id: string;
  ruleId: string | null;
  ruleName: string;
  type: RuleSpec['type'];
  serverId: string;
  serverName: string;
  subject: string;
  severity: Severity;
  title: string;
  summary: string;
  status: 'firing' | 'resolved';
  silenced: boolean;
  openedAt: string;
  resolvedAt: string | null;
  incidentId: string | null;
}

export interface IncidentSummary {
  id: string;
  number: number;
  serverId: string;
  serverName: string;
  title: string;
  severity: Severity;
  status: IncidentStatus;
  category: 'operational' | 'maintenance';
  openedAt: string;
  acknowledgedAt: string | null;
  acknowledgedBy: string | null;
  resolvedAt: string | null;
  alertCount: number;
  firingCount: number;
  investigation: { id: string; status: InvestigationStatus; headline: string | null } | null;
}

export interface TimelineEntry {
  id: string;
  ts: string;
  kind: string;
  message: string;
  actor: string | null;
}

export interface IncidentDetail extends IncidentSummary {
  alerts: AlertDto[];
  timeline: TimelineEntry[];
  investigations: InvestigationSummary[];
  actions: ActionDto[];
}

export const NoteRequest = z.strictObject({ text: z.string().trim().min(1).max(4000) });

export const SilenceRequest = z.strictObject({
  serverId: z.uuid().nullable().default(null),
  ruleId: z.uuid().nullable().default(null),
  subject: z.string().trim().min(1).max(200).nullable().default(null),
  reason: z.string().trim().min(1).max(300),
  minutes: z.number().int().min(5).max(43_200),
});

export interface SilenceDto {
  id: string;
  serverId: string | null;
  serverName: string | null;
  ruleId: string | null;
  ruleName: string | null;
  subject: string | null;
  reason: string;
  startsAt: string;
  endsAt: string;
  createdBy: string | null;
}

export interface RuleDto {
  id: string;
  name: string;
  enabled: boolean;
  serverId: string | null;
  serverName: string | null;
  spec: RuleSpec;
  firingCount: number;
  updatedAt: string;
}

// ---- assistant

export type InvestigationStatus = 'queued' | 'running' | 'succeeded' | 'failed';
export type InvestigationKind = 'incident' | 'question' | 'daily' | 'weekly';

export const InvestigateRequest = z.strictObject({ provider: z.string().max(20).nullable().default(null) });
export const AskRequest = z.strictObject({
  serverId: z.uuid(),
  question: z.string().trim().min(5).max(1000),
  provider: z.string().max(20).nullable().default(null),
});
export const ReportRequest = z.strictObject({
  serverId: z.uuid(),
  period: z.enum(['daily', 'weekly']),
  provider: z.string().max(20).nullable().default(null),
});

export interface EvidenceItem {
  id: string;
  kind: string;
  title: string;
  /** Redacted text, exactly as shown to the model. */
  text: string;
  /** Logs and other text an attacker may control. */
  untrusted: boolean;
}

export interface InvestigationStep {
  index: number;
  thought: string;
  tools: { name: string; args: Record<string, unknown>; evidenceId: string | null; error: string | null }[];
  durationMs: number;
}

export interface ValidatedReport extends Omit<AiReport, 'hypotheses' | 'proposed_actions'> {
  hypotheses: (AiReport['hypotheses'][number] & { supported: boolean })[];
  proposed_actions: (AiReport['proposed_actions'][number] & {
    actionId: string | null;
    note: string | null;
  })[];
}

export interface InvestigationSummary {
  id: string;
  kind: InvestigationKind;
  serverId: string;
  serverName: string;
  incidentId: string | null;
  question: string | null;
  status: InvestigationStatus;
  trigger: 'auto' | 'manual' | 'schedule';
  provider: AiProviderName;
  model: string | null;
  headline: string | null;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface InvestigationDetail extends InvestigationSummary {
  evidence: EvidenceItem[];
  steps: InvestigationStep[];
  report: ValidatedReport | null;
  usage: AiUsage | null;
}

export interface AiStatus {
  enabled: boolean;
  defaultProvider: AiProviderName | null;
  providers: { name: AiProviderName; label: string; cloud: boolean }[];
  usedToday: number;
  dailyLimit: number;
}

// ---- actions

export type ActionStatus =
  'proposed' | 'approved' | 'running' | 'succeeded' | 'failed' | 'rejected' | 'expired';

export const ProposeActionRequest = z.strictObject({
  serverId: z.uuid(),
  incidentId: z.uuid().nullable().default(null),
  action: z.unknown().transform((value) => value as ActionProposal),
  reason: z.string().trim().min(1).max(500),
});
export const ApproveActionRequest = z.strictObject({
  password: z.string().min(1).max(256),
  /** Hash of the exact parameters shown to the approver. */
  paramsHash: z.string().regex(/^[0-9a-f]{64}$/),
});

export interface ActionDto {
  id: string;
  serverId: string;
  serverName: string;
  incidentId: string | null;
  kind: ActionKind;
  /** Written by the server from typed parameters. */
  summary: string;
  details: string[];
  reason: string;
  origin: 'assistant' | 'user';
  proposedBy: string | null;
  status: ActionStatus;
  paramsHash: string;
  createdAt: string;
  expiresAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
  finishedAt: string | null;
  outcome: string | null;
}

export const RunDiagnosticRequest = DiagnosticRequest;
export interface DiagnosticResponse {
  ok: boolean;
  data: unknown;
  error: { code: string; message: string } | null;
  durationMs: number;
}

// ---- overview, audit, system

export interface Overview {
  servers: { total: number; online: number; offline: number; pending: number };
  incidents: { open: number; critical: number };
  services: { total: number; unhealthy: number };
  checks: { total: number; failing: number };
  backups: { total: number; stale: number };
  pendingActions: number;
}

export interface AuditDto {
  id: string;
  ts: string;
  actor: string;
  action: string;
  target: string;
  /** The server an entry is about, when there is one. */
  serverName: string | null;
  ip: string | null;
  data: Record<string, unknown>;
}

export interface SystemStatus {
  version: string;
  queues: { name: string; waiting: number; active: number; delayed: number; failed: number }[];
  workerSeenAt: string | null;
  notifications: {
    channel: string;
    configured: boolean;
    pending: number;
    failed: number;
    lastError: string | null;
  };
  deadman: boolean;
  retentionDays: { raw: number; fiveMinute: number; hourly: number; logs: number };
  databaseBytes: number;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface ApiError {
  code: string;
  message: string;
  issues?: { path: string; message: string }[];
}
