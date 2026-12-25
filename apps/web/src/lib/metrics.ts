'use client';

import type { MetricName, MetricsResponse } from '@infrapilot/contracts';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { type ApiFailure, api, query } from './api';

/** Length in seconds, and how often fresh points make a visible difference. */
export const PRESETS = {
  '1h': { label: '1 hour', seconds: 3600, every: 15_000 },
  '6h': { label: '6 hours', seconds: 21_600, every: 60_000 },
  '24h': { label: '24 hours', seconds: 86_400, every: 60_000 },
  '7d': { label: '7 days', seconds: 604_800, every: 300_000 },
  '30d': { label: '30 days', seconds: 2_592_000, every: 300_000 },
} as const;
export type Preset = keyof typeof PRESETS;
export type Range = { preset: Preset } | { from: number; to: number };

/** Metrics of one server. A preset keeps moving with the clock; an exact range stands still. */
export function useMetrics(serverId: string | null, names: MetricName[], range: Range, points = 240) {
  const fixed = 'from' in range;
  return useQuery<MetricsResponse, ApiFailure>({
    queryKey: ['metrics', serverId, names, range, points],
    queryFn: ({ signal }) => {
      const to = fixed ? range.to : Date.now() / 1000;
      const from = fixed ? range.from : to - PRESETS[range.preset].seconds;
      const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
      return api(
        `/servers/${serverId}/metrics${query({ names: names.join(), from: iso(from), to: iso(to), points })}`,
        { signal },
      );
    },
    enabled: serverId !== null,
    refetchInterval: fixed ? false : PRESETS[range.preset].every,
    placeholderData: keepPreviousData,
  });
}
