import { z } from 'zod';
import { ACTION_VERBS } from './wire.js';

/** Everything an agent can be asked to do. There is no generic command. */

const containerName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/, 'not a container name');
const localId = z.string().min(1).max(128);

export const DIAGNOSTICS = {
  top_processes: z.strictObject({
    sort: z.enum(['cpu', 'memory']).default('cpu'),
    limit: z.number().int().min(1).max(20).default(10),
  }),
  filesystem_usage: z.strictObject({}),
  directory_sizes: z.strictObject({ directory: localId }),
  container_state: z.strictObject({ container: containerName }),
  container_logs: z.strictObject({
    container: containerName,
    lines: z.number().int().min(1).max(200).default(100),
  }),
  run_check: z.strictObject({ check: localId }),
  socket_states: z.strictObject({}),
} as const;

export type DiagnosticName = keyof typeof DIAGNOSTICS;
export const DIAGNOSTIC_NAMES = Object.keys(DIAGNOSTICS) as DiagnosticName[];

export const DiagnosticRequest = z.object({
  name: z.enum(DIAGNOSTIC_NAMES as [DiagnosticName, ...DiagnosticName[]]),
  params: z.record(z.string(), z.unknown()).default({}),
});

export const ContainerActionParams = z.strictObject({
  container: containerName,
  expectedId: z.string().regex(/^[0-9a-f]{12,64}$/),
  expectedState: z.string().min(1).max(32),
});
export type ContainerActionParams = z.infer<typeof ContainerActionParams>;

export const ImagePruneParams = z.strictObject({
  imageIds: z
    .array(z.string().regex(/^sha256:[0-9a-f]{64}$/))
    .min(1)
    .max(100),
});
export type ImagePruneParams = z.infer<typeof ImagePruneParams>;

export const ACTION_KINDS = [
  'container_restart',
  'container_start',
  'container_stop',
  'image_prune',
] as const;
export type ActionKind = (typeof ACTION_KINDS)[number];

export function verbOf(kind: ActionKind): (typeof ACTION_VERBS)[number] | null {
  return ACTION_VERBS.find((verb) => kind === `container_${verb}`) ?? null;
}

/** What a person or the assistant may propose. The server fills in ids and states itself. */
export const ActionProposal = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.enum(['container_restart', 'container_start', 'container_stop']),
    container: containerName,
  }),
  z.strictObject({ kind: z.literal('image_prune'), imageIds: ImagePruneParams.shape.imageIds }),
]);
export type ActionProposal = z.infer<typeof ActionProposal>;

export interface UnusedImage {
  id: string;
  tags: string[];
  sizeBytes: number;
  created: number;
}
