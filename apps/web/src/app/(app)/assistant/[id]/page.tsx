'use client';

import type { InvestigationDetail } from '@infrapilot/contracts';
import { useParams } from 'next/navigation';
import { Analysis } from '@/components/report';
import { Card, PageHeader, Pending, TextLink } from '@/components/ui';
import { useApi } from '@/lib/api';

const TITLE = {
  incident: 'Incident analysis',
  question: 'Answer',
  daily: 'Daily report',
  weekly: 'Weekly report',
};

export default function AnalysisPage() {
  const { id } = useParams<{ id: string }>();
  const { data, error } = useApi<InvestigationDetail>(`/investigations/${id}`, { every: 3_000 });
  if (!data) return <Pending error={error} />;
  return (
    <div className="max-w-4xl">
      <PageHeader
        title={TITLE[data.kind]}
        above={<TextLink href="/assistant">All analyses</TextLink>}
        lead={
          <p>
            About <TextLink href={`/servers/${data.serverId}`}>{data.serverName}</TextLink>
          </p>
        }
      />
      <Card>
        <Analysis id={id} />
      </Card>
    </div>
  );
}
