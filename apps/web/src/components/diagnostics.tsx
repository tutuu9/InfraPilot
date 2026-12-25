'use client';

import {
  type DiagnosticName,
  type DiagnosticResponse,
  formatValue,
  type ServerDetail,
  type WatchedDto,
} from '@infrapilot/contracts';
import { Play } from 'lucide-react';
import { useState } from 'react';
import { api, useApi, useSend } from '@/lib/api';
import { formatFull, formatPrecise } from '@/lib/format';
import { Card, cx, Field, Form, Notice } from './ui';

const ABOUT: Record<DiagnosticName, { title: string; about: string }> = {
  top_processes: { title: 'Busiest processes', about: 'Names and usage only. Command lines are never read.' },
  filesystem_usage: { title: 'Disk space and inodes', about: 'Every disk from the agent configuration.' },
  directory_sizes: {
    title: 'Largest entries of a directory',
    about: 'Only directories the agent configuration lists.',
  },
  container_state: { title: 'State of a container', about: 'Asked from Docker right now.' },
  container_logs: { title: 'Last lines of a container log', about: 'Secrets are masked on the server.' },
  run_check: { title: 'Run a check now', about: 'One of the checks from the agent configuration.' },
  socket_states: { title: 'Network connections by state', about: 'Counts only, no addresses.' },
};

/** The same read-only questions the assistant may ask. There is no free-form command. */
export function Diagnostics({ server }: { server: ServerDetail }) {
  const offered = (server.agent?.capabilities.diagnostics ?? []).filter(
    (name): name is DiagnosticName => name in ABOUT,
  );
  const { data: watched } = useApi<WatchedDto>(`/servers/${server.id}/services`);
  const [name, setName] = useState<DiagnosticName | undefined>(offered[0]);
  const [target, setTarget] = useState('');
  const run = useSend((body: { name: string; params: Record<string, unknown> }) =>
    api<DiagnosticResponse>(`/servers/${server.id}/diagnostics`, { method: 'POST', body }),
  );
  if (!name) {
    return <Notice tone="info" title="Diagnostics are switched off in the configuration of this agent" />;
  }
  const containers = watched?.services.filter((s) => s.kind === 'container').map((s) => s.name) ?? [];
  const field = {
    container_state: { key: 'container', label: 'Container', options: containers },
    container_logs: { key: 'container', label: 'Container', options: containers },
    run_check: { key: 'check', label: 'Check', options: watched?.checks.map((c) => c.id) ?? [] },
    directory_sizes: { key: 'directory', label: 'Directory id', options: null },
  }[name as string];
  const value = field?.options && !field.options.includes(target) ? (field.options[0] ?? '') : target;

  return (
    <div className="grid gap-5 lg:grid-cols-[22rem_1fr] lg:items-start">
      <Card>
        <Form
          submit="Run"
          busy={run.isPending}
          error={run.error}
          onSubmit={() => run.mutate({ name, params: field ? { [field.key]: value } : {} })}
        >
          <Field label="Question" hint={ABOUT[name].about}>
            <select
              className="control"
              value={name}
              onChange={(e) => {
                setName(e.target.value as DiagnosticName);
                run.reset();
              }}
            >
              {offered.map((option) => (
                <option key={option} value={option}>
                  {ABOUT[option].title}
                </option>
              ))}
            </select>
          </Field>
          {field && (
            <Field
              label={field.label}
              hint={field.options ? undefined : 'An id from [diagnostics] in agent.toml'}
            >
              {field.options ? (
                <select className="control" value={value} onChange={(e) => setTarget(e.target.value)}>
                  {field.options.map((option) => (
                    <option key={option}>{option}</option>
                  ))}
                </select>
              ) : (
                <input
                  className="control"
                  required
                  value={target}
                  onChange={(e) => setTarget(e.target.value)}
                />
              )}
            </Field>
          )}
          <p className="text-muted">Read-only. Every run is written to the audit log.</p>
        </Form>
      </Card>
      <Card title="Answer" aside={run.data && <span>{run.data.durationMs} ms</span>}>
        {!run.data ? (
          <p className="flex items-center gap-2 text-muted">
            <Play aria-hidden className="size-4" />
            Choose a question and run it.
          </p>
        ) : run.data.ok ? (
          <Answer data={run.data.data} />
        ) : (
          <Notice tone="warning" title={run.data.error?.message ?? 'The agent refused'} />
        )}
      </Card>
    </div>
  );
}

const LABELS: Record<string, string> = {
  ts: 'Time',
  pid: 'PID',
  cpuPercent: 'CPU',
  oomKilled: 'Out of memory',
};
/** "memoryBytes" becomes "Memory": the values carry their own unit. */
const label = (key: string) =>
  LABELS[key] ??
  key
    .replace(/(?<=.)(Bytes|Ms)$/, '')
    .replace(/Percent$/, ' %')
    .replace(/([A-Z])/g, ' $1')
    .replaceAll('_', ' ')
    .toLowerCase()
    .replace(/^./, (c) => c.toUpperCase());

function text(key: string, value: unknown): string {
  if (value === null || value === undefined) return '–';
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (typeof value === 'number') {
    if (key === 'ts') return formatPrecise(value);
    if (/bytes$/i.test(key)) return formatValue(value, 'bytes');
    if (/percent$/i.test(key)) return formatValue(value, 'percent');
    if (/ms$/i.test(key)) return formatValue(value, 'ms');
    return String(value);
  }
  if (Array.isArray(value)) return value.length === 0 ? 'none' : value.map((v) => text(key, v)).join(', ');
  if (typeof value === 'object') return JSON.stringify(value);
  return /At$/.test(key) && !Number.isNaN(Date.parse(String(value)))
    ? formatFull(String(value))
    : String(value);
}

// Both are long random strings that only mean something to Docker and to the database.
const HIDDEN = new Set(['id', 'fingerprint']);
const keysOf = (row: Record<string, unknown>) =>
  Object.keys(row)
    .filter((key) => !HIDDEN.has(key))
    .toSorted((a, b) => Number(a === 'count') - Number(b === 'count'));

/** Lifts `{usage: {freeBytes}}` to `{freeBytes}`, so that every value gets its own column. */
const flat = (row: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(row).flatMap(([key, value]) =>
      value && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value) : [[key, value]],
    ),
  );
const isRow = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function Answer({ data }: { data: unknown }) {
  if (Array.isArray(data) && data.every(isRow)) {
    if (data.length === 0) return <p className="text-muted">Nothing found.</p>;
    const rows = data.map(flat);
    const columns = keysOf(rows[0]!);
    const amounts = new Set(
      columns.filter((key) => key !== 'pid' && key !== 'ts' && typeof rows[0]![key] === 'number'),
    );
    return (
      <div className="-mx-4 max-h-[32rem] overflow-auto">
        <table className="grid-table">
          <thead className="sticky top-0 bg-surface">
            <tr>
              {columns.map((key) => (
                <th key={key} scope="col" className={amounts.has(key) ? 'num' : undefined}>
                  {label(key)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: an answer never changes
              <tr key={i}>
                {columns.map((key) => (
                  <td
                    key={key}
                    className={
                      key === 'message'
                        ? 'min-w-80 font-mono text-xs break-words'
                        : cx('whitespace-nowrap', amounts.has(key) && 'num')
                    }
                  >
                    {text(key, row[key])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
  if (!isRow(data)) return <p className="break-words">{text('', data)}</p>;
  const { entries, ...rest } = data;
  return (
    <div className="space-y-3">
      <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1">
        {keysOf(rest).map((key) => (
          <div key={key} className="contents">
            <dt className="text-muted">{label(key)}</dt>
            <dd className="break-all">{text(key, rest[key])}</dd>
          </div>
        ))}
      </dl>
      {Array.isArray(entries) && <Answer data={entries} />}
    </div>
  );
}
