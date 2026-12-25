'use client';

import {
  type BackupDto,
  type CheckDto,
  formatDuration,
  formatValue,
  type ServerSummary,
  type ServiceDto,
} from '@infrapilot/contracts';
import { CircleX } from 'lucide-react';
import type { ReactNode } from 'react';
import { useCan } from '@/lib/api';
import { formatBetween, formatFull, formatMoment } from '@/lib/format';
import { usefulVerbs } from '@/lib/verbs';
import { VerbButtons } from './actions';
import { Ago, Card, Empty, Healthy, Status, TextLink } from './ui';

export function ServerState({ server }: { server: Pick<ServerSummary, 'status' | 'lastSeenAt'> }) {
  if (server.status === 'online') return <Status tone="good">Online</Status>;
  if (server.status === 'pending') return <Status tone="muted">Not connected</Status>;
  return (
    <Status tone="critical" icon={CircleX}>
      Offline
    </Status>
  );
}

const Server = ({ id, name }: { id: string; name: string }) => (
  <td data-label="Server">
    <TextLink href={`/servers/${id}`}>{name}</TextLink>
  </td>
);

function Table({
  caption,
  head,
  children,
}: {
  caption: string;
  head: [string, 'num'?][];
  children: ReactNode;
}) {
  return (
    <div className="md:overflow-x-auto">
      <table className="grid-table stack-table">
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr>
            {head.map(([label, kind]) => (
              <th key={label} scope="col" className={kind}>
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

const serviceState = (s: ServiceDto) =>
  [
    s.state,
    s.health && s.health !== 'none' && s.health !== 'healthy' ? s.health : null,
    s.oomKilled ? 'out of memory' : s.exitCode ? `exit code ${s.exitCode}` : null,
  ]
    .filter(Boolean)
    .join(', ');

export function ServiceTable({
  services,
  showServer = false,
}: {
  services: ServiceDto[];
  showServer?: boolean;
}) {
  const can = useCan();
  return (
    <Card title="Containers and units" flush>
      {services.length === 0 ? (
        <Empty title="No services to show">
          <p>The agent reports the containers and units that are listed in its configuration.</p>
        </Empty>
      ) : (
        <Table
          caption="Containers and units"
          head={[
            ['Name'],
            ...(showServer ? ([['Server']] as [string][]) : []),
            ['State'],
            ['CPU', 'num'],
            ['Memory', 'num'],
            ['Restarts', 'num'],
            ['Ask for'],
          ]}
        >
          {services.map((s) => (
            <tr key={`${s.serverId}/${s.kind}/${s.name}`}>
              <td>
                <span className="font-medium break-words">{s.name}</span>
                <span className="block text-muted">{s.kind === 'unit' ? 'systemd unit' : s.image}</span>
              </td>
              {showServer && <Server id={s.serverId} name={s.serverName} />}
              <td data-label="State">
                <span>
                  <Healthy ok={s.healthy} yes="Running" no={serviceState(s)} />
                  <span className="block text-muted" title={formatFull(s.since)}>
                    for {formatBetween(s.since, null)}
                  </span>
                </span>
              </td>
              <td data-label="CPU" className="num">
                {s.cpuPercent === null ? '–' : formatValue(s.cpuPercent, 'percent')}
              </td>
              <td data-label="Memory" className="num">
                {s.memBytes === null ? '–' : formatValue(s.memBytes, 'bytes')}
              </td>
              <td data-label="Restarts" className="num">
                {s.restartCount}
              </td>
              <td data-label={can('operator') && usefulVerbs(s).length > 0 ? 'Ask for' : undefined}>
                <VerbButtons service={s} />
              </td>
            </tr>
          ))}
        </Table>
      )}
    </Card>
  );
}

const CHECK = { http: 'HTTP', tcp: 'TCP', tls: 'TLS certificate', postgres: 'PostgreSQL' } as const;

export function CheckTable({ checks, showServer = false }: { checks: CheckDto[]; showServer?: boolean }) {
  return (
    <Card title="Checks" flush id="checks">
      {checks.length === 0 ? (
        <Empty title="No checks to show">
          <p>HTTP, TCP, TLS and PostgreSQL checks are set up in the agent configuration on the server.</p>
        </Empty>
      ) : (
        <Table
          caption="Checks"
          head={[
            ['Check'],
            ...(showServer ? ([['Server']] as [string][]) : []),
            ['Result'],
            ['Latency', 'num'],
            ['Last run'],
          ]}
        >
          {checks.map((c) => (
            <tr key={`${c.serverId}/${c.id}`}>
              <td>
                <span className="font-medium break-words">{c.id}</span>
                <span className="block break-all text-muted">
                  {CHECK[c.kind]}, {c.target}
                </span>
              </td>
              {showServer && <Server id={c.serverId} name={c.serverName} />}
              <td data-label="Result">
                <span>
                  <Healthy ok={c.ok} yes="Passing" no={`Failing for ${formatBetween(c.since, null)}`} />
                  <span className="block break-words text-muted">{c.message}</span>
                  {c.tls && <span className="block text-muted">until {formatMoment(c.tls.notAfter)}</span>}
                </span>
              </td>
              <td data-label="Latency" className="num">
                {c.latencyMs === null ? '–' : formatValue(c.latencyMs, 'ms')}
              </td>
              <td data-label="Last run">
                <Ago at={c.checkedAt} />
              </td>
            </tr>
          ))}
        </Table>
      )}
    </Card>
  );
}

export function BackupTable({ backups, showServer = false }: { backups: BackupDto[]; showServer?: boolean }) {
  return (
    <Card title="Backups" flush id="backups">
      {backups.length === 0 ? (
        <Empty title="No backups to show">
          <p>
            Tell the agent where the backup files or the backup status file are, and it watches their age.
          </p>
        </Empty>
      ) : (
        <Table
          caption="Backups"
          head={[
            ['Backup'],
            ...(showServer ? ([['Server']] as [string][]) : []),
            ['State'],
            ['Last good one'],
            ['Size', 'num'],
          ]}
        >
          {backups.map((b) => (
            <tr key={`${b.serverId}/${b.id}`}>
              <td>
                <span className="font-medium break-words">{b.id}</span>
                <span className="block text-muted">at most {formatDuration(b.maxAgeSeconds)} old</span>
              </td>
              {showServer && <Server id={b.serverId} name={b.serverName} />}
              <td data-label="State">
                {b.ok ? (
                  <Status tone="good">Fresh</Status>
                ) : (
                  <span>
                    <Status tone="warning">Needs attention</Status>
                    <span className="block break-words text-muted">{b.message}</span>
                  </span>
                )}
              </td>
              <td data-label="Last good one">{b.lastAt ? <Ago at={b.lastAt} /> : 'never'}</td>
              <td data-label="Size" className="num">
                {b.sizeBytes === null ? '–' : formatValue(b.sizeBytes, 'bytes')}
              </td>
            </tr>
          ))}
        </Table>
      )}
    </Card>
  );
}
