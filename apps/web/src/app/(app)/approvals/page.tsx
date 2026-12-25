'use client';

import type { ActionDto } from '@infrapilot/contracts';
import { ActionCard, isActive, isPending } from '@/components/actions';
import { Card, Empty, PageHeader, Pending } from '@/components/ui';
import { useApi } from '@/lib/api';

export default function ApprovalsPage() {
  const { data, error } = useApi<ActionDto[]>('/actions', { every: 3_000 });
  const open = data?.filter((action) => isPending(action) || isActive(action)) ?? [];
  const past = data?.filter((action) => !open.includes(action)) ?? [];
  const list = (actions: ActionDto[]) => (
    <div className="divide-y divide-line">
      {actions.map((action) => (
        <ActionCard key={action.id} action={action} showIncident />
      ))}
    </div>
  );
  return (
    <>
      <PageHeader
        title="Approvals"
        lead="Nothing on a server changes until a person confirms it here with their password."
      />
      {!data ? (
        <Pending error={error} />
      ) : (
        <div className="space-y-5">
          <Card title="Waiting" flush>
            {open.length === 0 ? (
              <Empty title="Nothing to decide">
                <p>Proposals from the assistant and from your team appear here for ten minutes.</p>
              </Empty>
            ) : (
              list(open)
            )}
          </Card>
          {past.length > 0 && (
            <Card title="Earlier" flush>
              {list(past)}
            </Card>
          )}
        </div>
      )}
    </>
  );
}
