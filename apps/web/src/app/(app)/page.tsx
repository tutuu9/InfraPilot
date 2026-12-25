'use client';

import type { EventDto, IncidentSummary, Overview, Page, ServerSummary } from '@infrapilot/contracts';
import { CircleCheck, OctagonAlert, TriangleAlert } from 'lucide-react';
import Link from 'next/link';
import { Sparkline } from '@/components/chart';
import { EventList, IncidentList } from '@/components/lists';
import { ServerState } from '@/components/server';
import { Card, cx, Empty, LinkButton, Meter, PageHeader, Pending, TextLink } from '@/components/ui';
import { useApi, useCan } from '@/lib/api';
import { plural } from '@/lib/format';
import { useMetrics } from '@/lib/metrics';

export default function OverviewPage() {
  const overview = useApi<Overview>('/overview');
  const servers = useApi<ServerSummary[]>('/servers');
  const incidents = useApi<Page<IncidentSummary>>('/incidents?status=active');
  const events = useApi<EventDto[]>('/events');
  const can = useCan();

  if (servers.data?.length === 0) {
    return (
      <>
        <PageHeader title="Overview" />
        <Card>
          <Empty title="No servers yet">
            <p>Add a server and install the agent on it. The first numbers appear within a minute.</p>
            {can('admin') && (
              <LinkButton href="/servers/new" look="primary" className="mt-4">
                Add a server
              </LinkButton>
            )}
          </Empty>
        </Card>
      </>
    );
  }
  return (
    <>
      <PageHeader title="Overview" />
      {overview.data ? <Tiles data={overview.data} /> : <Pending error={overview.error} rows={2} />}
      <div className="mt-5 grid gap-5 xl:grid-cols-[1fr_22rem]">
        <div className="min-w-0 space-y-5">
          <Card
            title="Active incidents"
            flush
            aside={<TextLink href="/incidents?status=all">All incidents</TextLink>}
          >
            {!incidents.data ? (
              <Pending error={incidents.error} />
            ) : incidents.data.items.length === 0 ? (
              <Empty title="Nothing is wrong right now" />
            ) : (
              <IncidentList incidents={incidents.data.items.slice(0, 6)} />
            )}
          </Card>
          <section aria-labelledby="servers">
            <h2 id="servers" className="mb-3 font-semibold">
              Servers
            </h2>
            {servers.data ? (
              <ul className="grid gap-3 sm:grid-cols-2 2xl:grid-cols-3">
                {servers.data.map((server) => (
                  <li key={server.id}>
                    <ServerCard server={server} />
                  </li>
                ))}
              </ul>
            ) : (
              <Pending error={servers.error} />
            )}
          </section>
        </div>
        <Card title="Recent changes">
          {!events.data ? (
            <Pending error={events.error} />
          ) : events.data.length === 0 ? (
            <p className="text-muted">Restarts, failed checks and lost connections show up here.</p>
          ) : (
            <EventList events={events.data.slice(0, 20)} showServer />
          )}
        </Card>
      </div>
    </>
  );
}

/** Six answers to "is everything all right?", each a link to the details. */
function Tiles({ data }: { data: Overview }) {
  const { servers, incidents, services, checks, backups, pendingActions } = data;
  const tiles = [
    {
      href: '/incidents',
      label: 'Open incidents',
      value: String(incidents.open),
      note: incidents.critical > 0 ? `${incidents.critical} critical` : 'none critical',
      bad: incidents.critical > 0,
      warn: incidents.open > 0,
    },
    {
      href: '/servers',
      label: 'Servers online',
      value: `${servers.online} of ${servers.total}`,
      note:
        servers.offline > 0
          ? `${servers.offline} offline`
          : servers.pending > 0
            ? `${servers.pending} not connected yet`
            : 'all reporting',
      bad: servers.offline > 0,
      warn: servers.pending > 0,
    },
    {
      href: '/services',
      label: 'Services running',
      value: `${services.total - services.unhealthy} of ${services.total}`,
      note: services.unhealthy > 0 ? `${services.unhealthy} down or unhealthy` : 'all healthy',
      bad: services.unhealthy > 0,
    },
    {
      href: '/services#checks',
      label: 'Checks passing',
      value: `${checks.total - checks.failing} of ${checks.total}`,
      note: checks.failing > 0 ? `${checks.failing} failing` : 'all passing',
      bad: checks.failing > 0,
    },
    {
      href: '/services#backups',
      label: 'Backups fresh',
      value: `${backups.total - backups.stale} of ${backups.total}`,
      note: backups.stale > 0 ? `${backups.stale} too old or missing` : 'all recent',
      warn: backups.stale > 0,
    },
    {
      href: '/approvals',
      label: 'Waiting for approval',
      value: String(pendingActions),
      note: pendingActions > 0 ? 'needs a decision' : 'nothing to decide',
      warn: pendingActions > 0,
    },
  ];
  return (
    <ul className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
      {tiles.map(({ href, label, value, note, bad, warn }) => {
        const Icon = bad ? OctagonAlert : warn ? TriangleAlert : CircleCheck;
        const ink = bad ? 'text-critical-ink' : warn ? 'text-warning-ink' : 'text-good-ink';
        return (
          <li key={label}>
            <Link
              href={href}
              className="flex h-full flex-col rounded-xl border border-line bg-surface p-4 transition-colors hover:border-edge"
            >
              <span className="text-muted">{label}</span>
              <span className="mt-1 text-2xl font-semibold tracking-tight">{value}</span>
              <span className={cx('mt-auto flex items-start gap-1.5 pt-1', ink)}>
                <Icon aria-hidden className="mt-0.5 size-4 shrink-0" />
                {note}
              </span>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

function ServerCard({ server }: { server: ServerSummary }) {
  const { data } = useMetrics(
    server.status === 'pending' ? null : server.id,
    ['cpu.usage_percent'],
    { preset: '1h' },
    60,
  );
  const cpu = data?.series[0]?.avg;
  return (
    <Link
      href={`/servers/${server.id}`}
      className="block h-full rounded-xl border border-line bg-surface p-4 transition-colors hover:border-edge"
    >
      <span className="flex items-start justify-between gap-3">
        <span className="min-w-0">
          <span className="block truncate font-semibold">{server.name}</span>
          <span className="block text-muted">
            {server.services.total > 0
              ? `${plural(server.services.total, 'service')}${server.services.unhealthy > 0 ? `, ${server.services.unhealthy} down` : ''}`
              : 'no services watched'}
          </span>
        </span>
        <ServerState server={server} />
      </span>
      {cpu ? (
        <div className="mt-3">
          <Sparkline values={cpu} top={100} />
          <p className="text-xs text-muted">CPU, last hour</p>
        </div>
      ) : null}
      <div className="mt-3 grid grid-cols-3 gap-3">
        <Meter label="CPU" value={server.cpuPercent} />
        <Meter label="Memory" value={server.memPercent} />
        <Meter label="Disk" value={server.diskPercent} />
      </div>
    </Link>
  );
}
