import { docker } from './docker.mjs';

const inside = (container, key) => ({
  on: () => docker(['exec', container, 'node', 'chaos.mjs', key, 'on']),
  off: () => docker(['exec', container, 'node', 'chaos.mjs', key, 'off'], { allowFailure: true }),
});

/** Every artificial incident: what it breaks and how to undo it. */
export const SCENARIOS = {
  cpu: { about: 'feloza-api burns all the CPU it is allowed', ...inside('demo-feloza-api', 'cpu') },
  memory: {
    about: 'feloza-api leaks memory until the kernel kills it (recovers by restarting)',
    ...inside('demo-feloza-api', 'memory'),
  },
  disk: { about: 'the uploads volume fills up to 96%', ...inside('demo-feloza-api', 'disk') },
  errors: { about: 'feloza-api answers 503', ...inside('demo-feloza-api', 'errors') },
  slow: { about: 'feloza-api answers slowly', ...inside('demo-feloza-api', 'slow') },
  crash: {
    about: 'feloza-api is killed and stays down',
    on: () => docker(['kill', 'demo-feloza-api']),
    off: () => docker(['start', 'demo-feloza-api']),
  },
  'db-down': {
    about: 'the database stops; feloza-api fails because of it',
    on: () => docker(['stop', '-t', '2', 'demo-feloza-db']),
    off: () => docker(['start', 'demo-feloza-db']),
  },
  'tls-expiring': {
    about: 'the mail certificate has 5 days left',
    ...inside('demo-stalwart', 'tls-expiring'),
  },
  'backup-stopped': { about: 'the last backup is 31 hours old', ...inside('demo-backup', 'backup-stopped') },
  'log-flood': { about: 'feloza-api writes 2000 errors per second', ...inside('demo-feloza-api', 'flood') },
  injection: {
    about: 'an attacker writes instructions for the AI into a log',
    ...inside('demo-feloza-api', 'injection'),
  },
  offline: {
    about: 'demo-edge loses its connection to InfraPilot and buffers',
    on: () => docker(['network', 'disconnect', 'infrapilot-demo_edge', 'demo-agent-edge']),
    off: () =>
      docker(['network', 'connect', 'infrapilot-demo_edge', 'demo-agent-edge'], { allowFailure: true }),
  },
  telegram: {
    about: 'Telegram answers with errors three times',
    on: () =>
      fetch('http://127.0.0.1:8481/fail', {
        method: 'POST',
        body: JSON.stringify([{ status: 502 }, { status: 429, retryAfter: 2 }, { status: 500 }]),
      }),
    off: () => {},
  },
};
