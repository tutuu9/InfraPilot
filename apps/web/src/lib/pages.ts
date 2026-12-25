'use client';

import type { Page } from '@infrapilot/contracts';
import { useInfiniteQuery } from '@tanstack/react-query';
import { type ApiFailure, api } from './api';

/** A list that comes in pages. Only its first page refreshes by itself. */
export function usePages<T>(path: string) {
  const result = useInfiniteQuery<Page<T>, ApiFailure>({
    queryKey: [path, 'pages'],
    queryFn: ({ pageParam, signal }) => {
      const cursor = pageParam ? `${path.includes('?') ? '&' : '?'}cursor=${pageParam}` : '';
      return api(path + cursor, { signal });
    },
    initialPageParam: null,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    refetchInterval: (current) => ((current.state.data?.pages.length ?? 0) > 1 ? false : 15_000),
  });
  return { ...result, items: result.data?.pages.flatMap((page) => page.items) };
}
