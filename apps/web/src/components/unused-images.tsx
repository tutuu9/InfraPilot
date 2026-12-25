'use client';

import { formatValue, type UnusedImage } from '@infrapilot/contracts';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { api, useApi, useSend } from '@/lib/api';
import { formatDay, plural } from '@/lib/format';
import { Button, Card, Check, Field, Form, Notice } from './ui';

/** Lists images no container uses and asks for their removal. Volumes are never touched. */
export function UnusedImages({ serverId }: { serverId: string }) {
  const [wanted, setWanted] = useState(false);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [reason, setReason] = useState('Free disk space');
  const router = useRouter();
  const { data, error, isFetching, refetch } = useApi<UnusedImage[]>(
    wanted ? `/servers/${serverId}/unused-images` : null,
    { every: 0 },
  );
  const propose = useSend(
    () =>
      api('/actions', {
        method: 'POST',
        body: { serverId, action: { kind: 'image_prune', imageIds: [...chosen] }, reason },
      }),
    () => router.push('/approvals'),
  );
  const size =
    data?.filter((image) => chosen.has(image.id)).reduce((sum, image) => sum + image.sizeBytes, 0) ?? 0;
  return (
    <Card title="Unused Docker images">
      {error && <Notice tone="warning" title={error.message} />}
      {!data ? (
        <>
          <p className="mb-3 text-muted">
            Images that no container uses, not even a stopped one. Volumes are never part of a clean-up.
          </p>
          <Button busy={isFetching} onClick={() => (wanted ? refetch() : setWanted(true))}>
            Look for unused images
          </Button>
        </>
      ) : data.length === 0 ? (
        <p>There are none that are old enough to remove.</p>
      ) : (
        <Form
          submit={`Ask to delete ${plural(chosen.size, 'image')}`}
          busy={propose.isPending}
          error={propose.error}
          onSubmit={() => chosen.size > 0 && propose.mutate()}
        >
          <ul className="max-h-80 divide-y divide-line overflow-y-auto rounded-lg border border-line px-3">
            {data.map((image) => (
              <li key={image.id}>
                <Check
                  checked={chosen.has(image.id)}
                  onChange={(e) => {
                    const next = new Set(chosen);
                    if (e.target.checked) next.add(image.id);
                    else next.delete(image.id);
                    setChosen(next);
                  }}
                  label={
                    <>
                      <span className="break-all">{image.tags.join(', ') || 'untagged'}</span>
                      <span className="block text-muted">
                        {formatValue(image.sizeBytes, 'bytes')}, built {formatDay(image.created * 1000)},{' '}
                        <span className="font-mono text-xs">{image.id.slice(7, 19)}</span>
                      </span>
                    </>
                  }
                />
              </li>
            ))}
          </ul>
          <p className="text-muted">
            Frees up to {formatValue(size, 'bytes')}. Shared layers can make it less.
          </p>
          <Field label="Reason">
            <input
              className="control"
              required
              maxLength={500}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
          </Field>
        </Form>
      )}
    </Card>
  );
}
