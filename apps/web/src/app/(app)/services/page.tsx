'use client';

import type { WatchedDto } from '@infrapilot/contracts';
import { useState } from 'react';
import { BackupTable, CheckTable, ServiceTable } from '@/components/server';
import { PageHeader, Pending, Segments } from '@/components/ui';
import { useApi } from '@/lib/api';

export default function ServicesPage() {
  const { data, error } = useApi<WatchedDto>('/services');
  const [show, setShow] = useState<'all' | 'problems'>('all');
  const [server, setServer] = useState('');
  const [text, setText] = useState('');
  if (!data) {
    return (
      <>
        <PageHeader title="Services" />
        <Pending error={error} />
      </>
    );
  }
  const { services, checks, backups } = data;
  const servers = [...new Map([...services, ...checks, ...backups].map((x) => [x.serverId, x.serverName]))];
  const wanted = text.trim().toLowerCase();
  const visible = (item: { serverId: string }, ok: boolean, ...words: (string | null)[]) =>
    (server === '' || item.serverId === server) &&
    (show === 'all' || !ok) &&
    words.some((word) => word?.toLowerCase().includes(wanted));
  return (
    <>
      <PageHeader title="Services" lead="Containers, units, checks and backups of every server." />
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Segments
          label="Show"
          value={show}
          options={[
            { value: 'all', label: 'All' },
            { value: 'problems', label: 'Only problems' },
          ]}
          onChange={setShow}
        />
        {servers.length > 1 && (
          <select
            className="control w-auto"
            aria-label="Server"
            value={server}
            onChange={(e) => setServer(e.target.value)}
          >
            <option value="">All servers</option>
            {servers.map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        )}
        <input
          type="search"
          className="control w-auto grow sm:max-w-64"
          placeholder="Name, image or target"
          aria-label="Search"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
      </div>
      <div className="space-y-5">
        <ServiceTable services={services.filter((s) => visible(s, s.healthy, s.name, s.image))} showServer />
        <CheckTable checks={checks.filter((c) => visible(c, c.ok, c.id, c.target))} showServer />
        <BackupTable backups={backups.filter((b) => visible(b, b.ok, b.id))} showServer />
      </div>
    </>
  );
}
