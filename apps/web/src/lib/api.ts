'use client';

import type { ApiError, CurrentUser, Role } from '@infrapilot/contracts';
import { hasRole } from '@infrapilot/contracts';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

export class ApiFailure extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly issues: { path: string; message: string }[] = [],
  ) {
    super(message);
  }
}

export async function api<T = void>(
  path: string,
  { method = 'GET', body, signal }: { method?: string; body?: unknown; signal?: AbortSignal } = {},
): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method,
    signal,
    ...(body === undefined
      ? {}
      : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  }).catch((error: Error) => {
    if (error.name === 'AbortError') throw error;
    throw new ApiFailure(0, 'offline', 'InfraPilot cannot be reached');
  });
  if (response.ok) return (response.status === 204 ? undefined : await response.json()) as T;
  const failure = (await response.json().catch(() => null)) as ApiError | null;
  if (response.status === 401 && path !== '/auth/login') {
    location.assign(`/login?next=${encodeURIComponent(location.pathname + location.search)}`);
  }
  throw new ApiFailure(
    response.status,
    failure?.code ?? 'error',
    failure?.message ?? `The server answered ${response.status}`,
    failure?.issues,
  );
}

/** Reads an endpoint and keeps it fresh. A null path waits; `keep` shows the old answer until the new one. */
export function useApi<T>(path: string | null, { every = 15_000, keep = false } = {}) {
  return useQuery<T, ApiFailure>({
    queryKey: [path],
    queryFn: ({ signal }) => api<T>(path!, { signal }),
    enabled: path !== null,
    refetchInterval: every,
    ...(keep ? { placeholderData: keepPreviousData } : {}),
  });
}

/** Changes something, then refreshes everything on screen. */
export function useSend<Input = void, Result = void>(
  run: (input: Input) => Promise<Result>,
  done?: (result: Result, input: Input) => void,
) {
  const client = useQueryClient();
  return useMutation<Result, ApiFailure, Input>({
    mutationFn: run,
    onSuccess: async (result, input) => {
      done?.(result, input);
      await client.invalidateQueries();
    },
  });
}

export const useMe = () => useApi<CurrentUser>('/auth/me', { every: 60_000 });

export function useCan(): (role: Role) => boolean {
  const { data } = useMe();
  return (role) => data !== undefined && hasRole(data.role, role);
}

export function query(values: Record<string, string | number | null | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== null && value !== undefined && value !== '') params.set(key, String(value));
  }
  const text = params.toString();
  return text && `?${text}`;
}
