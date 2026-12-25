import type { MetricUnit } from './metrics.js';

/** The same numbers in alerts, reports, Telegram and the dashboard. */

export function formatDuration(seconds: number): string {
  const units = [
    ['d', 86_400],
    ['h', 3600],
    ['m', 60],
    ['s', 1],
  ] as const;
  let rest = Math.max(0, Math.round(seconds));
  const parts: string[] = [];
  for (const [unit, size] of units) {
    const amount = Math.floor(rest / size);
    if (amount > 0 && parts.length < 2) parts.push(`${amount}${unit}`);
    rest %= size;
  }
  return parts.join(' ') || '0s';
}

export function formatValue(value: number, unit: MetricUnit): string {
  const short = (v: number) => (Math.abs(v) >= 100 ? v.toFixed(0) : String(Number(v.toFixed(1))));
  switch (unit) {
    case 'percent':
      return `${short(value)}%`;
    case 'bytes':
    case 'bytes_per_second': {
      const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
      let size = value;
      let i = 0;
      while (Math.abs(size) >= 1024 && i < units.length - 1) {
        size /= 1024;
        i += 1;
      }
      return `${short(size)} ${units[i]}${unit === 'bytes' ? '' : '/s'}`;
    }
    case 'per_second':
      return `${short(value)}/s`;
    case 'seconds':
      return formatDuration(value);
    case 'ms':
      return `${short(value)} ms`;
    case 'days':
      return `${short(value)} days`;
    case 'count':
      return short(value);
  }
}
