'use client';

import { type AiStatus, formatValue, type SystemStatus } from '@infrapilot/contracts';
import type { ReactNode } from 'react';
import { Ago, Card, PageHeader, Pending, Status } from '@/components/ui';
import { useApi } from '@/lib/api';

const Row = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="flex flex-wrap justify-between gap-x-6 border-t border-line py-2 first:border-0">
    <dt className="text-muted">{label}</dt>
    <dd className="min-w-0 break-words">{children}</dd>
  </div>
);

export default function SystemPage() {
  const { data, error } = useApi<SystemStatus>('/system');
  const { data: ai } = useApi<AiStatus>('/ai/status');
  if (!data) {
    return (
      <>
        <PageHeader title="System" />
        <Pending error={error} />
      </>
    );
  }
  // The worker reports once a minute.
  const alive = data.workerSeenAt !== null && Date.now() - Date.parse(data.workerSeenAt) < 150_000;
  const { notifications: sending, retentionDays: keep } = data;
  return (
    <>
      <PageHeader title="System" lead={`InfraPilot ${data.version}`} />
      <div className="grid gap-5 lg:grid-cols-2 lg:items-start">
        <Card title="Background worker">
          <dl>
            <Row label="State">
              {alive ? (
                <Status tone="good">Working</Status>
              ) : (
                <Status tone="critical">Not running, alerts are not evaluated</Status>
              )}
            </Row>
            <Row label="Last sign of life">
              {data.workerSeenAt ? <Ago at={data.workerSeenAt} /> : 'never'}
            </Row>
            <Row label="Dead man's switch">
              {data.deadman ? (
                <Status tone="good">On</Status>
              ) : (
                <Status tone="warning">Off, nobody notices when InfraPilot itself is down</Status>
              )}
            </Row>
          </dl>
        </Card>
        <Card title="Notifications">
          <dl>
            <Row label="Telegram">
              {sending.configured ? (
                <Status tone="good">Set up</Status>
              ) : (
                <Status tone="warning">Not set up, alerts only show here</Status>
              )}
            </Row>
            <Row label="Waiting to be sent">{sending.pending}</Row>
            <Row label="Given up today">{sending.failed}</Row>
            {sending.lastError && <Row label="Last error">{sending.lastError}</Row>}
          </dl>
        </Card>
        <Card title="Queues" flush>
          <table className="grid-table stack-table">
            <caption className="sr-only">Queues</caption>
            <thead>
              <tr>
                <th scope="col">Queue</th>
                <th scope="col" className="num">
                  Waiting
                </th>
                <th scope="col" className="num">
                  Active
                </th>
                <th scope="col" className="num">
                  Scheduled
                </th>
                <th scope="col" className="num">
                  Failed
                </th>
              </tr>
            </thead>
            <tbody>
              {data.queues.map((queue) => (
                <tr key={queue.name}>
                  <td>{queue.name}</td>
                  <td data-label="Waiting" className="num">
                    {queue.waiting}
                  </td>
                  <td data-label="Active" className="num">
                    {queue.active}
                  </td>
                  <td data-label="Scheduled" className="num">
                    {queue.delayed}
                  </td>
                  <td data-label="Failed" className="num">
                    {queue.failed}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
        <Card title="Storage">
          <dl>
            <Row label="Database">{formatValue(data.databaseBytes, 'bytes')}</Row>
            <Row label="Full-resolution metrics">{keep.raw} days</Row>
            <Row label="5-minute metrics">{keep.fiveMinute} days</Row>
            <Row label="Hourly metrics">{keep.hourly} days</Row>
            <Row label="Logs">{keep.logs} days</Row>
          </dl>
        </Card>
        <Card title="Assistant">
          <dl>
            {ai?.providers.map((provider) => (
              <Row key={provider.name} label={provider.label}>
                {provider.cloud ? 'sends redacted data to the provider' : 'stays on your machines'}
                {provider.name === ai.defaultProvider && ', default'}
              </Row>
            ))}
            {ai && (
              <Row label="Used today">
                {ai.enabled ? `${ai.usedToday} of ${ai.dailyLimit}` : 'switched off'}
              </Row>
            )}
          </dl>
        </Card>
      </div>
    </>
  );
}
