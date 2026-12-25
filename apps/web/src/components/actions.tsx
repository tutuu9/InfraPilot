'use client';

import {
  type ActionDto,
  type ActionStatus,
  type ActionVerb,
  formatDuration,
  type ServiceDto,
} from '@infrapilot/contracts';
import {
  Bot,
  CircleCheck,
  CircleSlash,
  CircleX,
  Clock,
  LoaderCircle,
  type LucideIcon,
  UserRound,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { api, useCan, useSend } from '@/lib/api';
import { usefulVerbs } from '@/lib/verbs';
import { Ago, Button, Dialog, Field, Form, Status, TextLink } from './ui';

const STATUS: Record<
  ActionStatus,
  { label: string; tone: 'good' | 'critical' | 'warning' | 'info' | 'muted'; icon: LucideIcon }
> = {
  proposed: { label: 'Waiting for approval', tone: 'warning', icon: Clock },
  approved: { label: 'Approved, sending', tone: 'info', icon: LoaderCircle },
  running: { label: 'Running', tone: 'info', icon: LoaderCircle },
  succeeded: { label: 'Done', tone: 'good', icon: CircleCheck },
  failed: { label: 'Failed', tone: 'critical', icon: CircleX },
  rejected: { label: 'Rejected', tone: 'muted', icon: CircleSlash },
  expired: { label: 'Expired', tone: 'muted', icon: Clock },
};

export const isPending = (action: ActionDto) =>
  action.status === 'proposed' && Date.parse(action.expiresAt) > Date.now();
export const isActive = (action: ActionDto) => ['approved', 'running'].includes(action.status);

/** Seconds until a moment, counted down on screen. */
function useCountdown(until: string): number {
  const left = () => Math.max(0, Math.round((Date.parse(until) - Date.now()) / 1000));
  const [seconds, setSeconds] = useState(left);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `left` only depends on `until`
  useEffect(() => {
    setSeconds(left());
    const timer = setInterval(() => setSeconds(left()), 1000);
    return () => clearInterval(timer);
  }, [until]);
  return seconds;
}

function Expiry({ action }: { action: ActionDto }) {
  const left = useCountdown(action.expiresAt);
  return <>{left > 0 ? `expires in ${formatDuration(left)}` : 'expired'}</>;
}

/** One proposal with everything the approver has to know, exactly as the server recorded it. */
export function ActionCard({ action, showIncident = false }: { action: ActionDto; showIncident?: boolean }) {
  const can = useCan();
  const [approving, setApproving] = useState(false);
  const reject = useSend(() => api(`/actions/${action.id}/reject`, { method: 'POST' }));
  const pending = isPending(action);
  const { label, tone, icon } = STATUS[action.status === 'proposed' && !pending ? 'expired' : action.status];
  const Origin = action.origin === 'assistant' ? Bot : UserRound;
  return (
    <article className="px-4 py-3" id={`action-${action.id}`}>
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1 basis-72">
          <h3 className="font-semibold break-words">{action.summary}</h3>
          <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-muted">
            <Origin aria-hidden className="size-4" />
            {action.origin === 'assistant'
              ? 'Suggested by the assistant'
              : `Proposed by ${action.proposedBy ?? 'a former user'}`}
            <span>
              <Ago at={action.createdAt} />
              {pending && (
                <>
                  , <Expiry action={action} />
                </>
              )}
            </span>
            {showIncident && action.incidentId && (
              <TextLink href={`/incidents/${action.incidentId}`}>Open incident</TextLink>
            )}
          </p>
        </div>
        <Status tone={tone} icon={icon}>
          {label}
        </Status>
      </div>
      <p className="mt-2 break-words">{action.reason}</p>
      <Details items={action.details} />
      {action.outcome && <p className="mt-2 break-words">Result: {action.outcome}</p>}
      {action.decidedBy && (
        <p className="mt-1 text-muted">
          {action.status === 'rejected' ? 'Rejected' : 'Approved'} by {action.decidedBy}{' '}
          {action.decidedAt && <Ago at={action.decidedAt} />}
        </p>
      )}
      {pending && can('operator') && (
        <div className="mt-3 flex flex-wrap gap-2">
          <Button look="primary" onClick={() => setApproving(true)}>
            Review and approve
          </Button>
          <Button busy={reject.isPending} onClick={() => reject.mutate()}>
            Reject
          </Button>
          {reject.error && <p className="self-center text-critical-ink">{reject.error.message}</p>}
        </div>
      )}
      <ApproveDialog action={action} open={approving} onClose={() => setApproving(false)} />
    </article>
  );
}

const Details = ({ items }: { items: string[] }) => (
  <ul className="mt-2 max-h-48 list-disc space-y-0.5 overflow-y-auto pl-5 text-muted">
    {items.map((detail) => (
      <li key={detail} className="break-words">
        {detail}
      </li>
    ))}
  </ul>
);

function ApproveDialog({ action, open, onClose }: { action: ActionDto; open: boolean; onClose: () => void }) {
  const [password, setPassword] = useState('');
  const approve = useSend(
    () =>
      api(`/actions/${action.id}/approve`, {
        method: 'POST',
        body: { password, paramsHash: action.paramsHash },
      }),
    () => close(),
  );
  const close = () => {
    setPassword('');
    approve.reset();
    onClose();
  };
  return (
    <Dialog title="Approve this action" open={open} onClose={close}>
      <Form
        submit="Approve and run"
        look="danger"
        busy={approve.isPending}
        error={approve.error}
        onSubmit={() => approve.mutate()}
        onCancel={close}
      >
        <div className="rounded-lg bg-raised p-3">
          <p className="font-semibold break-words">{action.summary}</p>
          <Details items={action.details} />
        </div>
        <p className="break-words">
          <span className="text-muted">Reason:</span> {action.reason}
        </p>
        <p className="text-muted">
          The agent runs exactly this, once, and only if the state has not changed since. This request{' '}
          <Expiry action={action} />.
        </p>
        <Field label="Your password">
          <input
            className="control"
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field>
      </Form>
    </Dialog>
  );
}

const VERB: Record<ActionVerb, string> = { restart: 'Restart', start: 'Start', stop: 'Stop' };

/** Asks for an action. It still has to be approved afterwards. */
export function ProposeDialog({
  serverId,
  container,
  verb,
  onClose,
}: {
  serverId: string;
  container: string;
  verb: ActionVerb | null;
  onClose: () => void;
}) {
  const [reason, setReason] = useState('');
  const propose = useSend(
    () =>
      api<{ id: string }>('/actions', {
        method: 'POST',
        body: { serverId, action: { kind: `container_${verb}`, container }, reason },
      }),
    () => location.assign('/approvals'),
  );
  return (
    <Dialog title={verb ? `${VERB[verb]} ${container}` : ''} open={verb !== null} onClose={onClose}>
      <Form
        submit="Send for approval"
        busy={propose.isPending}
        error={propose.error}
        onSubmit={() => propose.mutate()}
        onCancel={onClose}
      >
        <p className="text-muted">
          Nothing happens yet. The request appears under Approvals, where it is confirmed with a password.
        </p>
        <Field label="Reason">
          <textarea
            className="control"
            rows={3}
            required
            maxLength={500}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </Field>
      </Form>
    </Dialog>
  );
}

export function VerbButtons({ service }: { service: ServiceDto }) {
  const verbs = usefulVerbs(service);
  const [verb, setVerb] = useState<ActionVerb | null>(null);
  const can = useCan();
  if (verbs.length === 0 || !can('operator')) return null;
  return (
    <span className="-my-2 -ml-3 flex flex-wrap gap-1">
      {verbs.map((v) => (
        <Button key={v} look="quiet" onClick={() => setVerb(v)}>
          {VERB[v]}
        </Button>
      ))}
      <ProposeDialog
        serverId={service.serverId}
        container={service.name}
        verb={verb}
        onClose={() => setVerb(null)}
      />
    </span>
  );
}
