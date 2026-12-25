'use client';

import type { RuleDto, SilenceDto } from '@infrapilot/contracts';
import { BellOff, Pencil, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { RuleDialog } from '@/components/rule-form';
import { SilenceDialog } from '@/components/silence';
import {
  Button,
  Card,
  Confirm,
  Empty,
  PageHeader,
  Pending,
  SeverityMark,
  Status,
  Tag,
} from '@/components/ui';
import { api, useApi, useCan, useSend } from '@/lib/api';
import { formatMoment } from '@/lib/format';
import { describeRule, ruleSeverity } from '@/lib/rules';

export default function RulesPage() {
  const { data: rules, error } = useApi<RuleDto[]>('/rules');
  const can = useCan();
  const [editing, setEditing] = useState<RuleDto | 'new' | null>(null);
  const [deleting, setDeleting] = useState<RuleDto | null>(null);
  const toggle = useSend(({ id, name, serverId, spec, enabled }: RuleDto) =>
    api(`/rules/${id}`, { method: 'PUT', body: { name, serverId, spec, enabled: !enabled } }),
  );
  const remove = useSend(
    () => api(`/rules/${deleting!.id}`, { method: 'DELETE' }),
    () => setDeleting(null),
  );
  return (
    <>
      <PageHeader title="Alert rules" lead="When a rule fires you get one message, not one per measurement.">
        {can('admin') && (
          <Button look="primary" icon={Plus} onClick={() => setEditing('new')}>
            Add a rule
          </Button>
        )}
      </PageHeader>
      <div className="space-y-5">
        <Card flush>
          {!rules ? (
            <Pending error={error} rows={6} />
          ) : rules.length === 0 ? (
            <Empty title="There are no rules, so nothing can alert you" />
          ) : (
            <ul className="divide-y divide-line">
              {rules.map((rule) => (
                <li
                  key={rule.id}
                  className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3"
                >
                  <div className="min-w-0 flex-1 basis-80">
                    <p className="flex flex-wrap items-center gap-x-2 font-medium">
                      <span className={rule.enabled ? 'break-words' : 'break-words text-muted'}>
                        {rule.name}
                      </span>
                      {!rule.enabled && <Tag>off</Tag>}
                      {rule.serverName && <Tag>{rule.serverName}</Tag>}
                    </p>
                    <p className="break-words text-muted">{describeRule(rule.spec)}</p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {rule.firingCount > 0 ? (
                      <Status tone={ruleSeverity(rule.spec)}>Firing: {rule.firingCount}</Status>
                    ) : (
                      <SeverityMark severity={ruleSeverity(rule.spec)} />
                    )}
                    {can('admin') && (
                      <>
                        <Button
                          look="quiet"
                          busy={toggle.isPending && toggle.variables?.id === rule.id}
                          onClick={() => toggle.mutate(rule)}
                        >
                          Turn {rule.enabled ? 'off' : 'on'}
                        </Button>
                        <Button
                          look="quiet"
                          icon={Pencil}
                          aria-label={`Edit ${rule.name}`}
                          onClick={() => setEditing(rule)}
                        />
                        <Button
                          look="quiet"
                          icon={Trash2}
                          aria-label={`Delete ${rule.name}`}
                          onClick={() => setDeleting(rule)}
                        />
                      </>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Silences />
      </div>
      <RuleDialog rule={editing} onClose={() => setEditing(null)} />
      <Confirm
        title="Delete this rule"
        submit="Delete"
        open={deleting !== null}
        busy={remove.isPending}
        error={remove.error}
        onConfirm={() => remove.mutate()}
        onClose={() => setDeleting(null)}
      >
        <p>
          <strong>{deleting?.name}</strong> stops working at once and its open alerts are closed. This cannot
          be undone; turning the rule off can.
        </p>
      </Confirm>
    </>
  );
}

function Silences() {
  const { data, error } = useApi<SilenceDto[]>('/silences');
  const can = useCan();
  const [adding, setAdding] = useState(false);
  const end = useSend((id: string) => api(`/silences/${id}`, { method: 'DELETE' }));
  return (
    <Card
      title="Muted notifications"
      flush
      aside={
        can('operator') && (
          <Button icon={BellOff} onClick={() => setAdding(true)}>
            Mute
          </Button>
        )
      }
    >
      {!data ? (
        <Pending error={error} rows={1} />
      ) : data.length === 0 ? (
        <p className="px-4 pb-3 text-muted">Nothing is muted.</p>
      ) : (
        <ul className="divide-y divide-line">
          {data.map((silence) => (
            <li key={silence.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
              <div className="min-w-0">
                <p className="font-medium break-words">
                  {[silence.ruleName ?? 'Every rule', silence.subject, silence.serverName ?? 'every server']
                    .filter(Boolean)
                    .join(', ')}
                </p>
                <p className="break-words text-muted">
                  {silence.reason}. Until {formatMoment(silence.endsAt)}
                  {silence.createdBy && `, by ${silence.createdBy}`}
                </p>
              </div>
              {can('operator') && (
                <Button
                  look="quiet"
                  busy={end.isPending && end.variables === silence.id}
                  onClick={() => end.mutate(silence.id)}
                >
                  Unmute
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      <SilenceDialog target={adding ? {} : null} onClose={() => setAdding(false)} />
    </Card>
  );
}
