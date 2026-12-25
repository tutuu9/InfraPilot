'use client';

import type { EnrollmentDto, ServerDetail } from '@infrapilot/contracts';
import { Copy, KeyRound, LoaderCircle } from 'lucide-react';
import { useParams } from 'next/navigation';
import { type ReactNode, useState } from 'react';
import { Button, Card, LinkButton, Notice, PageHeader, Pending } from '@/components/ui';
import { api, useApi, useSend } from '@/lib/api';
import { formatClock } from '@/lib/format';

function Code({ children }: { children: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="mt-2 flex items-start gap-1 rounded-lg bg-raised p-1">
      <pre className="min-w-0 flex-1 px-2 py-2 font-mono text-xs leading-relaxed break-all whitespace-pre-wrap">
        {children}
      </pre>
      <Button
        look="quiet"
        icon={Copy}
        onClick={async () => {
          await navigator.clipboard.writeText(children);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        }}
      >
        {copied ? 'Copied' : 'Copy'}
      </Button>
    </div>
  );
}

const Step = ({ number, title, children }: { number: number; title: string; children: ReactNode }) => (
  <li>
    <Card title={`${number}. ${title}`}>{children}</Card>
  </li>
);

export default function ConnectPage() {
  const { id } = useParams<{ id: string }>();
  const { data: server, error } = useApi<ServerDetail>(`/servers/${id}`, { every: 3_000 });
  const [connectedBefore] = useState(() => Date.now());
  const token = useSend(() => api<EnrollmentDto>(`/servers/${id}/enrollment`, { method: 'POST' }));
  if (!server) return <Pending error={error} />;

  // An agent that was already there does not count: the new one has a later enrolment.
  const joined = server.agent !== null && Date.parse(server.agent.enrolledAt) > connectedBefore;
  const origin = typeof location === 'undefined' ? '' : location.origin;
  return (
    <div className="max-w-2xl">
      <PageHeader
        title={`Connect ${server.name}`}
        lead="Three steps on the server. InfraPilot itself never logs in there."
      />
      {server.agent && !joined && (
        <div className="mb-4">
          <Notice tone="warning" title="An agent is already connected">
            <p>When a new one uses the token, the old agent loses its access.</p>
          </Notice>
        </div>
      )}
      <ol className="space-y-4">
        <Step number={1} title="Copy the agent files">
          <p>Get the InfraPilot repository onto the server and prepare the folder of the agent:</p>
          <Code>
            {[
              'cd InfraPilot/deploy/agent',
              'cp agent.example.toml agent.toml',
              'echo "DOCKER_GID=$(stat -c %g /var/run/docker.sock)" > .env',
            ].join('\n')}
          </Code>
          <p className="mt-3">
            Set this address in <code className="font-mono">agent.toml</code> and choose there what the agent
            may see:
          </p>
          <Code>{`[server]\nurl = "${origin}"`}</Code>
        </Step>
        <Step number={2} title="Give it a one-time token">
          {token.data ? (
            <>
              <p>
                Works once, until {formatClock(token.data.expiresAt)}. It is not shown again. Run this in the
                folder of the agent and paste the token when it asks:
              </p>
              <Code>docker compose run --rm agent enroll</Code>
              <Code>{token.data.token}</Code>
            </>
          ) : (
            <>
              <p className="mb-3">
                The agent trades the token for its own key, which never leaves the server.
              </p>
              <Button look="primary" icon={KeyRound} busy={token.isPending} onClick={() => token.mutate()}>
                Create the token
              </Button>
              {token.error && <p className="mt-2 text-critical-ink">{token.error.message}</p>}
            </>
          )}
        </Step>
        <Step number={3} title="Start it">
          <Code>docker compose up -d</Code>
          <div className="mt-3" role="status">
            {joined ? (
              <Notice tone="good" title="The agent is connected">
                <p>First metrics arrive within a few seconds.</p>
                <LinkButton href={`/servers/${id}`} look="primary" className="mt-2">
                  Open {server.name}
                </LinkButton>
              </Notice>
            ) : (
              <p className="flex items-center gap-2 text-muted">
                <LoaderCircle aria-hidden className="size-4 animate-spin" />
                Waiting for the agent
              </p>
            )}
          </div>
        </Step>
      </ol>
    </div>
  );
}
