import {
  LayoutDashboard,
  LayoutGrid,
  LoaderCircle,
  Plus,
  Server as ServerIcon,
  SquareTerminal,
  X,
} from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import {
  getOverview,
  type Overview,
  onClosing,
  onLeaving,
  onShow,
  openDashboard,
  type Purpose,
  type Server,
  startMonitoring,
  stopMonitoring,
} from './bridge';
import {
  type Change,
  ChangeDialog,
  ClosingDialog,
  InstallDialog,
  PasswordDialog,
  ServerDialog,
} from './dialogs';
import { fitting, type Shortcut, shortcut, storedSize, storeSize, USUAL_SIZE } from './keys';
import { type Act, AllServers, ServerPage } from './pages';
import { describe, numbered, type Tone } from './status';
import { type Link, type TerminalTab, TerminalView } from './terminal';
import { Button, cx, message, Notice, sentence } from './ui';

type Open =
  | { kind: 'add' | 'password' | 'closing' }
  | { kind: 'edit' | 'monitor'; server: string }
  | { kind: 'change'; server: string; change: Change };

const PAGE = 'page';
const HISTORY_OPEN = 'history-open';
/** Fewer servers are found faster with the eyes. */
const MANY = 6;

function useOverview() {
  const [state, setState] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(
    () =>
      getOverview().then(
        (next) => {
          setState(next);
          setError(null);
        },
        (failure) => setError(message(failure)),
      ),
    [],
  );
  useEffect(() => {
    // The next question waits for the answer, however long that takes.
    let timer: ReturnType<typeof setTimeout>;
    let gone = false;
    const loop = async () => {
      await refresh();
      if (!gone) timer = setTimeout(loop, 3000);
    };
    loop();
    return () => {
      gone = true;
      clearTimeout(timer);
    };
  }, [refresh]);
  return { state, error, refresh };
}

const title = (server: Server, purpose: Purpose) =>
  purpose.kind === 'shell'
    ? server.name
    : `${purpose.container} ${purpose.kind === 'logs' ? 'logs' : 'shell'}`;

export function App() {
  const { state, error, refresh } = useOverview();
  const [selected, setSelected] = useState<string | null>(null);
  const [tabs, setTabs] = useState<TerminalTab[]>([]);
  const [active, setActive] = useState(PAGE);
  const [open, setOpen] = useState<Open | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [fontSize, setFontSize] = useState(storedSize);
  const [finding, setFinding] = useState(false);
  const [filter, setFilter] = useState('');
  const [links, setLinks] = useState<Record<string, Link>>({});
  const [history, setHistory] = useState(() => localStorage.getItem(HISTORY_OPEN) === 'yes');
  const [recorded, setRecorded] = useState(0);
  const shortcuts = useRef<(pressed: Shortcut) => void>(() => {});

  useEffect(() => {
    // Before the terminal sees the key, which would send it to the server.
    const press = (event: KeyboardEvent) => {
      const pressed = shortcut(event);
      if (!pressed || document.querySelector('dialog[open]')) return;
      event.preventDefault();
      event.stopPropagation();
      shortcuts.current(pressed);
    };
    // The menu of the browser offers to reload the page, which would end every terminal.
    const menu = (event: MouseEvent) => {
      if (!(event.target instanceof HTMLInputElement)) event.preventDefault();
    };
    window.addEventListener('keydown', press, true);
    window.addEventListener('contextmenu', menu);
    return () => {
      window.removeEventListener('keydown', press, true);
      window.removeEventListener('contextmenu', menu);
    };
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a search belongs to the tab it was opened in
  useEffect(() => setFinding(false), [active]);

  useEffect(() => {
    const listening = [
      onClosing(() => setOpen({ kind: 'closing' })),
      onLeaving(() => setLeaving(true)),
      onShow((id) => {
        setSelected(id);
        setActive(PAGE);
      }),
    ];
    return () => {
      for (const stop of listening) void stop.then((end) => end());
    };
  }, []);

  if (!state) {
    return (
      <div className="grid h-full place-items-center p-8">
        {error ? (
          <Notice tone="critical" title="InfraPilot cannot start">
            {error}
          </Notice>
        ) : (
          <LoaderCircle role="status" aria-label="Loading" className="size-6 animate-spin text-muted" />
        )}
      </div>
    );
  }

  const find = (id: string | null) => state.servers.find((server) => server.id === id);
  const page = find(selected);
  const close = () => {
    setOpen(null);
    void refresh();
  };
  const report = (work: Promise<unknown>) =>
    work
      .then(
        () => setFailure(null),
        (reason) => setFailure(message(reason)),
      )
      .then(refresh);
  const go = (id: string | null) => {
    setSelected(id);
    setActive(PAGE);
  };
  const closeTab = (id: string) => {
    const index = tabs.findIndex((tab) => tab.id === id);
    const rest = tabs.filter((tab) => tab.id !== id);
    setTabs(rest);
    if (active === id) setActive((rest[index] ?? rest[index - 1])?.id ?? PAGE);
  };
  const act: Act = {
    terminal: (server, purpose = { kind: 'shell' }) => {
      const name = numbered(
        title(server, purpose),
        tabs.map((tab) => tab.title),
      );
      const tab = { id: crypto.randomUUID(), server: server.id, title: name, purpose };
      setTabs([...tabs, tab]);
      setActive(tab.id);
    },
    show: go,
    add: () => setOpen({ kind: 'add' }),
    edit: (server) => setOpen({ kind: 'edit', server: server.id }),
    monitor: (server) => setOpen({ kind: 'monitor', server: server.id }),
    change: (server, change) => setOpen({ kind: 'change', server: server.id, change }),
    start: () => void report(startMonitoring()),
  };
  const resize = (size: number) => {
    setFontSize(fitting(size));
    storeSize(fitting(size));
  };
  const showHistory = (shown: boolean) => {
    setHistory(shown);
    localStorage.setItem(HISTORY_OPEN, shown ? 'yes' : 'no');
  };
  const turn = (by: number) => {
    const all = [PAGE, ...tabs.map((tab) => tab.id)];
    setActive(all[(all.indexOf(active) + by + all.length) % all.length] ?? PAGE);
  };
  const current = tabs.find((tab) => tab.id === active);
  shortcuts.current = (pressed) => {
    const server = subjectOfTab;
    if (pressed === 'next-tab') turn(1);
    else if (pressed === 'previous-tab') turn(-1);
    else if (pressed === 'new-terminal' && server) act.terminal(server);
    else if (pressed === 'close-tab' && current) closeTab(current.id);
    else if (pressed === 'find' && current) setFinding(true);
    else if (pressed === 'history' && current) showHistory(!history);
    else if (pressed === 'larger') resize(fontSize + 1);
    else if (pressed === 'smaller') resize(fontSize - 1);
    else if (pressed === 'usual-size') resize(USUAL_SIZE);
  };
  const subjectOfTab = find(current?.server ?? selected);
  const filtered = state.servers.length > MANY;
  const wanted = filtered ? filter.trim().toLowerCase() : '';
  const listed = state.servers.filter(({ name, address }) =>
    `${name} ${address}`.toLowerCase().includes(wanted),
  );
  const subject = open && 'server' in open ? find(open.server) : undefined;

  return (
    <div className="grid h-full grid-cols-[17rem_minmax(0,1fr)]">
      <aside className="flex min-h-0 flex-col border-r border-line bg-surface">
        <div className="flex items-center gap-2.5 px-4 pt-4 pb-3 font-semibold tracking-tight">
          <svg viewBox="0 0 32 32" className="size-7 shrink-0" aria-hidden="true">
            <rect width="32" height="32" rx="8" className="fill-accent" />
            <path d="M16 6.5 24 25l-8-4-8 4z" fill="#fff" />
          </svg>
          InfraPilot
        </div>
        <nav aria-label="Servers" className="min-h-0 flex-1 overflow-y-auto px-2">
          <Entry current={active === PAGE && !page} onClick={() => go(null)}>
            <LayoutGrid aria-hidden className="size-4 shrink-0 text-muted" />
            <span className="font-medium">All servers</span>
          </Entry>
          <div className="mt-4 mb-1 flex items-center justify-between pl-2.5 text-muted">
            <h2 className="text-[0.8125rem] font-medium">Servers</h2>
            <Button
              look="quiet"
              icon={Plus}
              aria-label="Add a server"
              title="Add a server"
              onClick={act.add}
            />
          </div>
          {filtered && (
            <input
              type="search"
              className="control mb-2"
              aria-label="Filter the servers"
              placeholder="Filter"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
            />
          )}
          {listed.length === 0 && wanted && <p className="px-2.5 text-muted">No server matches.</p>}
          <ul className="space-y-0.5">
            {listed.map((server) => {
              const status = describe(server, state.phase);
              return (
                <li key={server.id} className="group relative">
                  <Entry
                    current={(current ? current.server : page?.id) === server.id}
                    onClick={() => go(server.id)}
                    className="pr-11"
                  >
                    <Dot tone={status.tone} label={status.text} />
                    <span className="min-w-0">
                      <span className="block truncate font-medium">{server.name}</span>
                      <span className="block truncate text-xs text-muted">{status.text}</span>
                    </span>
                  </Entry>
                  <Button
                    look="quiet"
                    icon={SquareTerminal}
                    className="absolute top-1/2 right-1 -translate-y-1/2 hover:bg-page!"
                    aria-label={`Terminal on ${server.name}`}
                    title="Open a terminal"
                    onClick={() => act.terminal(server)}
                  />
                </li>
              );
            })}
          </ul>
        </nav>
        <Monitoring
          state={state}
          toggle={() => report(state.phase === 'on' ? stopMonitoring() : startMonitoring())}
          dashboard={() => report(openDashboard())}
          password={() => setOpen({ kind: 'password' })}
        />
      </aside>

      <main className="flex min-h-0 flex-col">
        {tabs.length > 0 && (
          <div className="strip flex shrink-0 gap-1 border-b border-line bg-surface px-2 pt-2">
            <Tab current={active === PAGE} onClick={() => setActive(PAGE)}>
              {page ? (
                <ServerIcon aria-hidden className="size-4 shrink-0" />
              ) : (
                <LayoutGrid aria-hidden className="size-4 shrink-0" />
              )}
              <span className="truncate">{page?.name ?? 'All servers'}</span>
            </Tab>
            {tabs.map((tab) => (
              <Tab
                key={tab.id}
                current={active === tab.id}
                onClick={() => setActive(tab.id)}
                onClose={() => closeTab(tab.id)}
              >
                <LinkMark link={links[tab.id]} />
                <span className="truncate">{tab.title}</span>
              </Tab>
            ))}
            {subjectOfTab && (
              <Button
                look="quiet"
                icon={Plus}
                aria-label={`Another terminal on ${subjectOfTab.name}`}
                title={`Another terminal on ${subjectOfTab.name} (Ctrl+Shift+T)`}
                onClick={() => act.terminal(subjectOfTab)}
              />
            )}
          </div>
        )}
        <div className="relative min-h-0 flex-1">
          <div className={cx('absolute inset-0 overflow-y-auto p-6', active !== PAGE && 'invisible')}>
            {(failure || error) && (
              <div className="mb-4">
                <Notice tone="critical" title="This did not work">
                  {failure ?? error}
                </Notice>
              </div>
            )}
            {page ? (
              <ServerPage key={page.id} server={page} phase={state.phase} recorded={recorded} act={act} />
            ) : (
              <AllServers state={state} act={act} />
            )}
          </div>
          {tabs.map((tab) => (
            <TerminalView
              key={tab.id}
              tab={tab}
              server={find(tab.server)}
              active={active === tab.id}
              fontSize={fontSize}
              finding={finding && active === tab.id}
              onFind={setFinding}
              history={history}
              onHistory={showHistory}
              recorded={recorded}
              onRecorded={() => setRecorded((count) => count + 1)}
              onLink={(link) => setLinks((all) => ({ ...all, [tab.id]: link }))}
            />
          ))}
        </div>
      </main>

      {open?.kind === 'add' && (
        <ServerDialog
          onClose={close}
          onDone={(id) => {
            close();
            go(id);
          }}
        />
      )}
      {open?.kind === 'edit' && subject && <ServerDialog server={subject} onClose={close} onDone={close} />}
      {open?.kind === 'monitor' && subject && <InstallDialog server={subject} onClose={close} />}
      {open?.kind === 'change' && subject && (
        <ChangeDialog server={subject} change={open.change} onClose={close} onDone={close} />
      )}
      {open?.kind === 'password' && <PasswordDialog onClose={close} />}
      {open?.kind === 'closing' && (
        <ClosingDialog
          monitoring={state.phase === 'on' || state.phase === 'starting'}
          terminals={tabs.length}
          onClose={close}
        />
      )}
      {leaving && (
        <div role="status" className="fixed inset-0 z-50 grid place-items-center bg-page/90">
          <p className="flex items-center gap-3 font-medium">
            <LoaderCircle aria-hidden className="size-5 animate-spin" />
            Stopping. Agents keep their data and send it next time.
          </p>
        </div>
      )}
    </div>
  );
}

function Entry({
  current,
  className,
  onClick,
  children,
}: {
  current: boolean;
  className?: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-current={current ? 'page' : undefined}
      onClick={onClick}
      className={cx(
        'relative flex min-h-10 w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left',
        current
          ? 'bg-accent/12 before:absolute before:inset-y-2 before:left-0 before:w-0.75 before:rounded-full before:bg-accent'
          : 'hover:bg-raised',
        className,
      )}
    >
      {children}
    </button>
  );
}

const DOT: Record<Tone, string> = {
  good: 'bg-good',
  warning: 'bg-warning',
  critical: 'bg-critical',
  muted: 'border-2 border-edge',
};
const Dot = ({ tone, label }: { tone: Tone; label: string }) => (
  <span role="img" aria-label={label} className={cx('size-2.5 shrink-0 rounded-full', DOT[tone])} />
);

const LINKS: Record<Link, { text: string; className: string }> = {
  connecting: { text: 'Connecting', className: 'animate-pulse bg-edge' },
  open: { text: 'Connected', className: 'bg-good' },
  ended: { text: 'Ended', className: 'border-2 border-edge' },
};
const LinkMark = ({ link = 'connecting' }: { link?: Link }) => (
  <span
    role="img"
    aria-label={LINKS[link].text}
    title={LINKS[link].text}
    className={cx('size-2 shrink-0 rounded-full', LINKS[link].className)}
  />
);

function Tab({
  current,
  onClick,
  onClose,
  children,
}: {
  current: boolean;
  onClick: () => void;
  onClose?: () => void;
  children: ReactNode;
}) {
  return (
    <div
      className={cx(
        'flex shrink-0 items-center rounded-t-lg border border-b-0',
        current ? 'border-line bg-page' : 'border-transparent text-muted hover:text-ink',
      )}
    >
      <button
        type="button"
        aria-current={current ? 'page' : undefined}
        onClick={onClick}
        onAuxClick={(event) => event.button === 1 && onClose?.()}
        className={cx('flex min-h-9 max-w-56 items-center gap-2 pl-3', onClose ? 'pr-1' : 'pr-3')}
      >
        {children}
      </button>
      {onClose && (
        <button
          type="button"
          aria-label="Close the terminal"
          onClick={onClose}
          className="mr-1.5 rounded p-1 hover:bg-raised"
        >
          <X aria-hidden className="size-3.5" />
        </button>
      )}
    </div>
  );
}

const PHASES = {
  off: 'Off. No alerts',
  starting: 'Starting',
  on: 'On',
  stopping: 'Stopping',
  failed: 'Did not start',
} as const;

function Monitoring({
  state,
  toggle,
  dashboard,
  password,
}: {
  state: Overview;
  toggle: () => void;
  dashboard: () => void;
  password: () => void;
}) {
  const { phase, detail, needsPassword } = state;
  const moving = phase === 'starting' || phase === 'stopping';
  const on = phase === 'on' || phase === 'starting';
  return (
    <div className="space-y-2 border-t border-line p-3">
      <div className="flex items-center justify-between gap-3 px-1">
        <div>
          <p id="monitoring" className="font-medium">
            Monitoring
          </p>
          <p className="text-xs text-muted">{PHASES[phase]}</p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={on}
          aria-labelledby="monitoring"
          disabled={moving}
          onClick={toggle}
          className={cx(
            'relative h-6 w-11 shrink-0 rounded-full transition-colors disabled:opacity-60',
            on ? 'bg-accent' : 'bg-edge',
          )}
        >
          <span
            className={cx(
              'absolute top-0.5 left-0.5 size-5 rounded-full bg-white transition-transform',
              on && 'translate-x-5',
            )}
          />
        </button>
      </div>
      {moving && detail && <p className="px-1 text-xs text-muted">{detail}</p>}
      {phase === 'failed' && (
        <div className="max-h-40 overflow-y-auto text-xs">
          <Notice tone="critical">{sentence(detail)}</Notice>
        </div>
      )}
      {needsPassword ? (
        <Button className="w-full" onClick={password}>
          Sign in
        </Button>
      ) : (
        phase === 'on' && (
          <Button icon={LayoutDashboard} className="w-full" onClick={dashboard}>
            Open the dashboard
          </Button>
        )
      )}
      <p className="px-1 text-xs text-muted">Version {state.version}</p>
    </div>
  );
}
