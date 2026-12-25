'use client';

import type { AlertDto, IncidentDetail } from '@infrapilot/contracts';
import { BellOff, Bot, Check } from 'lucide-react';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { ActionCard, isActive, isPending } from '@/components/actions';
import { IncidentStatus } from '@/components/lists';
import { Analysis, isWorking, ProviderSelect, providerName } from '@/components/report';
import { SilenceDialog, type SilenceTarget } from '@/components/silence';
import {
  Ago,
  Button,
  Card,
  Empty,
  Field,
  Form,
  PageHeader,
  Pending,
  SeverityMark,
  Status,
  Tag,
  TextLink,
} from '@/components/ui';
import { api, useApi, useCan, useSend } from '@/lib/api';
import { formatBetween, formatMoment } from '@/lib/format';

export default function IncidentPage() {
  const { id } = useParams<{ id: string }>();
  const { data: incident, error } = useApi<IncidentDetail>(`/incidents/${id}`, { every: 5_000 });
  const can = useCan();
  const acknowledge = useSend(() => api(`/incidents/${id}/acknowledge`, { method: 'POST' }));
  if (!incident) return <Pending error={error} />;

  const urgent = incident.actions.filter((action) => isPending(action) || isActive(action));
  const past = incident.actions.filter((action) => !urgent.includes(action));
  return (
    <>
      <PageHeader
        title={incident.title}
        above={<p className="text-muted">Incident #{incident.number}</p>}
        lead={
          <p className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <SeverityMark severity={incident.severity} />
            <IncidentStatus incident={incident} />
            <span>
              on <TextLink href={`/servers/${incident.serverId}`}>{incident.serverName}</TextLink>
            </span>
            <span>
              opened {formatMoment(incident.openedAt)}
              {incident.status !== 'resolved' && `, lasting ${formatBetween(incident.openedAt, null)}`}
            </span>
            {incident.acknowledgedBy && <span>taken by {incident.acknowledgedBy}</span>}
          </p>
        }
      >
        {incident.status === 'open' && can('operator') && (
          <Button
            look="primary"
            icon={Check}
            busy={acknowledge.isPending}
            onClick={() => acknowledge.mutate()}
          >
            Acknowledge
          </Button>
        )}
      </PageHeader>
      <div className="grid gap-5 xl:grid-cols-[1fr_24rem] xl:items-start">
        <div className="min-w-0 space-y-5">
          {urgent.length > 0 && (
            <Card title="Needs a decision" flush className="border-warning/60">
              <div className="divide-y divide-line">
                {urgent.map((action) => (
                  <ActionCard key={action.id} action={action} />
                ))}
              </div>
            </Card>
          )}
          <AnalysisCard incident={incident} />
          <Alerts alerts={incident.alerts} />
          {past.length > 0 && (
            <Card title="Earlier actions" flush>
              <div className="divide-y divide-line">
                {past.map((action) => (
                  <ActionCard key={action.id} action={action} />
                ))}
              </div>
            </Card>
          )}
        </div>
        <Timeline incident={incident} />
      </div>
    </>
  );
}

function AnalysisCard({ incident }: { incident: IncidentDetail }) {
  const [chosen, setChosen] = useState<string | null>(null);
  const [provider, setProvider] = useState('');
  const can = useCan();
  const start = useSend(
    () =>
      api<{ id: string }>(`/incidents/${incident.id}/investigate`, {
        method: 'POST',
        body: { provider: provider || null },
      }),
    ({ id }) => setChosen(id),
  );
  const runs = incident.investigations;
  const shown = runs.find((run) => run.id === chosen) ?? runs[0];
  const working = runs.some(isWorking);
  return (
    <Card title="Analysis">
      {can('operator') && (
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <ProviderSelect aria-label="Who analyses" value={provider} onChange={setProvider} />
          <Button
            icon={Bot}
            look={shown ? 'secondary' : 'primary'}
            busy={start.isPending || working}
            onClick={() => start.mutate()}
          >
            {working ? 'Analysing' : shown ? 'Analyse again' : 'Analyse'}
          </Button>
          {start.error && (
            <p role="alert" className="text-critical-ink">
              {start.error.message}
            </p>
          )}
        </div>
      )}
      {shown ? (
        <Analysis key={shown.id} id={shown.id} />
      ) : (
        <Empty title="Not analysed yet">
          <p>Critical incidents are analysed automatically about half a minute after they open.</p>
        </Empty>
      )}
      {runs.length > 1 && (
        <div className="mt-5 border-t border-line pt-3">
          <h3 className="mb-1 font-semibold">All analyses of this incident</h3>
          <ul>
            {runs.map((run) => (
              <li key={run.id}>
                <button
                  type="button"
                  aria-pressed={run.id === shown?.id}
                  onClick={() => setChosen(run.id)}
                  className="flex min-h-9 w-full flex-wrap items-center gap-x-2 rounded text-left hover:bg-raised aria-pressed:font-semibold"
                >
                  {formatMoment(run.createdAt)}, {providerName(run)}
                  {run.status === 'failed' && <Status tone="critical">Failed</Status>}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Card>
  );
}

function Alerts({ alerts }: { alerts: AlertDto[] }) {
  const [target, setTarget] = useState<SilenceTarget | null>(null);
  const can = useCan();
  return (
    <Card title="Alerts" flush>
      <ul className="divide-y divide-line">
        {alerts.map((alert) => (
          <li key={alert.id} className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 px-4 py-3">
            <div className="min-w-0 flex-1 basis-72">
              <p className="font-medium break-words">{alert.title}</p>
              <p className="break-words text-muted">{alert.summary}</p>
              <p className="text-muted">
                Rule: {alert.ruleName}. Since {formatMoment(alert.openedAt)}
                {alert.resolvedAt && `, for ${formatBetween(alert.openedAt, alert.resolvedAt)}`}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {alert.silenced && <Tag>muted</Tag>}
              {alert.status === 'firing' ? (
                <SeverityMark severity={alert.severity} />
              ) : (
                <Status tone="good">Recovered</Status>
              )}
              {alert.status === 'firing' && !alert.silenced && can('operator') && (
                <Button look="quiet" icon={BellOff} onClick={() => setTarget(alert)}>
                  Mute
                </Button>
              )}
            </div>
          </li>
        ))}
      </ul>
      <SilenceDialog target={target} onClose={() => setTarget(null)} />
    </Card>
  );
}

function Timeline({ incident }: { incident: IncidentDetail }) {
  const [text, setText] = useState('');
  const can = useCan();
  const add = useSend(
    () => api(`/incidents/${incident.id}/notes`, { method: 'POST', body: { text } }),
    () => setText(''),
  );
  return (
    <Card title="Timeline">
      <ol className="space-y-3">
        {incident.timeline.map((entry) => (
          <li key={entry.id} className="border-l-2 border-line pl-3">
            <p className="break-words whitespace-pre-wrap">{entry.message}</p>
            <p className="text-muted">
              {formatMoment(entry.ts)} (<Ago at={entry.ts} />){entry.actor && `, ${entry.actor}`}
            </p>
          </li>
        ))}
      </ol>
      {can('operator') && (
        <div className="mt-5">
          <Form
            submit="Add note"
            look="secondary"
            busy={add.isPending}
            error={add.error}
            onSubmit={() => add.mutate()}
          >
            <Field label="Note">
              <textarea
                className="control"
                rows={2}
                required
                maxLength={4000}
                value={text}
                onChange={(e) => setText(e.target.value)}
              />
            </Field>
          </Form>
        </div>
      )}
    </Card>
  );
}
