import { Check, Copy, CornerDownLeft, RefreshCw, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { type Command, forgetCommands, getHistory, getServerHistory, type Server } from './bridge';
import { when } from './status';
import { Button, cx, message, Notice } from './ui';

/** More are found with the search; drawing a thousand rows would only make the window slow. */
const SHOWN = 200;

type Source = 'here' | 'server';
interface Loaded {
  entries: Command[];
  hidden: number;
}

/**
 * Commands of one server: those run in this window, and those the shell on the server remembers. With `insert` a
 * click puts a command into the terminal, without running it; otherwise it copies.
 */
export function History({
  server,
  recorded,
  insert,
  className,
}: {
  server: Server;
  /** Changes when a command was added. */
  recorded: number;
  insert?: (text: string) => void;
  className?: string;
}) {
  const [source, setSource] = useState<Source>('here');
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [clearing, setClearing] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    return source === 'here'
      ? { entries: await getHistory(server.id), hidden: 0 }
      : getServerHistory(server.id);
  }, [server.id, source]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a command run here changes only the list kept here
  useEffect(() => {
    let gone = false;
    load().then(
      (next) => !gone && setLoaded(next),
      (failure) => !gone && setError(message(failure)),
    );
    return () => {
      gone = true;
    };
  }, [load, source === 'here' && recorded]);

  const choose = (next: Source) => {
    if (next === source) return;
    setSource(next);
    setLoaded(null);
    setClearing(false);
  };
  const reload = () => {
    setLoaded(null);
    load().then(setLoaded, (failure) => setError(message(failure)));
  };
  const forget = (text: string | null) =>
    forgetCommands(server.id, text)
      .then(load)
      .then(
        (next) => {
          setLoaded(next);
          setClearing(false);
        },
        (failure) => setError(message(failure)),
      );

  const wanted = search.trim().toLowerCase();
  const found = loaded?.entries.filter(({ text }) => text.toLowerCase().includes(wanted)) ?? [];
  const shown = found.slice(0, SHOWN);

  return (
    <div className={cx('flex min-h-0 flex-col', className)}>
      <div className="@container p-3">
        <div className="grid gap-2 @lg:grid-cols-[17rem_1fr]">
          <fieldset className="grid grid-cols-2 gap-1 rounded-lg bg-raised p-1">
            <legend className="sr-only">Which commands</legend>
            {(['here', 'server'] as const).map((option) => (
              <button
                key={option}
                type="button"
                aria-pressed={source === option}
                onClick={() => choose(option)}
                className={cx(
                  'min-h-7 rounded-md px-2 text-[0.8125rem] font-medium',
                  source === option ? 'bg-surface shadow-sm' : 'text-muted hover:text-ink',
                )}
              >
                {option === 'here' ? 'Recorded here' : 'From the server'}
              </button>
            ))}
          </fieldset>
          <input
            type="search"
            className="control"
            aria-label="Search the commands"
            placeholder="Search"
            spellCheck={false}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2">
        {error ? (
          <div className="px-1.5">
            <Notice tone="critical" title="This did not work">
              {error}
            </Notice>
          </div>
        ) : !loaded ? (
          <div role="status" aria-label="Loading" className="animate-pulse space-y-2 px-1.5 pt-1">
            {['w-3/5', 'w-4/5', 'w-2/5', 'w-3/4'].map((width) => (
              <div key={width} className={cx('h-5 rounded bg-raised', width)} />
            ))}
          </div>
        ) : shown.length === 0 ? (
          <p className="px-1.5 pt-1 text-muted">
            {wanted
              ? 'No command matches.'
              : source === 'here'
                ? 'Commands you run in a terminal of this window appear here.'
                : 'The shell on this server remembers no commands.'}
          </p>
        ) : (
          <ol>
            {shown.map((entry, index) => {
              const date = entry.at === undefined ? null : when(entry.at);
              const before = shown[index - 1]?.at;
              const heading = date && (before === undefined || when(before).day !== date.day);
              return (
                // biome-ignore lint/suspicious/noArrayIndexKey: the same command stands there many times
                <li key={index}>
                  {heading && <h3 className="px-1.5 pt-2 pb-1 text-xs font-medium text-muted">{date.day}</h3>}
                  <Row
                    entry={entry}
                    time={date?.time}
                    insert={insert}
                    forget={source === 'here' ? () => void forget(entry.text) : undefined}
                  />
                </li>
              );
            })}
          </ol>
        )}
        {found.length > SHOWN && (
          <p className="px-1.5 pt-2 text-xs text-muted">
            {found.length - SHOWN} older ones are not shown. Search to find them.
          </p>
        )}
      </div>

      <div className="flex min-h-11 items-center justify-between gap-2 border-t border-line px-3 py-1 text-xs text-muted">
        {source === 'server' ? (
          <>
            <span>
              {loaded && loaded.hidden > 0
                ? `${loaded.hidden} ${loaded.hidden === 1 ? 'line' : 'lines'} with secrets not shown`
                : 'Only read, not stored here'}
            </span>
            <Button
              look="quiet"
              icon={RefreshCw}
              aria-label="Read again"
              title="Read again"
              onClick={reload}
            />
          </>
        ) : clearing ? (
          <>
            <span>Forget all commands of this server?</span>
            <span className="flex gap-1">
              <Button onClick={() => setClearing(false)}>Keep</Button>
              <Button look="danger" onClick={() => void forget(null)}>
                Forget
              </Button>
            </span>
          </>
        ) : (
          <>
            <span>Kept on this computer only</span>
            {loaded && loaded.entries.length > 0 && (
              <Button
                look="quiet"
                icon={Trash2}
                aria-label="Forget all commands"
                title="Forget all commands"
                onClick={() => setClearing(true)}
              />
            )}
          </>
        )}
      </div>
    </div>
  );
}

function Row({
  entry,
  time,
  insert,
  forget,
}: {
  entry: Command;
  time?: string;
  insert?: (text: string) => void;
  forget?: () => void;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = () =>
    navigator.clipboard.writeText(entry.text).then(
      () => setCopied(true),
      () => {},
    );
  const small = 'min-h-7! w-7! hover:bg-page!';
  return (
    <div className="group relative flex items-start rounded-md focus-within:bg-raised hover:bg-raised">
      <button
        type="button"
        title={insert ? 'Put into the terminal' : 'Copy'}
        onClick={() => (insert ? insert(entry.text) : void copy())}
        className="flex min-w-0 flex-1 items-start gap-2 rounded-md px-1.5 py-1 text-left"
      >
        <span className="min-w-0 flex-1">
          <span className="line-clamp-3 font-mono text-[0.8125rem] wrap-anywhere">{entry.text}</span>
          {entry.container && <span className="block truncate text-xs text-muted">in {entry.container}</span>}
        </span>
        {/* The buttons take the place of the time. */}
        <span
          className={cx(
            'shrink-0 pt-0.5 text-xs text-muted tabular-nums group-focus-within:invisible group-hover:invisible',
            copied && 'invisible',
          )}
        >
          {time}
        </span>
      </button>
      <span
        className={cx(
          'absolute top-0 right-0.5 flex rounded-md bg-raised opacity-0 group-focus-within:opacity-100 group-hover:opacity-100',
          copied && 'opacity-100',
        )}
      >
        {insert && <CornerDownLeft aria-hidden className="m-1.5 size-4 text-muted" />}
        <Button
          look="quiet"
          icon={copied ? Check : Copy}
          className={small}
          aria-label={copied ? 'Copied' : 'Copy the command'}
          title="Copy"
          onClick={() => void copy()}
        />
        {forget && (
          <Button
            look="quiet"
            icon={Trash2}
            className={small}
            aria-label="Forget this command"
            title="Forget this command"
            onClick={forget}
          />
        )}
      </span>
    </div>
  );
}
