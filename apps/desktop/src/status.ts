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

/** Ssh passes on the exit code of the last command; only 255 is its own and means trouble. */
export const ending = (code: number) =>
  code === 255 ? 'The connection failed or was lost.' : 'The session has ended.';
