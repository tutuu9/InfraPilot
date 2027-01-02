import { formatDuration, formatValue, type ServiceDto } from '@infrapilot/contracts';
import {
  Activity,
  LayoutDashboard,
  Pencil,
  Plus,
  RefreshCw,
  ScrollText,
  Server as ServerIcon,
  SquareTerminal,
  Trash2,
  Unplug,
} from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import { type Details, getDetails, type Overview, openDashboard, type Purpose, type Server } from './bridge';
import type { Change } from './dialogs';
import { History } from './history';
import { describe, summary } from './status';
import { Button, Card, cx, Meter, message, Notice, Status } from './ui';

export interface Act {
  terminal: (server: Server, purpose?: Purpose) => void;
  show: (id: string) => void;
  add: () => void;
  edit: (server: Server) => void;
  monitor: (server: Server) => void;
  change: (server: Server, change: Change) => void;
  start: () => void;
}

const Meters = ({ server, className }: { server: Server; className?: string }) => (
  <div className={cx('grid grid-cols-3 gap-5', className)}>
    <Meter label="CPU" value={server.live?.cpuPercent ?? null} />
    <Meter label="Memory" value={server.live?.memPercent ?? null} />
    <Meter label="Disk" value={server.live?.diskPercent ?? null} />
  </div>
);

export function AllServers({ state, act }: { state: Overview; act: Act }) {
  const { servers, phase } = state;
  if (servers.length === 0) {
    return (
      <div className="grid h-full place-items-center">
        <div className="max-w-sm text-center">
          <div className="mx-auto mb-4 grid size-14 place-items-center rounded-2xl bg-accent/12 text-link">
            <ServerIcon aria-hidden className="size-7" />
          </div>
          <h1 className="text-xl font-semibold tracking-tight">Add your first server</h1>
          <p className="mt-1 mb-5 text-muted">
            Enter the address you use for SSH. Your key signs you in, and the terminal opens with one click.
          </p>
          <Button look="primary" icon={Plus} onClick={act.add}>
            Add a server
          </Button>
        </div>
      </div>
    );
  }
  const unwatched = phase !== 'on' && servers.some((server) => server.monitored);
  return (
    <div className="mx-auto max-w-6xl">
      <header className="mb-5 flex items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Servers</h1>
          <p className="text-muted">{summary(state)}</p>
        </div>
        <Button look="primary" icon={Plus} onClick={act.add}>
          Add a server
        </Button>
      </header>
      {unwatched && (
        <div className="mb-4">
          <MonitoringOff phase={phase} act={act} />
        </div>
      )}
      <ul className="@container divide-y divide-line rounded-xl border border-line bg-surface">
        {servers.map((server) => {
          const status = describe(server, phase);
          return (
            <li
              key={server.id}
              className="group relative grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-5 gap-y-3 px-4 py-3.5 first:rounded-t-xl last:rounded-b-xl hover:bg-raised/60 @3xl:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)_9.5rem_auto]"
            >
              <div className="min-w-0">
                <h2 className="font-semibold">
                  {/* The whole row leads to the server; the terminal lies above it. */}
                  <button
                    type="button"
                    className="block max-w-full truncate text-left after:absolute after:inset-0 after:rounded-[inherit]"
                    onClick={() => act.show(server.id)}
                  >
                    {server.name}
                  </button>
                </h2>
                <p className="truncate font-mono text-xs text-muted">{server.address}</p>
              </div>
              {server.live && (
                <Meters
                  server={server}
                  className="order-last col-span-2 @3xl:order-none @3xl:col-span-1 @3xl:col-start-2"
                />
              )}
              <div className="flex items-center gap-4 @3xl:contents">
                <span className="flex @3xl:col-start-3">
                  <Status tone={status.tone}>{status.text}</Status>
                </span>
                <Button
                  icon={SquareTerminal}
                  className="relative @3xl:col-start-4"
                  aria-label={`Terminal on ${server.name}`}
                  onClick={() => act.terminal(server)}
                >
                  Terminal
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** Said once, not on every server. */
const MonitoringOff = ({ phase, act }: { phase: Overview['phase']; act: Act }) => (
  <Card>
    <div className="flex flex-wrap items-center justify-between gap-4 p-4">
      <div className="max-w-prose">
        <h2 className="font-semibold">Monitoring is off</h2>
        <p className="mt-0.5 text-muted">
          No alerts arrive. The agents keep their data for up to seven days and send it when monitoring is on
          again.
        </p>
      </div>
      <Start phase={phase} act={act} />
    </div>
  </Card>
);

export function ServerPage({
  server,
  phase,
  recorded,
  act,
}: {
  server: Server;
  phase: Overview['phase'];
  recorded: number;
  act: Act;
}) {
  const status = describe(server, phase);
  const [failure, setFailure] = useState<string | null>(null);
  return (
    <div className="mx-auto max-w-6xl">
      <header className="mb-5 flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold tracking-tight break-words">{server.name}</h1>
          <div className="mt-1 flex flex-wrap items-center gap-x-4">
            <span className="copy font-mono text-xs text-muted">{server.address}</span>
            <Status tone={status.tone}>{status.text}</Status>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button look="primary" icon={SquareTerminal} onClick={() => act.terminal(server)}>
            Terminal
          </Button>
          {server.monitored && phase === 'on' && (
            <Button
              icon={LayoutDashboard}
              onClick={() => openDashboard(server.id).catch((error) => setFailure(message(error)))}
            >
              Charts and incidents
            </Button>
          )}
          <Button icon={Pencil} disabled={server.busy} onClick={() => act.edit(server)}>
            Edit
          </Button>
        </div>
      </header>

      <div className="space-y-4">
        {failure && <Notice tone="critical">{failure}</Notice>}
        {server.monitored && phase === 'on' && server.link && server.link !== 'connected' && (
          <Notice tone="muted" title="The SSH connection for monitoring is not open">
            {server.link}
          </Notice>
        )}
        {!server.monitored ? (
          <Card>
            <div className="flex flex-wrap items-center justify-between gap-4 p-4">
              <div className="max-w-prose">
                <h2 className="font-semibold">Monitoring is not set up</h2>
                <p className="mt-0.5 text-muted">
                  See processor, memory, disks and containers here and get alerts. A small agent is installed
                  on the server; you see the plan first.
                </p>
              </div>
              {phase === 'on' ? (
                <Button icon={Activity} busy={server.busy} onClick={() => act.monitor(server)}>
                  Set up monitoring
                </Button>
              ) : (
                <Start phase={phase} act={act} />
              )}
            </div>
          </Card>
        ) : phase === 'on' ? (
          <Live server={server} act={act} />
        ) : (
          <MonitoringOff phase={phase} act={act} />
        )}

        <Card title="Commands">
          <History server={server} recorded={recorded} className="max-h-96" />
        </Card>

        <Card title="Manage">
          <ul className="divide-y divide-line border-t border-line">
            {server.monitored && phase === 'on' && (
              <>
                <Manage text="Send the current version of the agent to the server. Its settings and its key stay.">
                  <Button
                    icon={RefreshCw}
                    disabled={server.busy}
                    onClick={() => act.change(server, 'update')}
                  >
                    Update the agent
                  </Button>
                </Manage>
                <Manage text="Delete the agent from the server. What the dashboard has collected stays.">
                  <Button
                    look="danger"
                    icon={Unplug}
                    disabled={server.busy}
                    onClick={() => act.change(server, 'unmonitor')}
                  >
                    Stop monitoring
                  </Button>
                </Manage>
              </>
            )}
            <Manage text="Take the server off this list. Nothing changes on the server itself.">
              <Button
                look="danger"
                icon={Trash2}
                disabled={server.busy}
                onClick={() => act.change(server, 'forget')}
              >
                Remove from the list
              </Button>
            </Manage>
          </ul>
        </Card>
      </div>
    </div>
  );
}

const Manage = ({ text, children }: { text: string; children: ReactNode }) => (
  <li className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 px-4 py-3">
    <p className="max-w-prose text-muted">{text}</p>
    {children}
  </li>
);

const Start = ({ phase, act }: { phase: Overview['phase']; act: Act }) => (
  <Button icon={Activity} busy={phase === 'starting' || phase === 'stopping'} onClick={act.start}>
    {phase === 'starting' ? 'Starting' : phase === 'stopping' ? 'Stopping' : 'Turn monitoring on'}
  </Button>
);

/** What the control plane knows about one server, asked again while it is on the screen. */
function Live({ server, act }: { server: Server; act: Act }) {
  const [details, setDetails] = useState<Details | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let gone = false;
    const load = () =>
      getDetails(server.id).then(
        (next) => {
          if (gone) return;
          setDetails(next);
          setError(null);
        },
        (failure) => !gone && setError(message(failure)),
      );
    load();
    const timer = setInterval(load, 10_000);
    return () => {
      gone = true;
      clearInterval(timer);
    };
  }, [server.id]);

  if (!details) {
    return error ? (
      <Notice tone="critical" title="This could not be loaded">
        {error}
      </Notice>
    ) : (
      <div role="status" aria-label="Loading" className="animate-pulse space-y-4">
        <div className="h-28 rounded-xl bg-raised" />
        <div className="h-56 rounded-xl bg-raised" />
      </div>
    );
  }
  const { host } = details.server;
  const { services } = details.services;
  return (
    <>
      {details.alerts.map((alert) => (
        <Notice
          key={alert.id}
          tone={alert.severity === 'info' ? 'muted' : alert.severity}
          title={alert.title}
        >
          {alert.summary}
        </Notice>
      ))}
      <Card>
        <div className="p-4">
          <Meters server={server} />
          {host && (
            <p className="mt-4 text-muted">
              {host.os} · {host.cpuCount} {host.cpuCount === 1 ? 'processor' : 'processors'} ·{' '}
              {formatValue(host.memoryBytes, 'bytes')} memory · up{' '}
              {formatDuration((Date.now() - host.bootTime) / 1000)}
            </p>
          )}
        </div>
      </Card>
      <Card title="Containers" aside={services.length}>
        {services.length === 0 ? (
          <p className="px-4 pb-4 text-muted">There are none.</p>
        ) : (
          <table className="grid-table">
            <thead>
              <tr>
                <th>Name</th>
                <th>State</th>
                <th className="num">CPU</th>
                <th className="num">Memory</th>
                <th>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {services.map((service) => (
                <Row
                  key={`${service.kind}:${service.name}`}
                  service={service}
                  open={(purpose) => act.terminal(server, purpose)}
                />
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </>
  );
}

function Row({ service, open }: { service: ServiceDto; open: (purpose: Purpose) => void }) {
  const running = service.state === 'running';
  const state = running && service.health ? `${service.state}, ${service.health}` : service.state;
  return (
    <tr>
      <td className="copy break-all">{service.name}</td>
      <td>
        <Status tone={!service.healthy ? 'critical' : running ? 'good' : 'muted'}>{state}</Status>
      </td>
      <td className="num">
        {service.cpuPercent === null ? '–' : formatValue(service.cpuPercent, 'percent')}
      </td>
      <td className="num">{service.memBytes === null ? '–' : formatValue(service.memBytes, 'bytes')}</td>
      <td className="num">
        {service.kind === 'container' && (
          <div className="-my-1.5 flex justify-end gap-1">
            <Button
              look="quiet"
              icon={ScrollText}
              aria-label={`Logs of ${service.name}`}
              title="Logs"
              onClick={() => open({ kind: 'logs', container: service.name })}
            />
            <Button
              look="quiet"
              icon={SquareTerminal}
              aria-label={`Shell in ${service.name}`}
              title="Shell in the container"
              disabled={!running}
              onClick={() => open({ kind: 'inside', container: service.name })}
            />
          </div>
        )}
      </td>
    </tr>
  );
}
