import type { Overview, Server } from './bridge';

export type Tone = 'good' | 'warning' | 'critical' | 'muted';

/** One word and one tone for the state of a server. Unknown is never shown as healthy. */
export function describe(server: Server, phase: Overview['phase']): { tone: Tone; text: string } {
  if (!server.monitored) return { tone: 'muted', text: 'Not monitored' };
  if (phase === 'starting') return { tone: 'muted', text: 'Starting' };
  if (phase !== 'on') return { tone: 'muted', text: 'Monitoring is off' };
  const { live } = server;
  if (!live) return { tone: 'muted', text: 'No data yet' };
  if (live.status === 'pending') return { tone: 'muted', text: 'Waiting for the agent' };
  if (live.status === 'offline') {
    return server.link === 'connected'
      ? { tone: 'critical', text: 'Agent is silent' }
      : { tone: 'critical', text: 'Not reachable' };
  }
  if (live.openIncidents > 0) {
    const text = live.openIncidents === 1 ? '1 open incident' : `${live.openIncidents} open incidents`;
    return { tone: live.worstSeverity === 'critical' ? 'critical' : 'warning', text };
  }
  return { tone: 'good', text: 'Online' };
}

/** One line about all servers. Trouble is only counted where fresh data shows it. */
export function summary({ servers, phase }: Pick<Overview, 'servers' | 'phase'>): string {
  const monitored = servers.filter((server) => server.monitored).length;
  const troubled = servers.filter((server) =>
    ['warning', 'critical'].includes(describe(server, phase).tone),
  ).length;
  const parts = [servers.length === 1 ? '1 server' : `${servers.length} servers`, `${monitored} monitored`];
  if (troubled > 0) parts.push(troubled === 1 ? '1 needs attention' : `${troubled} need attention`);
  return parts.join(' · ');
}

/** A second terminal on the same server gets a number, the lowest that is free. */
export function numbered(title: string, taken: string[]): string {
  let name = title;
  for (let number = 2; taken.includes(name); number += 1) name = `${title} ${number}`;
  return name;
}

/** The day as a heading and the time within it. */
export function when(at: number, now = new Date()): { day: string; time: string } {
  const date = new Date(at * 1000);
  const midnight = (day: Date) => new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime();
  const days = Math.round((midnight(now) - midnight(date)) / 86_400_000);
  const year = date.getFullYear() === now.getFullYear() ? undefined : 'numeric';
  return {
    day:
      days === 0
        ? 'Today'
        : days === 1
          ? 'Yesterday'
          : date.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year }),
    time: date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }),
  };
}

/** Ssh passes on the exit code of the last command; only 255 is its own and means trouble. */
export const ending = (code: number) =>
  code === 255 ? 'The connection failed or was lost.' : 'The session has ended.';
