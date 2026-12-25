'use client';

import { type EventDto, formatValue, type ServerDetail, type WatchedDto } from '@infrapilot/contracts';
import { useParams, useSearchParams } from 'next/navigation';
import { Diagnostics } from '@/components/diagnostics';
import { EventList } from '@/components/lists';
import { Logs } from '@/components/logs';
import { BackupTable, CheckTable, ServerState, ServiceTable } from '@/components/server';
import { ServerMetrics } from '@/components/server-metrics';
import { ServerSettings } from '@/components/server-settings';
import {
  Ago,
  Card,
  Empty,
  LinkButton,
  Notice,
  PageHeader,
  Pending,
  Tabs,
  Tag,
  TextLink,
} from '@/components/ui';
import { UnusedImages } from '@/components/unused-images';
import { useApi, useCan } from '@/lib/api';
import { formatBetween, plural } from '@/lib/format';

export default function ServerPage() {
  const { id } = useParams<{ id: string }>();
  const { data: server, error } = useApi<ServerDetail>(`/servers/${id}`);
  const wanted = useSearchParams().get('tab');
  const can = useCan();
  if (!server) return <Pending error={error} />;

  const tabs = [
    { id: 'metrics', label: 'Metrics' },
    { id: 'services', label: 'Services', count: server.services.unhealthy },
    { id: 'logs', label: 'Logs' },
    { id: 'events', label: 'Changes' },
    ...(can('operator') ? [{ id: 'diagnostics', label: 'Diagnostics' }] : []),
    ...(can('admin') ? [{ id: 'settings', label: 'Settings' }] : []),
  ];
  const tab = tabs.some((t) => t.id === wanted) ? wanted! : 'metrics';
  const waiting = server.status === 'pending' && tab !== 'settings';
  return (
    <>
      <PageHeader title={server.name} lead={<Facts server={server} />}>
        {can('operator') && <LinkButton href={`/assistant?server=${id}`}>Ask the assistant</LinkButton>}
      </PageHeader>
      {server.openIncidents > 0 && (
        <div className="mb-4">
          <Notice
            tone={server.worstSeverity ?? 'warning'}
            title={
              <TextLink href={`/incidents?server=${id}`}>
                {plural(server.openIncidents, 'open incident')}
              </TextLink>
            }
          />
        </div>
      )}
      {server.status === 'offline' && (
        <div className="mb-4">
          <Notice tone="critical" title="This server stopped reporting">
            <p>
              Everything below is from {server.lastSeenAt && <Ago at={server.lastSeenAt} />}. If only the
              connection is lost, the agent keeps recording and sends the missing part when it is back.
            </p>
          </Notice>
        </div>
      )}
      {server.agent && server.agent.warnings.length > 0 && (
        <div className="mb-4">
          <Notice tone="warning" title="The agent reports a problem">
            <ul>
              {server.agent.warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          </Notice>
        </div>
      )}
      <Tabs tabs={tabs} current={tab} />
      {waiting ? (
        <Card>
          <Empty title="No agent has connected yet">
            {can('admin') && (
              <LinkButton href={`/servers/${id}/connect`} look="primary" className="mt-3">
                Connect the agent
              </LinkButton>
            )}
          </Empty>
        </Card>
      ) : (
        <>
          {tab === 'metrics' && (
            <ServerMetrics key={id} serverId={id} cores={server.host?.cpuCount ?? null} />
          )}
          {tab === 'services' && <Services server={server} />}
          {tab === 'logs' && <Logs key={id} serverId={id} />}
          {tab === 'events' && <Events serverId={id} />}
          {tab === 'diagnostics' && <Diagnostics key={id} server={server} />}
          {tab === 'settings' && <ServerSettings server={server} />}
        </>
      )}
    </>
  );
}

function Facts({ server }: { server: ServerDetail }) {
  const { host, agent } = server;
  return (
    <>
      {server.description && <p className="break-words">{server.description}</p>}
      <p className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1">
        <ServerState server={server} />
        {server.lastSeenAt && (
          <span>
            last report <Ago at={server.lastSeenAt} />
          </span>
        )}
        {host && (
          <>
            <span>{host.os}</span>
            <span>
              {host.cpuCount} CPU, {formatValue(host.memoryBytes, 'bytes')} memory
            </span>
            <span>up {formatBetween(host.bootTime, null)}</span>
          </>
        )}
        {agent && <span>agent {agent.version}</span>}
        {agent && (agent.bufferedTicks ?? 0) > 1 && <Tag>{agent.bufferedTicks} reports still buffered</Tag>}
      </p>
    </>
  );
}

function Services({ server }: { server: ServerDetail }) {
  const { data, error } = useApi<WatchedDto>(`/servers/${server.id}/services`);
  const can = useCan();
  if (!data) return <Pending error={error} />;
  return (
    <div className="space-y-5">
      <ServiceTable services={data.services} />
      <CheckTable checks={data.checks} />
      <BackupTable backups={data.backups} />
      {can('operator') && server.agent?.capabilities.imagePrune && <UnusedImages serverId={server.id} />}
    </div>
  );
}

function Events({ serverId }: { serverId: string }) {
  const { data, error } = useApi<EventDto[]>(`/servers/${serverId}/events`);
  return (
    <Card title="What changed on this server">
      {!data ? (
        <Pending error={error} />
      ) : data.length === 0 ? (
        <p className="text-muted">Nothing has changed since the agent connected.</p>
      ) : (
        <EventList events={data} />
      )}
    </Card>
  );
}
