'use client';

import type { ServerDetail } from '@infrapilot/contracts';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { api, useSend } from '@/lib/api';
import { formatMoment } from '@/lib/format';
import { ServerForm, type ServerInput } from './server-form';
import { Button, Card, Confirm, LinkButton } from './ui';

export function ServerSettings({ server }: { server: ServerDetail }) {
  const router = useRouter();
  const [asking, setAsking] = useState<'revoke' | 'archive' | null>(null);
  const path = `/servers/${server.id}`;
  const save = useSend((body: ServerInput) => api(path, { method: 'PATCH', body }));
  const revoke = useSend(
    () => api(`${path}/agent`, { method: 'DELETE' }),
    () => setAsking(null),
  );
  const archive = useSend(
    () => api(path, { method: 'DELETE' }),
    () => router.push('/servers'),
  );
  return (
    <div className="grid gap-5 lg:grid-cols-2 lg:items-start">
      <Card title="Server">
        <ServerForm
          key={server.id}
          initial={server}
          submit="Save"
          busy={save.isPending}
          error={save.error}
          onSubmit={(input) => save.mutate(input)}
        />
        {save.isSuccess && (
          <p role="status" className="mt-2 text-right text-good-ink">
            Saved
          </p>
        )}
      </Card>
      <div className="space-y-5">
        <Card title="Agent">
          <p className="mb-3">
            {server.agent
              ? `Version ${server.agent.version}, connected since ${formatMoment(server.agent.enrolledAt)}.`
              : 'No agent is connected.'}
          </p>
          <div className="flex flex-wrap gap-2">
            <LinkButton href={`${path}/connect`}>
              {server.agent ? 'Replace the agent' : 'Connect the agent'}
            </LinkButton>
            {server.agent && (
              <Button look="danger" onClick={() => setAsking('revoke')}>
                Revoke its key
              </Button>
            )}
          </div>
        </Card>
        <Card title="Remove this server">
          <p className="mb-3 text-muted">
            Stops monitoring and hides the server. Its history stays until the retention period is over.
          </p>
          <Button look="danger" onClick={() => setAsking('archive')}>
            Remove {server.name}
          </Button>
        </Card>
      </div>
      <Confirm
        title="Revoke the key of this agent"
        submit="Revoke"
        open={asking === 'revoke'}
        busy={revoke.isPending}
        error={revoke.error}
        onConfirm={() => revoke.mutate()}
        onClose={() => setAsking(null)}
      >
        <p>The agent on {server.name} is locked out at once. To connect it again you need a new token.</p>
      </Confirm>
      <Confirm
        title={`Remove ${server.name}`}
        submit="Remove"
        open={asking === 'archive'}
        busy={archive.isPending}
        error={archive.error}
        onConfirm={() => archive.mutate()}
        onClose={() => setAsking(null)}
      >
        <p>Its agent is locked out and its alerts stop. Remember to stop the agent on the server itself.</p>
      </Confirm>
    </div>
  );
}
