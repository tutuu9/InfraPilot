'use client';

import type { ServerSummary } from '@infrapilot/contracts';
import { Plus } from 'lucide-react';
import { useDeferredValue, useState } from 'react';
import { ServerState } from '@/components/server';
import {
  Ago,
  Card,
  Empty,
  LinkButton,
  Meter,
  PageHeader,
  Pending,
  SeverityMark,
  Tag,
  TextLink,
} from '@/components/ui';
import { useApi, useCan } from '@/lib/api';
import { plural } from '@/lib/format';

export default function ServersPage() {
  const { data, error } = useApi<ServerSummary[]>('/servers');
  const [text, setText] = useState('');
  const wanted = useDeferredValue(text.trim().toLowerCase());
  const can = useCan();
  const shown = data?.filter((s) =>
    [s.name, s.description, ...s.tags].some((part) => part.toLowerCase().includes(wanted)),
  );
  return (
    <>
      <PageHeader title="Servers">
        {can('admin') && (
          <LinkButton href="/servers/new" look="primary" icon={Plus}>
            Add a server
          </LinkButton>
        )}
      </PageHeader>
      {data && data.length > 5 && (
        <input
          type="search"
          className="control mb-4 max-w-sm"
          placeholder="Name, description or tag"
          aria-label="Search servers"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
      )}
      <Card flush>
        {!shown ? (
          <Pending error={error} />
        ) : shown.length === 0 ? (
          <Empty title={data?.length ? 'No server matches' : 'No servers yet'}>
            {!data?.length && <p>Add one and install the agent on it.</p>}
          </Empty>
        ) : (
          <ul className="divide-y divide-line">
            {shown.map((server) => (
              <Row key={server.id} server={server} />
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}

function Row({ server: s }: { server: ServerSummary }) {
  return (
    <li className="grid gap-x-6 gap-y-3 p-4 lg:grid-cols-[minmax(0,1.4fr)_9rem_minmax(0,1fr)_minmax(0,1.3fr)] lg:items-center">
      <div className="min-w-0">
        <TextLink href={`/servers/${s.id}`} className="font-semibold break-words">
          {s.name}
        </TextLink>
        {s.description && <p className="break-words text-muted">{s.description}</p>}
        {(s.tags.length > 0 || s.localLlmOnly) && (
          <p className="mt-1 flex flex-wrap gap-1">
            {s.tags.map((tag) => (
              <Tag key={tag}>{tag}</Tag>
            ))}
            {s.localLlmOnly && <Tag title="Its data never goes to a cloud model">local AI only</Tag>}
          </p>
        )}
      </div>
      <div>
        <ServerState server={s} />
        <p className="text-muted">{s.lastSeenAt ? <Ago at={s.lastSeenAt} /> : 'waiting for the agent'}</p>
      </div>
      <div className="text-muted">
        <p>
          {s.services.total === 0
            ? 'No services watched'
            : `${s.services.total - s.services.unhealthy} of ${plural(s.services.total, 'service')} healthy`}
        </p>
        {s.openIncidents > 0 && s.worstSeverity ? (
          <p className="flex flex-wrap items-center gap-x-2">
            <SeverityMark severity={s.worstSeverity} />
            {plural(s.openIncidents, 'open incident')}
          </p>
        ) : (
          <p>No open incidents</p>
        )}
      </div>
      <div className="grid grid-cols-3 gap-4">
        <Meter label="CPU" value={s.cpuPercent} />
        <Meter label="Memory" value={s.memPercent} />
        <Meter label="Disk" value={s.diskPercent} />
      </div>
    </li>
  );
}
