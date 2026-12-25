'use client';

import type { AiStatus, InvestigationSummary, ServerSummary } from '@infrapilot/contracts';
import { useRouter, useSearchParams } from 'next/navigation';
import { type ReactNode, useState } from 'react';
import { InvestigationList } from '@/components/lists';
import { ProviderSelect } from '@/components/report';
import { Card, Empty, Field, Form, Notice, PageHeader, Pending, Segments } from '@/components/ui';
import { api, useApi, useCan, useSend } from '@/lib/api';

export default function AssistantPage() {
  const status = useApi<AiStatus>('/ai/status');
  const servers = useApi<ServerSummary[]>('/servers');
  const runs = useApi<InvestigationSummary[]>('/investigations', { every: 5_000 });
  const can = useCan();
  const ready = servers.data?.filter((server) => server.status !== 'pending') ?? [];
  return (
    <>
      <PageHeader
        title="Assistant"
        lead={
          status.data?.enabled
            ? `Reads metrics, states and redacted logs. It has no shell and changes nothing. ${status.data.usedToday} of ${status.data.dailyLimit} analyses used today.`
            : 'Reads metrics, states and redacted logs. It has no shell and changes nothing.'
        }
      />
      {status.data && !status.data.enabled && (
        <div className="mb-5">
          <Notice tone="info" title="No model is connected">
            <p>Set AI_PROVIDERS in the configuration of InfraPilot to switch the assistant on.</p>
          </Notice>
        </div>
      )}
      <div className="grid gap-5 xl:grid-cols-[26rem_1fr] xl:items-start">
        {status.data?.enabled && can('operator') && ready.length > 0 && (
          <div className="space-y-5">
            <Ask servers={ready} />
            <Report servers={ready} />
          </div>
        )}
        <Card title="Recent analyses" flush className="min-w-0">
          {!runs.data ? (
            <Pending error={runs.error} />
          ) : runs.data.length === 0 ? (
            <Empty title="Nothing analysed yet" />
          ) : (
            <InvestigationList runs={runs.data} />
          )}
        </Card>
      </div>
    </>
  );
}

function Start({
  title,
  submit,
  servers,
  path,
  body,
  children,
}: {
  title: string;
  submit: string;
  servers: ServerSummary[];
  path: string;
  body: Record<string, unknown>;
  children: ReactNode;
}) {
  const router = useRouter();
  const wanted = useSearchParams().get('server');
  const [serverId, setServer] = useState(() => servers.find((s) => s.id === wanted)?.id ?? servers[0]!.id);
  const [provider, setProvider] = useState('');
  const start = useSend(
    () =>
      api<{ id: string }>(path, { method: 'POST', body: { ...body, serverId, provider: provider || null } }),
    ({ id }) => router.push(`/assistant/${id}`),
  );
  return (
    <Card title={title}>
      <Form submit={submit} busy={start.isPending} error={start.error} onSubmit={() => start.mutate()}>
        <Field label="Server">
          <select className="control" value={serverId} onChange={(e) => setServer(e.target.value)}>
            {servers.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </Field>
        {children}
        <Field label="Model">
          <ProviderSelect value={provider} onChange={setProvider} />
        </Field>
      </Form>
    </Card>
  );
}

function Ask({ servers }: { servers: ServerSummary[] }) {
  const [question, setQuestion] = useState('');
  return (
    <Start title="Ask about a server" submit="Ask" servers={servers} path="/ai/ask" body={{ question }}>
      <Field label="Question">
        <textarea
          className="control"
          rows={3}
          required
          minLength={5}
          maxLength={1000}
          placeholder="Why was the API slow this morning?"
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
        />
      </Field>
    </Start>
  );
}

function Report({ servers }: { servers: ServerSummary[] }) {
  const [period, setPeriod] = useState<'daily' | 'weekly'>('daily');
  return (
    <Start title="Write a report" submit="Write" servers={servers} path="/ai/reports" body={{ period }}>
      <div>
        <Segments
          label="Period"
          value={period}
          options={[
            { value: 'daily', label: 'Last 24 hours' },
            { value: 'weekly', label: 'Last 7 days' },
          ]}
          onChange={setPeriod}
        />
      </div>
    </Start>
  );
}
