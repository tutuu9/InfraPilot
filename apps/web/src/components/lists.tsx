'use client';

import type { EventDto, IncidentSummary, InvestigationSummary } from '@infrapilot/contracts';
import { Bot, CircleCheck, CircleDot, Eye } from 'lucide-react';
import Link from 'next/link';
import { formatBetween, formatMoment, plural } from '@/lib/format';
import { isWorking, providerName } from './report';
import { Ago, SeverityMark, Status } from './ui';

export function IncidentStatus({
  incident,
}: {
  incident: Pick<IncidentSummary, 'status' | 'severity' | 'openedAt' | 'resolvedAt'>;
}) {
  if (incident.status === 'resolved') {
    return (
      <Status tone="good" icon={CircleCheck}>
        Resolved after {formatBetween(incident.openedAt, incident.resolvedAt)}
      </Status>
    );
  }
  return incident.status === 'acknowledged' ? (
    <Status tone="info" icon={Eye}>
      Acknowledged
    </Status>
  ) : (
    <Status tone={incident.severity} icon={CircleDot}>
      Open
    </Status>
  );
}

export function IncidentList({ incidents }: { incidents: IncidentSummary[] }) {
  return (
    <ul className="divide-y divide-line">
      {incidents.map((incident) => (
        <li key={incident.id}>
          <Link
            href={`/incidents/${incident.id}`}
            className="grid gap-x-4 gap-y-1 px-4 py-3 hover:bg-raised md:grid-cols-[6rem_1fr_auto]"
          >
            <SeverityMark severity={incident.severity} />
            <span className="min-w-0">
              <span className="block font-medium break-words">{incident.title}</span>
              <span className="block text-muted">
                #{incident.number} on {incident.serverName}, opened <Ago at={incident.openedAt} />,{' '}
                {plural(incident.alertCount, 'alert')}
              </span>
              {incident.investigation?.headline && incident.investigation.headline !== incident.title && (
                <span className="mt-0.5 flex gap-1.5 text-muted">
                  <Bot aria-hidden className="mt-0.5 size-4 shrink-0" />
                  <span className="line-clamp-2 break-words">{incident.investigation.headline}</span>
                </span>
              )}
            </span>
            <IncidentStatus incident={incident} />
          </Link>
        </li>
      ))}
    </ul>
  );
}

export function EventList({ events, showServer = false }: { events: EventDto[]; showServer?: boolean }) {
  return (
    <ol className="space-y-2.5">
      {events.map((event) => (
        <li key={event.id} className="flex gap-3">
          <time dateTime={event.ts} className="w-24 shrink-0 text-muted tabular-nums">
            {formatMoment(event.ts)}
          </time>
          <span className="min-w-0 break-words">
            {event.message}
            {showServer && <span className="text-muted"> on {event.serverName}</span>}
          </span>
        </li>
      ))}
    </ol>
  );
}

const KIND = {
  incident: 'Incident',
  question: 'Question',
  daily: 'Daily report',
  weekly: 'Weekly report',
} as const;

export function InvestigationList({ runs }: { runs: InvestigationSummary[] }) {
  return (
    <ul className="divide-y divide-line">
      {runs.map((run) => (
        <li key={run.id}>
          <Link
            href={run.incidentId ? `/incidents/${run.incidentId}` : `/assistant/${run.id}`}
            className="block px-4 py-3 hover:bg-raised"
          >
            <span className="block font-medium break-words">
              {run.headline ?? run.question ?? KIND[run.kind]}
            </span>
            <span className="flex flex-wrap items-center gap-x-1.5 text-muted">
              <span>
                {KIND[run.kind]} on {run.serverName}, <Ago at={run.createdAt} />, {providerName(run)}
              </span>
              {isWorking(run) && <Status tone="info">Working</Status>}
              {run.status === 'failed' && <Status tone="critical">Failed</Status>}
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
