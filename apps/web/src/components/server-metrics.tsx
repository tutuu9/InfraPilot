'use client';

import type { MetricName, MetricUnit, RuleDto } from '@infrapilot/contracts';
import { X } from 'lucide-react';
import { useState } from 'react';
import { useApi } from '@/lib/api';
import { formatMoment } from '@/lib/format';
import { PRESETS, type Preset, type Range, useMetrics } from '@/lib/metrics';
import { busiest, linesOf, MAX_LINES } from '@/lib/series';
import { type Limit, TimeChart } from './chart';
import { Button, cx, Pending, Segments } from './ui';

interface Spec {
  title: string;
  unit: MetricUnit;
  /** Metric to line name; the name is used when the metric has no subject of its own. */
  names: Partial<Record<MetricName, string>>;
  top?: number;
}
const HOST: Spec[] = [
  {
    title: 'CPU',
    unit: 'percent',
    names: { 'cpu.usage_percent': 'Usage', 'cpu.iowait_percent': 'I/O wait', 'cpu.steal_percent': 'Steal' },
    top: 100,
  },
  {
    title: 'Memory',
    unit: 'percent',
    names: { 'mem.used_percent': 'Memory', 'swap.used_percent': 'Swap' },
    top: 100,
  },
  { title: 'Load', unit: 'count', names: { 'load.1m': '1 min', 'load.5m': '5 min', 'load.15m': '15 min' } },
  { title: 'Disk space used', unit: 'percent', names: { 'disk.used_percent': 'Disk' }, top: 100 },
  { title: 'Network in', unit: 'bytes_per_second', names: { 'net.rx_bytes_per_sec': 'In' } },
  { title: 'Network out', unit: 'bytes_per_second', names: { 'net.tx_bytes_per_sec': 'Out' } },
  { title: 'Disk read', unit: 'bytes_per_second', names: { 'diskio.read_bytes_per_sec': 'Read' } },
  { title: 'Disk write', unit: 'bytes_per_second', names: { 'diskio.write_bytes_per_sec': 'Write' } },
];
const SERVICES: Spec[] = [
  { title: 'CPU by container', unit: 'percent', names: { 'container.cpu_percent': 'CPU' } },
  { title: 'Memory by container', unit: 'bytes', names: { 'container.mem_used_bytes': 'Memory' } },
  { title: 'Check latency', unit: 'ms', names: { 'check.latency_ms': 'Latency' } },
  { title: 'Errors in logs', unit: 'count', names: { 'logs.errors': 'Errors' } },
];
const namesOf = (specs: Spec[]) => specs.flatMap((spec) => Object.keys(spec.names) as MetricName[]);

/** Alert thresholds that apply to the whole metric on this server. */
function limitsFor(spec: Spec, rules: RuleDto[], serverId: string): Limit[] {
  return rules.flatMap((rule) => {
    const s = rule.spec;
    if (s.type !== 'metric_threshold' || s.op !== 'above' || s.subject || !(s.metric in spec.names))
      return [];
    if (!rule.enabled || (rule.serverId && rule.serverId !== serverId)) return [];
    return [
      ...(s.warning === null ? [] : [{ label: 'warning', value: s.warning }]),
      ...(s.critical === null ? [] : [{ label: 'critical', value: s.critical }]),
    ];
  });
}

export function ServerMetrics({ serverId, cores }: { serverId: string; cores: number | null }) {
  const [range, setRange] = useState<Range>({ preset: '1h' });
  const [preset, setPreset] = useState<Preset>('1h');
  const rules = useApi<RuleDto[]>('/rules', { every: 60_000 });
  const zoomed = 'from' in range ? range : null;
  const zoom = (from: number, to: number) =>
    setRange({ from: Math.floor(from), to: Math.ceil(Math.max(to, from + 120)) });
  const group = (specs: Spec[], title: string) => (
    <Group
      title={title}
      specs={specs}
      serverId={serverId}
      range={range}
      onZoom={zoom}
      limits={(spec) => [
        ...limitsFor(spec, rules.data ?? [], serverId),
        ...(spec.title === 'Load' && cores ? [{ label: 'CPU cores', value: cores }] : []),
      ]}
    />
  );
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-3">
        <Segments
          label="Time range"
          value={zoomed ? '' : preset}
          options={Object.entries(PRESETS).map(([value, { label }]) => ({ value, label }))}
          onChange={(value) => {
            setPreset(value as Preset);
            setRange({ preset: value as Preset });
          }}
        />
        {zoomed ? (
          <Button icon={X} onClick={() => setRange({ preset })}>
            {formatMoment(zoomed.from * 1000)} to {formatMoment(zoomed.to * 1000)}
          </Button>
        ) : (
          <p className="hidden text-muted md:block">Drag across a chart to zoom in on all of them.</p>
        )}
      </div>
      {group(HOST, 'Host')}
      {group(SERVICES, 'Services')}
    </div>
  );
}

function Group({
  title,
  specs,
  serverId,
  range,
  limits,
  onZoom,
}: {
  title: string;
  specs: Spec[];
  serverId: string;
  range: Range;
  limits: (spec: Spec) => Limit[];
  onZoom: (from: number, to: number) => void;
}) {
  const { data, error, isPlaceholderData } = useMetrics(serverId, namesOf(specs), range);
  if (!data) return <Pending error={error} rows={5} />;
  const charts = specs
    .map((spec) => ({ spec, all: linesOf(data, spec.names) }))
    .filter(({ all }) => all.length > 0);
  if (charts.length === 0) return null;
  return (
    <section>
      <h2 className="mb-3 font-semibold">{title}</h2>
      {/* While another range loads the old charts stay in place, only fainter. */}
      <div className={cx('grid gap-3 transition-opacity lg:grid-cols-2', isPlaceholderData && 'opacity-50')}>
        {charts.map(({ spec, all }) => (
          <TimeChart
            key={spec.title}
            title={spec.title}
            unit={spec.unit}
            top={spec.top}
            ts={data.ts}
            step={data.stepSeconds}
            lines={busiest(all)}
            limits={limits(spec)}
            note={all.length > MAX_LINES ? `The ${MAX_LINES} highest of ${all.length}` : undefined}
            onZoom={onZoom}
          />
        ))}
      </div>
    </section>
  );
}
