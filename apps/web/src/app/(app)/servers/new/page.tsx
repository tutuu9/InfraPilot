'use client';

import { useRouter } from 'next/navigation';
import { ServerForm, type ServerInput } from '@/components/server-form';
import { Card, PageHeader } from '@/components/ui';
import { api, useSend } from '@/lib/api';

export default function NewServerPage() {
  const router = useRouter();
  const create = useSend(
    (body: ServerInput) => api<{ id: string }>('/servers', { method: 'POST', body }),
    ({ id }) => router.push(`/servers/${id}/connect`),
  );
  return (
    <div className="max-w-xl">
      <PageHeader title="Add a server" lead="Next you get a one-time token for the agent." />
      <Card>
        <ServerForm
          submit="Continue"
          busy={create.isPending}
          error={create.error}
          onSubmit={(input) => create.mutate(input)}
        />
      </Card>
    </div>
  );
}
