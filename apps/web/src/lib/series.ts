import type { MetricName, MetricsResponse } from '@infrapilot/contracts';

export interface Line {
  key: string;
  label: string;
  values: (number | null)[];
  /** Highest value inside each step; equal to `values` at full resolution. */
  peaks: (number | null)[];
}

/** Eight colours can be told apart; more lines than that cannot. */
export const MAX_LINES = 8;

/** Picks metrics out of an answer, in the given order. The label is the subject, or the given name without one. */
export function linesOf(
  data: MetricsResponse | undefined,
  names: Partial<Record<MetricName, string>>,
): Line[] {
  const order = Object.keys(names);
  return (data?.series ?? [])
    .filter((series) => series.name in names)
    .toSorted((a, b) => order.indexOf(a.name) - order.indexOf(b.name))
    .map(({ name, subject, avg, max }) => ({
      key: `${name}/${subject ?? ''}`,
      label: subject ?? names[name] ?? name,
      values: avg,
      peaks: max,
    }));
}

const highest = (line: Line) => Math.max(...line.peaks.map((v) => v ?? Number.NEGATIVE_INFINITY));

/** Keeps the lines that reach highest, in their original order. */
export function busiest(lines: Line[], limit = MAX_LINES): Line[] {
  if (lines.length <= limit) return lines;
  const kept = new Set(lines.toSorted((a, b) => highest(b) - highest(a)).slice(0, limit));
  return lines.filter((line) => kept.has(line));
}

/** A line keeps its colour for as long as it is shown; a newcomer takes a free one. */
export function assignSlots(previous: ReadonlyMap<string, number>, keys: string[]): Map<string, number> {
  const slots = new Map<string, number>();
  for (const key of keys) {
    const slot = previous.get(key);
    if (slot !== undefined) slots.set(key, slot);
  }
  const taken = new Set(slots.values());
  for (const key of keys) {
    if (slots.has(key)) continue;
    let slot = 1;
    while (taken.has(slot)) slot += 1;
    taken.add(slot);
    slots.set(key, slot);
  }
  return slots;
}

export function latest(values: (number | null)[]): number | null {
  return values.findLast((value) => value !== null) ?? null;
}
