'use client';

import {
  METRIC_NAMES,
  type MetricName,
  metricDefinition,
  type RuleDto,
  type RuleSpec,
  type RuleType,
  type ServerSummary,
} from '@infrapilot/contracts';
import { useState } from 'react';
import { api, useApi, useSend } from '@/lib/api';
import { describeRule, type FieldKind, RULE_FIELDS, RULE_TEMPLATES, RULE_TYPES } from '@/lib/rules';
import { Dialog, Field, Form } from './ui';

export function RuleDialog({ rule, onClose }: { rule: RuleDto | 'new' | null; onClose: () => void }) {
  return (
    <Dialog title={rule === 'new' ? 'Add a rule' : 'Edit the rule'} open={rule !== null} onClose={onClose}>
      {rule && <RuleForm rule={rule === 'new' ? null : rule} onClose={onClose} />}
    </Dialog>
  );
}

const CHOICES: Partial<Record<FieldKind, [string, string][]>> = {
  severity: [
    ['critical', 'Critical'],
    ['warning', 'Warning'],
    ['info', 'Info'],
  ],
  op: [
    ['above', 'above the limit'],
    ['below', 'below the limit'],
  ],
  direction: [
    ['up', 'higher than usual'],
    ['down', 'lower than usual'],
    ['both', 'either way'],
  ],
  metric: METRIC_NAMES.map((name): [string, string] => [name, metricDefinition(name).title]),
};
const UNIT = {
  percent: '%',
  bytes: 'bytes',
  bytes_per_second: 'bytes per second',
  per_second: 'per second',
  seconds: 'seconds',
  ms: 'milliseconds',
  days: 'days',
  count: '',
} as const;

function RuleForm({ rule, onClose }: { rule: RuleDto | null; onClose: () => void }) {
  const { data: servers } = useApi<ServerSummary[]>('/servers');
  const [name, setName] = useState(rule?.name ?? '');
  const [serverId, setServer] = useState(rule?.serverId ?? '');
  const [spec, setSpec] = useState<RuleSpec>(rule?.spec ?? RULE_TEMPLATES.metric_threshold);
  const values = spec as unknown as Record<string, unknown>;
  const set = (key: string, value: unknown) => {
    const { [key]: _, ...rest } = values;
    setSpec((value === undefined ? rest : { ...rest, [key]: value }) as unknown as RuleSpec);
  };
  const save = useSend(
    () =>
      api(rule ? `/rules/${rule.id}` : '/rules', {
        method: rule ? 'PUT' : 'POST',
        body: { name, enabled: rule?.enabled ?? true, serverId: serverId || null, spec },
      }),
    onClose,
  );
  const unit = 'metric' in spec ? UNIT[metricDefinition(spec.metric as MetricName).unit] : '';
  const measured = ['warning', 'critical', 'clear', 'minDelta'];

  return (
    <Form
      submit="Save"
      busy={save.isPending}
      error={save.error}
      onSubmit={() => save.mutate()}
      onCancel={onClose}
    >
      <Field label="Name">
        <input
          className="control"
          required
          maxLength={120}
          autoComplete="off"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </Field>
      {!rule && (
        <Field label="Fires when">
          <select
            className="control"
            value={spec.type}
            onChange={(e) => setSpec(RULE_TEMPLATES[e.target.value as RuleType])}
          >
            {Object.entries(RULE_TYPES).map(([type, label]) => (
              <option key={type} value={type}>
                {label}
              </option>
            ))}
          </select>
        </Field>
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        {Object.keys(RULE_TEMPLATES[spec.type])
          .filter((key) => key !== 'type')
          .map((key) => {
            const { label, kind, hint } = RULE_FIELDS[key]!;
            const choices = CHOICES[kind];
            const value = values[key];
            return (
              <Field
                key={key}
                label={measured.includes(key) && unit ? `${label}, ${unit}` : label}
                hint={hint}
                className={kind === 'metric' ? 'sm:col-span-2' : undefined}
              >
                {choices ? (
                  <select
                    className="control"
                    value={String(value)}
                    onChange={(e) => set(key, e.target.value)}
                  >
                    {choices.map(([option, text]) => (
                      <option key={option} value={option}>
                        {text}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    className="control"
                    type="number"
                    step="any"
                    min={0}
                    required={kind !== 'optional'}
                    value={value === null || value === undefined ? '' : String(value)}
                    onChange={(e) => set(key, e.target.value === '' ? null : Number(e.target.value))}
                  />
                )}
              </Field>
            );
          })}
        {spec.type !== 'heartbeat' && (
          <Field label="Only for" hint="A disk, container or check; empty for all">
            <input
              className="control"
              maxLength={200}
              autoComplete="off"
              value={(values.subject as string | undefined) ?? ''}
              onChange={(e) => set('subject', e.target.value || undefined)}
            />
          </Field>
        )}
        <Field label="Server">
          <select className="control" value={serverId} onChange={(e) => setServer(e.target.value)}>
            <option value="">Every server</option>
            {servers?.map((server) => (
              <option key={server.id} value={server.id}>
                {server.name}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <p className="rounded-lg bg-raised px-3 py-2">{describeRule(spec)}</p>
    </Form>
  );
}
