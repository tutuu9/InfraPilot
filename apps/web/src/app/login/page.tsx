'use client';

import { useSearchParams } from 'next/navigation';
import { Suspense, useState } from 'react';
import { Logo } from '@/components/logo';
import { Field, Form } from '@/components/ui';
import { api, useSend } from '@/lib/api';
import { inside } from '@/lib/paths';

function Login() {
  const next = inside(useSearchParams().get('next'));
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const login = useSend(
    () => api('/auth/login', { method: 'POST', body: { email, password } }),
    () => location.assign(next),
  );
  return (
    <main className="grid min-h-dvh place-items-center p-4">
      <title>Sign in · InfraPilot</title>
      <div className="w-full max-w-sm">
        <Logo className="mb-6 justify-center text-lg" />
        <div className="rounded-xl border border-line bg-surface p-5">
          <h1 className="mb-4 text-lg font-semibold">Sign in</h1>
          <Form submit="Sign in" busy={login.isPending} error={login.error} onSubmit={() => login.mutate()}>
            <Field label="Email">
              <input
                className="control"
                type="email"
                autoComplete="username"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </Field>
            <Field label="Password">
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
        </div>
      </div>
    </main>
  );
}

export default function LoginPage() {
  return (
    <Suspense>
      <Login />
    </Suspense>
  );
}
