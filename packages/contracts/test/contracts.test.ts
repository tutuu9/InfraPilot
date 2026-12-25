import { expect, test } from 'vitest';
import signature from '../fixtures/signature.json' with { type: 'json' };
import {
  ActionProposal,
  aiTurnJsonSchema,
  canManageRole,
  DEFAULT_RULES,
  DIAGNOSTICS,
  RuleSpec,
} from '../src/index.js';
import {
  commandCanonical,
  privateKeyFromSeed,
  publicKeyBase64,
  publicKeyFromBase64,
  requestCanonical,
  signMessage,
  verifyMessage,
} from '../src/node.js';

const key = privateKeyFromSeed(Buffer.from(signature.seedHex, 'hex'));

test('request signature matches Rust', () => {
  const { body, canonical, signature: expected, ...request } = signature.request;
  expect(publicKeyBase64(key)).toBe(signature.publicKey);
  const message = requestCanonical({ ...request, body: Buffer.from(body) });
  expect(message).toBe(canonical);
  expect(signMessage(message, key)).toBe(expected);
  expect(verifyMessage(message, expected, publicKeyFromBase64(signature.publicKey))).toBe(true);
  expect(verifyMessage(`${message}x`, expected, publicKeyFromBase64(signature.publicKey))).toBe(false);
});

test('command signature matches Rust', () => {
  const { agentId, payload, signature: expected } = signature.command;
  expect(signMessage(commandCanonical(agentId, payload), key)).toBe(expected);
});

test('commands reject unknown parameters and unsafe names', () => {
  expect(DIAGNOSTICS.top_processes.safeParse({ sort: 'cpu', shell: 'id' }).success).toBe(false);
  expect(DIAGNOSTICS.container_logs.safeParse({ container: '../etc' }).success).toBe(false);
  expect(ActionProposal.safeParse({ kind: 'container_restart', container: 'a;b' }).success).toBe(false);
  expect(ActionProposal.safeParse({ kind: 'exec', container: 'api' }).success).toBe(false);
  expect(ActionProposal.safeParse({ kind: 'image_prune', imageIds: [] }).success).toBe(false);
});

test('a threshold rule needs a threshold', () => {
  const rule = DEFAULT_RULES.find((r) => r.spec.type === 'metric_threshold')!.spec;
  expect(RuleSpec.safeParse(rule).success).toBe(true);
  expect(RuleSpec.safeParse({ ...rule, warning: null, critical: null }).success).toBe(false);
});

test('contradicting limits are rejected', () => {
  const spec = DEFAULT_RULES.find((r) => r.spec.type === 'metric_threshold')!.spec;
  const problem = (change: object) =>
    RuleSpec.safeParse({ ...spec, op: 'above', warning: 80, critical: 90, clear: null, ...change }).error
      ?.issues[0]?.path[0];
  expect(problem({})).toBeUndefined();
  expect(problem({ clear: 80 })).toBeUndefined();
  expect(problem({ warning: 97 })).toBe('critical');
  expect(problem({ clear: 85 })).toBe('clear');
  expect(problem({ warning: null, clear: 95 })).toBe('clear');
  expect(problem({ op: 'below', warning: 20, critical: 10, clear: 30 })).toBeUndefined();
  expect(problem({ op: 'below' })).toBe('critical');
  expect(problem({ op: 'below', warning: 20, critical: 10, clear: 15 })).toBe('clear');
  expect(RuleSpec.safeParse({ type: 'tls_expiry', warningDays: 3, criticalDays: 14 }).success).toBe(false);
});

test('nobody manages peers except owners', () => {
  expect(canManageRole('admin', 'admin')).toBe(false);
  expect(canManageRole('admin', 'operator')).toBe(true);
  expect(canManageRole('operator', 'viewer')).toBe(false);
  expect(canManageRole('owner', 'owner')).toBe(true);
});

/** OpenAI strict mode rejects a schema where a property is optional or an object is open. */
test('the assistant schema is strict everywhere', () => {
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) node.forEach(visit);
    if (Array.isArray(node) || !node || typeof node !== 'object') return;
    const schema = node as Record<string, unknown>;
    if (schema.type === 'object') {
      expect(schema.additionalProperties).toBe(false);
      expect(schema.required).toEqual(Object.keys(schema.properties as object));
    }
    Object.values(schema).forEach(visit);
  };
  visit(aiTurnJsonSchema());
});
