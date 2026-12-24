export type MetricUnit =
  'percent' | 'bytes' | 'bytes_per_second' | 'per_second' | 'seconds' | 'ms' | 'days' | 'count';

export interface MetricDefinition {
  title: string;
  unit: MetricUnit;
  /** The only label this metric may carry. */
  label?: string;
}

/** Metrics outside this list are dropped at ingest. */
export const METRICS = {
  'cpu.usage_percent': { title: 'CPU usage', unit: 'percent' },
  'cpu.iowait_percent': { title: 'CPU I/O wait', unit: 'percent' },
  'cpu.steal_percent': { title: 'CPU steal', unit: 'percent' },
  'load.1m': { title: 'Load, 1 min', unit: 'count' },
  'load.5m': { title: 'Load, 5 min', unit: 'count' },
  'load.15m': { title: 'Load, 15 min', unit: 'count' },
  'load.per_core': { title: 'Load per core', unit: 'count' },
  'mem.total_bytes': { title: 'Memory total', unit: 'bytes' },
  'mem.available_bytes': { title: 'Memory available', unit: 'bytes' },
  'mem.used_bytes': { title: 'Memory used', unit: 'bytes' },
  'mem.used_percent': { title: 'Memory usage', unit: 'percent' },
  'swap.used_bytes': { title: 'Swap used', unit: 'bytes' },
  'swap.used_percent': { title: 'Swap usage', unit: 'percent' },
  'uptime.seconds': { title: 'Uptime', unit: 'seconds' },
  'disk.total_bytes': { title: 'Disk size', unit: 'bytes', label: 'mount' },
  'disk.free_bytes': { title: 'Disk free', unit: 'bytes', label: 'mount' },
  'disk.used_percent': { title: 'Disk usage', unit: 'percent', label: 'mount' },
  'disk.inodes_used_percent': { title: 'Inode usage', unit: 'percent', label: 'mount' },
  'diskio.read_bytes_per_sec': { title: 'Disk read', unit: 'bytes_per_second', label: 'device' },
  'diskio.write_bytes_per_sec': { title: 'Disk write', unit: 'bytes_per_second', label: 'device' },
  'diskio.busy_percent': { title: 'Disk busy', unit: 'percent', label: 'device' },
  'net.rx_bytes_per_sec': { title: 'Network in', unit: 'bytes_per_second', label: 'interface' },
  'net.tx_bytes_per_sec': { title: 'Network out', unit: 'bytes_per_second', label: 'interface' },
  'net.errors_per_sec': { title: 'Network errors', unit: 'per_second', label: 'interface' },
  'container.cpu_percent': { title: 'Container CPU', unit: 'percent', label: 'container' },
  'container.mem_used_bytes': { title: 'Container memory', unit: 'bytes', label: 'container' },
  'container.mem_percent': { title: 'Container memory usage', unit: 'percent', label: 'container' },
  'container.net_rx_bytes_per_sec': {
    title: 'Container network in',
    unit: 'bytes_per_second',
    label: 'container',
  },
  'container.net_tx_bytes_per_sec': {
    title: 'Container network out',
    unit: 'bytes_per_second',
    label: 'container',
  },
  'container.restarts': { title: 'Container restarts', unit: 'count', label: 'container' },
  'check.up': { title: 'Check result', unit: 'count', label: 'check' },
  'check.latency_ms': { title: 'Check latency', unit: 'ms', label: 'check' },
  'tls.days_left': { title: 'Certificate days left', unit: 'days', label: 'check' },
  'backup.age_seconds': { title: 'Backup age', unit: 'seconds', label: 'backup' },
  'logs.errors': { title: 'Log errors', unit: 'count', label: 'source' },
  'agent.buffered_ticks': { title: 'Buffered ticks', unit: 'count' },
  'agent.dropped_ticks': { title: 'Dropped ticks', unit: 'count' },
  'agent.collect_ms': { title: 'Collection time', unit: 'ms' },
} as const satisfies Record<string, MetricDefinition>;

export type MetricName = keyof typeof METRICS;
export const METRIC_NAMES = Object.keys(METRICS) as MetricName[];

export function isMetricName(name: string): name is MetricName {
  return Object.hasOwn(METRICS, name);
}

export function metricDefinition(name: MetricName): MetricDefinition {
  return METRICS[name];
}
