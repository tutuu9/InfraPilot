'use client';

import type { IncidentSummary, ServerSummary } from '@infrapilot/contracts';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { IncidentList } from '@/components/lists';
import { Button, Card, Empty, PageHeader, Pending, Segments } from '@/components/ui';
import { query, useApi } from '@/lib/api';
import { usePages } from '@/lib/pages';

const STATES = [
  { value: 'active', label: 'Active' },
  { value: 'resolved', label: 'Resolved' },
  { value: 'all', label: 'All' },
] as const;

export default function IncidentsPage() {
  const params = useSearchParams();
  const router = useRouter();
  const path = usePathname();
  const status = STATES.find((s) => s.value === params.get('status'))?.value ?? 'active';
  const server = params.get('server') ?? '';
  const { data: servers } = useApi<ServerSummary[]>('/servers');
  const list = usePages<IncidentSummary>(`/incidents${query({ status, serverId: server })}`);
  const go = (next: { status?: string; server?: string }) =>
    router.replace(path + query({ status, server, ...next }), { scroll: false });
  return (
    <>
      <PageHeader title="Incidents" lead="Alerts that belong together share one incident." />
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Segments
          label="Status"
          value={status}
          options={STATES}
          onChange={(value) => go({ status: value })}
        />
        {servers && servers.length > 1 && (
          <select
            className="control w-auto"
            aria-label="Server"
            value={server}
            onChange={(e) => go({ server: e.target.value })}
          >
            <option value="">All servers</option>
            {servers.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        )}
      </div>
      <Card flush>
        {!list.items ? (
          <Pending error={list.error} />
        ) : list.items.length === 0 ? (
          <Empty title={status === 'active' ? 'Nothing is wrong right now' : 'No incidents here'} />
        ) : (
          <IncidentList incidents={list.items} />
        )}
      </Card>
      {list.hasNextPage && (
        <div className="mt-3 text-center">
          <Button busy={list.isFetchingNextPage} onClick={() => list.fetchNextPage()}>
            Older incidents
          </Button>
        </div>
      )}
    </>
  );
}
