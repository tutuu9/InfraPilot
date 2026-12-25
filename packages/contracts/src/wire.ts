import { z } from 'zod';

/** Messages exchanged with the Rust agent. Mirrors `crates/protocol/src/types.rs`. */

export const SIGNED_CONTENT_TYPE = 'application/vnd.infrapilot+gzip';

const text = (max: number) => z.string().max(max);
const id = text(128).min(1);
const millis = z.number().int().nonnegative();

export const HostInfo = z.object({
  hostname: text(255),
  os: text(255),
  kernel: text(255),
  arch: text(32),
  cpuCount: z.number().int().nonnegative(),
  memoryBytes: z.number().nonnegative(),
  bootTime: millis,
});
export type HostInfo = z.infer<typeof HostInfo>;

export const Metric = z.object({
  n: text(64),
  l: z.record(text(32), text(200)).optional(),
  v: z.number(),
});

export const ACTION_VERBS = ['restart', 'start', 'stop'] as const;
export type ActionVerb = (typeof ACTION_VERBS)[number];

export const ContainerStatus = z.object({
  name: id,
  id: text(64),
  image: text(512),
  project: text(128).nullish(),
  service: text(128).nullish(),
  state: text(32),
  health: text(32).nullish(),
  restartCount: z.number().int().nonnegative(),
  /** Expected to run all the time, unlike a one-off job. */
  longRunning: z.boolean().default(false),
  exitCode: z.number().int().nullish(),
  oomKilled: z.boolean(),
  startedAt: text(64).nullish(),
  finishedAt: text(64).nullish(),
  actions: z.array(z.enum(ACTION_VERBS)).default([]),
});
export type ContainerStatus = z.infer<typeof ContainerStatus>;

export const UnitStatus = z.object({
  name: id,
  activeState: text(32),
  subState: text(32),
  restarts: z.number().int().nonnegative(),
});
export type UnitStatus = z.infer<typeof UnitStatus>;

export const TlsInfo = z.object({
  notAfter: z.number().int(),
  daysLeft: z.number(),
  issuer: text(512),
  subject: text(512),
  trusted: z.boolean(),
});
export type TlsInfo = z.infer<typeof TlsInfo>;

export const CheckResult = z.object({
  id,
  kind: z.enum(['http', 'tcp', 'tls', 'postgres']),
  target: text(512),
  service: text(128).nullish(),
  ts: millis,
  ok: z.boolean(),
  latencyMs: z.number().nonnegative().nullish(),
  message: text(1024),
  statusCode: z.number().int().nullish(),
  tls: TlsInfo.nullish(),
});
export type CheckResult = z.infer<typeof CheckResult>;

export const BackupStatus = z.object({
  id,
  ts: millis,
  ok: z.boolean(),
  lastAt: z.number().int().nullish(),
  sizeBytes: z.number().nonnegative().nullish(),
  maxAgeSeconds: z.number().nonnegative(),
  message: text(1024),
});
export type BackupStatus = z.infer<typeof BackupStatus>;

export const LOG_LEVELS = ['debug', 'info', 'warn', 'error', 'fatal'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export const LogEntry = z.object({
  ts: millis,
  source: id,
  service: text(128).nullish(),
  level: z.enum(LOG_LEVELS),
  message: text(8192),
  fingerprint: z.string().regex(/^[0-9a-f]{16}$/),
  count: z.number().int().positive(),
});
export type LogEntry = z.infer<typeof LogEntry>;

export const Tick = z.object({
  seq: z.number().int().positive(),
  ts: millis,
  host: HostInfo.nullish(),
  metrics: z.array(Metric).max(3000).default([]),
  containers: z.array(ContainerStatus).max(500).nullish(),
  units: z.array(UnitStatus).max(200).nullish(),
  checks: z.array(CheckResult).max(200).default([]),
  backups: z.array(BackupStatus).max(100).default([]),
  logs: z.array(LogEntry).max(1000).default([]),
  warnings: z.array(text(1024)).max(100).default([]),
});
export type Tick = z.infer<typeof Tick>;

export const Capabilities = z.object({
  diagnostics: z.array(text(64)).max(32),
  imagePrune: z.boolean(),
});
export type Capabilities = z.infer<typeof Capabilities>;

export const Batch = z.object({
  v: z.literal(1),
  epoch: z.uuid(),
  agentVersion: text(64),
  /** Seconds between ticks, so the control plane knows when silence is unusual. */
  intervalSeconds: z.number().int().min(1).max(3600),
  capabilities: Capabilities,
  ticks: z.array(Tick).min(1).max(40),
});
export type Batch = z.infer<typeof Batch>;

export const EnrollRequest = z.object({
  token: text(128).min(1),
  publicKey: z.string().regex(/^[A-Za-z0-9+/]{43}=$/, 'expected 32 bytes of base64'),
  agentVersion: text(64),
  hostname: text(255),
});
export type EnrollRequest = z.infer<typeof EnrollRequest>;

export interface EnrollResponse {
  agentId: string;
  serverId: string;
  commandPublicKey: string;
  serverTime: number;
}

export interface IngestResponse {
  accepted: number;
  skipped: number;
  lastSeq: number;
  serverTime: number;
}

export interface SignedCommand {
  payload: string;
  signature: string;
}

export interface Command {
  v: 1;
  id: string;
  kind: 'diagnostic' | 'action';
  name: string;
  params: unknown;
  issuedAt: number;
  expiresAt: number;
}

export const CommandResult = z.object({
  ok: z.boolean(),
  error: z.object({ code: text(64), message: text(4096) }).nullish(),
  data: z.unknown().optional(),
  startedAt: millis,
  finishedAt: millis,
});
export type CommandResult = z.infer<typeof CommandResult>;
