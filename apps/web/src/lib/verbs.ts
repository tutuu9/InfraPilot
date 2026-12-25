import type { ActionVerb, ServiceDto } from '@infrapilot/contracts';

/** What makes sense in this state, out of what the agent configuration allows for the container. */
export function usefulVerbs({ state, actions }: Pick<ServiceDto, 'state' | 'actions'>): ActionVerb[] {
  const up = state === 'running' || state === 'restarting' || state === 'paused';
  if (up) return actions.filter((verb) => verb !== 'start');
  // Docker starts a stopped container on "restart" too, so that is the way when only it is allowed.
  return actions.includes('start') ? ['start'] : actions.filter((verb) => verb === 'restart');
}
