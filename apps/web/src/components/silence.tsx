'use client';

import type { RuleDto, ServerSummary } from '@infrapilot/contracts';
import { useState } from 'react';
import { api, useApi, useCan, useMe, useSend } from '@/lib/api';
import { Dialog, Field, Form } from './ui';

export interface SilenceTarget {
  serverId?: string | null;
  ruleId?: string | null;
  subject?: string | null;
}
const TIMES = [
  [30, '30 minutes'],
  [60, '1 hour'],
  [240, '4 hours'],
  [1440, '1 day'],
  [10_080, '1 week'],
] as const;

/** Mutes messages for a while. Alerts and incidents are still recorded. */
export function SilenceDialog({ target, onClose }: { target: SilenceTarget | null; onClose: () => void }) {
  return (
    <Dialog title="Mute notifications" open={target !== null} onClose={onClose}>
      {target && <SilenceForm target={target} onClose={onClose} />}
    </Dialog>
  );
}

function SilenceForm({ target, onClose }: { target: SilenceTarget; onClose: () => void }) {
  const { data: servers } = useApi<ServerSummary[]>('/servers');
  const { data: rules } = useApi<RuleDto[]>('/rules');
  const { data: me } = useMe();
  const can = useCan();
  const mayMuteAll = can('admin') || me?.allServers;
  const [serverId, setServer] = useState(target.serverId ?? '');
  const [ruleId, setRule] = useState(target.ruleId ?? '');
  const [subject, setSubject] = useState(target.subject ?? '');
  const [minutes, setMinutes] = useState(60);
  const [reason, setReason] = useState('');
  const save = useSend(
    () =>
      api('/silences', {
        method: 'POST',
        body: {
          serverId: serverId || null,
          ruleId: ruleId || null,
          subject: subject.trim() || null,
          minutes,
          reason,
        },
      }),
    onClose,
  );
  return (
    <Form
      submit="Mute"
      busy={save.isPending}
      error={save.error}
      onSubmit={() => save.mutate()}
      onCancel={onClose}
    >
      <p className="text-muted">Alerts and incidents are still recorded. Only the messages stop.</p>
      <Field label="Server">
        <select
          className="control"
          required={!mayMuteAll}
          value={serverId}
          onChange={(e) => setServer(e.target.value)}
        >
          <option value="">{mayMuteAll ? 'Every server' : 'Choose a server'}</option>
          {servers?.map(({ id, name }) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Rule">
        <select className="control" value={ruleId} onChange={(e) => setRule(e.target.value)}>
          <option value="">Every rule</option>
          {rules?.map(({ id, name }) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Only for" hint="A container, disk or check. Leave empty for all of them.">
        <input
          className="control"
          maxLength={200}
          autoComplete="off"
          value={subject}
          onChange={(e) => setSubject(e.target.value)}
        />
      </Field>
      <Field label="How long">
        <select className="control" value={minutes} onChange={(e) => setMinutes(Number(e.target.value))}>
          {TIMES.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Reason">
        <input
          className="control"
          required
          maxLength={300}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
      </Field>
    </Form>
  );
}
