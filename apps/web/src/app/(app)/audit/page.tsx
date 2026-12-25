'use client';

import type { AuditDto } from '@infrapilot/contracts';
import { useState } from 'react';
import { Button, Card, Empty, PageHeader, Pending } from '@/components/ui';
import { query } from '@/lib/api';
import { formatDay, formatFull, formatPrecise } from '@/lib/format';
import { usePages } from '@/lib/pages';

const KINDS = [
  ['', 'Everything'],
  ['action.', 'Actions on servers'],
  ['diagnostic.', 'Diagnostics'],
  ['ai.', 'Assistant'],
  ['auth.', 'Sign-ins and passwords'],
  ['user.', 'Users'],
  ['server.', 'Servers'],
  ['agent.', 'Agents'],
  ['rule.', 'Alert rules'],
  ['silence.', 'Muted notifications'],
  ['incident.', 'Incidents'],
] as const;

export default function AuditPage() {
  const [action, setAction] = useState('');
  const { items, error, hasNextPage, fetchNextPage, isFetchingNextPage } = usePages<AuditDto>(
    `/audit${query({ action })}`,
  );
  return (
    <>
      <PageHeader title="Audit log" lead="Who did what. Entries cannot be changed or deleted here." />
      <select
        className="control mb-4 w-auto"
        aria-label="Show"
        value={action}
        onChange={(e) => setAction(e.target.value)}
      >
        {KINDS.map(([value, label]) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </select>
      <Card flush>
        {!items ? (
          <Pending error={error} rows={6} />
        ) : items.length === 0 ? (
          <Empty title="No entries" />
        ) : (
          <table className="grid-table stack-table">
            <caption className="sr-only">Audit log</caption>
            <thead>
              <tr>
                <th scope="col">Time</th>
                <th scope="col">Who</th>
                <th scope="col">What</th>
                <th scope="col">Details</th>
              </tr>
            </thead>
            <tbody>
              {items.map((entry) => (
                <tr key={entry.id}>
                  <td className="whitespace-nowrap" title={formatFull(entry.ts)}>
                    {formatDay(entry.ts)} {formatPrecise(entry.ts)}
                  </td>
                  <td data-label="Who">
                    <span className="break-all">
                      {entry.actor}
                      {entry.ip && <span className="block text-muted">{entry.ip}</span>}
                    </span>
                  </td>
                  <td data-label="What">
                    <span className="font-mono text-xs">{entry.action}</span>
                  </td>
                  <td data-label="Details">
                    <Details entry={entry} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
      {hasNextPage && (
        <div className="mt-3 text-center">
          <Button busy={isFetchingNextPage} onClick={() => fetchNextPage()}>
            Older entries
          </Button>
        </div>
      )}
    </>
  );
}

const UUID = /^[\da-f]{8}-/;

/** "top_processes on demo-vps" instead of the id of a database row. */
function describe({ data, target, serverName }: AuditDto): string {
  const what =
    [data.summary, data.name, data.kind].find((value) => typeof value === 'string') ??
    (UUID.test(target) ? null : target);
  return [what, serverName !== what && serverName].filter(Boolean).join(', ') || target;
}

function Details({ entry }: { entry: AuditDto }) {
  const { summary: _, ...rest } = entry.data;
  const more = Object.keys(rest).length > 0;
  return (
    <div className="min-w-0">
      <p className="break-words">{describe(entry)}</p>
      {more && (
        <details>
          <summary className="text-muted">More</summary>
          <pre className="mt-1 max-h-60 overflow-auto rounded bg-raised p-2 font-mono text-xs break-all whitespace-pre-wrap">
            {JSON.stringify(rest, null, 2)}
          </pre>
        </details>
      )}
    </div>
  );
}
