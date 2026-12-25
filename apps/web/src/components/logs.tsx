'use client';

import type { LogDto, LogLevel } from '@infrapilot/contracts';
import { useInfiniteQuery } from '@tanstack/react-query';
import { useDeferredValue, useState } from 'react';
import { type ApiFailure, api, query } from '@/lib/api';
import { formatDay, formatFull, formatPrecise } from '@/lib/format';
import { Button, Card, cx, Empty, Pending } from './ui';

const LEVELS: Record<LogLevel, string> = {
  debug: 'text-muted',
  info: 'text-muted',
  warn: 'text-warning-ink',
  error: 'text-critical-ink',
  fatal: 'text-critical-ink font-semibold',
};

/** Redacted log lines, newest first. They are shown as text: whatever is in them, nothing gets rendered. */
export function Logs({ serverId }: { serverId: string }) {
  const [text, setText] = useState('');
  const [level, setLevel] = useState('');
  const [source, setSource] = useState('');
  const q = useDeferredValue(text.trim());
  const { data, error, hasNextPage, fetchNextPage, isFetchingNextPage, isPlaceholderData } = useInfiniteQuery<
    { items: LogDto[]; sources: string[] },
    ApiFailure
  >({
    queryKey: ['logs', serverId, q, level, source],
    queryFn: ({ pageParam, signal }) =>
      api(`/servers/${serverId}/logs${query({ q, level, source, to: pageParam as string | null })}`, {
        signal,
      }),
    initialPageParam: null,
    getNextPageParam: (last) => (last.items.length >= 200 ? before(last.items.at(-1)!.ts) : undefined),
    refetchInterval: (current) => ((current.state.data?.pages.length ?? 0) > 1 ? false : 10_000),
    placeholderData: (previous) => previous,
  });
  const lines = data?.pages.flatMap((page) => page.items) ?? [];
  const filtered = q !== '' || level !== '' || source !== '';
  return (
    <>
      <div className="mb-3 grid gap-2 sm:grid-cols-[minmax(0,20rem)_auto_auto] sm:justify-start">
        <input
          type="search"
          className="control"
          placeholder="Text in the message"
          aria-label="Search the logs"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <select
          className="control"
          aria-label="Lowest level"
          value={level}
          onChange={(e) => setLevel(e.target.value)}
        >
          <option value="">All levels</option>
          <option value="warn">Warnings and worse</option>
          <option value="error">Errors only</option>
        </select>
        <select
          className="control"
          aria-label="Source"
          value={source}
          onChange={(e) => setSource(e.target.value)}
        >
          <option value="">All sources</option>
          {data?.pages[0]?.sources.map((name) => (
            <option key={name}>{name}</option>
          ))}
        </select>
      </div>
      <Card flush className={cx('transition-opacity', isPlaceholderData && 'opacity-50')}>
        {!data ? (
          <Pending error={error} rows={6} />
        ) : lines.length === 0 ? (
          <Empty title={filtered ? 'No line matches' : 'No log lines in the last 24 hours'}>
            {!filtered && (
              <p>The agent only sends the files and containers listed under [logs] in its configuration.</p>
            )}
          </Empty>
        ) : (
          <ol className="divide-y divide-line">
            {lines.map((line) => (
              <li
                key={line.id}
                className="grid gap-x-3 px-4 py-1.5 font-mono text-xs leading-relaxed md:grid-cols-[8.5rem_3rem_11rem_1fr]"
              >
                <span className="flex gap-3 md:contents">
                  <time dateTime={line.ts} title={formatFull(line.ts)} className="text-muted">
                    {formatDay(line.ts)} {formatPrecise(line.ts)}
                  </time>
                  <span className={LEVELS[line.level]}>{line.level}</span>
                  <span className="truncate text-muted" title={line.source}>
                    {line.source}
                  </span>
                </span>
                <span className="min-w-0 break-words whitespace-pre-wrap">
                  {line.message}
                  {line.count > 1 && <span className="text-muted"> (×{line.count})</span>}
                </span>
              </li>
            ))}
          </ol>
        )}
      </Card>
      {hasNextPage && (
        <div className="mt-3 text-center">
          <Button busy={isFetchingNextPage} onClick={() => fetchNextPage()}>
            Older lines
          </Button>
        </div>
      )}
    </>
  );
}

/** The next page ends just before the oldest line shown. */
const before = (ts: string) => new Date(Date.parse(ts) - 1).toISOString();
