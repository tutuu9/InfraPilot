'use client';

import { useEffect, useState } from 'react';
import { Card, Field, Form, PageHeader, Segments } from '@/components/ui';
import { api, useMe, useSend } from '@/lib/api';
import { applyTheme, readTheme, type Theme } from '@/lib/theme';

export default function AccountPage() {
  const { data: me } = useMe();
  const [theme, setTheme] = useState<Theme>('system');
  useEffect(() => setTheme(readTheme()), []);
  return (
    <div className="max-w-xl">
      <PageHeader title="Your account" lead={me && `${me.email}, ${me.role}`} />
      <div className="space-y-5">
        <Card title="Appearance">
          <Segments
            label="Appearance"
            value={theme}
            options={[
              { value: 'system', label: 'Like the system' },
              { value: 'light', label: 'Light' },
              { value: 'dark', label: 'Dark' },
            ]}
            onChange={(value) => {
              applyTheme(value);
              setTheme(value);
            }}
          />
        </Card>
        <Password />
      </div>
    </div>
  );
}

function Password() {
  const [currentPassword, setCurrent] = useState('');
  const [newPassword, setNew] = useState('');
  const save = useSend(
    () => api('/auth/password', { method: 'POST', body: { currentPassword, newPassword } }),
    () => {
      setCurrent('');
      setNew('');
    },
  );
  return (
    <Card title="Password">
      <Form submit="Change password" busy={save.isPending} error={save.error} onSubmit={() => save.mutate()}>
        <Field label="Current password">
          <input
            className="control"
            type="password"
            autoComplete="current-password"
            required
            value={currentPassword}
            onChange={(e) => setCurrent(e.target.value)}
          />
        </Field>
        <Field label="New password" hint="At least 12 characters. Your other sessions are signed out.">
          <input
            className="control"
            type="password"
            autoComplete="new-password"
            required
            minLength={12}
            value={newPassword}
            onChange={(e) => setNew(e.target.value)}
          />
        </Field>
      </Form>
      {save.isSuccess && (
        <p role="status" className="mt-2 text-right text-good-ink">
          Password changed
        </p>
      )}
    </Card>
  );
}
