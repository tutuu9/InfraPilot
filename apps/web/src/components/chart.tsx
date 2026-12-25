'use client';

import { formatValue, type MetricUnit } from '@infrapilot/contracts';
import { ChartLine, Table2 } from 'lucide-react';
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from 'react';
import uPlot from 'uplot';
import { formatClock, formatDay, formatMoment, formatPrecise } from '@/lib/format';
import { assignSlots, type Line, latest } from '@/lib/series';
import { Button, cx } from './ui';

export interface Limit {
  label: string;
  value: number;
}
interface Props {
  title: string;
  unit: MetricUnit;
  /** Bucket starts, Unix seconds. */
  ts: number[];
  step: number;
  lines: Line[];
  limits?: Limit[];
  /** Fixed top of the scale, for example 100 for a percentage of a whole. */
  top?: number;
  note?: string;
  onZoom?: (from: number, to: number) => void;
}

const HEIGHT = 190;
const BINARY = Array.from({ length: 50 }, (_, i) => 2 ** i);

/** Changes whenever the colours on screen change. */
function useThemeKey(): string {
  const [key, setKey] = useState('');
  useEffect(() => {
    const dark = matchMedia('(prefers-color-scheme: dark)');
    const read = () => setKey(`${document.documentElement.dataset.theme ?? ''}/${dark.matches}`);
    read();
    dark.addEventListener('change', read);
    const observer = new MutationObserver(read);
    observer.observe(document.documentElement, { attributeFilter: ['data-theme'] });
    return () => {
      dark.removeEventListener('change', read);
      observer.disconnect();
    };
  }, []);
  return key;
}

/** Points closer than a minute need seconds to tell them apart. */
const when = (ts: number, step: number) =>
  step < 60 ? `${formatDay(ts * 1000)}, ${formatPrecise(ts * 1000)}` : formatMoment(ts * 1000);

const ink = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

function drawLimits(limits: Limit[], unit: MetricUnit, font: string) {
  return (u: uPlot) => {
    const { ctx, bbox } = u;
    const ratio = devicePixelRatio;
    const shown = limits
      .filter(({ value }) => value <= u.scales.y!.max!)
      .toSorted((a, b) => b.value - a.value);
    for (const [i, { label, value }] of shown.entries()) {
      const y = Math.round(u.valToPos(value, 'y', true));
      ctx.save();
      ctx.strokeStyle = ctx.fillStyle = ink('--muted');
      ctx.lineWidth = 1.5 * ratio;
      ctx.setLineDash([6 * ratio, 4 * ratio]);
      ctx.beginPath();
      ctx.moveTo(bbox.left, y);
      ctx.lineTo(bbox.left + bbox.width, y);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.font = font.replace(/^\d+/, String(11 * ratio));
      ctx.textAlign = 'right';
      // The highest name stands above its line and the others below, so that close limits stay readable.
      const above = i === 0;
      ctx.textBaseline = above ? 'bottom' : 'top';
      ctx.lineWidth = 4 * ratio;
      ctx.strokeStyle = ink('--surface');
      const text = `${label} ${formatValue(value, unit)}`;
      const at: [number, number] = [bbox.left + bbox.width - 4 * ratio, y + (above ? -3 : 4) * ratio];
      ctx.strokeText(text, ...at);
      ctx.fillText(text, ...at);
      ctx.restore();
    }
  };
}

function options(props: Props, slots: Map<string, number>, width: number): uPlot.Options {
  const { unit, lines, limits = [], top } = props;
  const font = `11px ${getComputedStyle(document.body).fontFamily}`;
  const [muted, line, surface] = [ink('--muted'), ink('--line'), ink('--surface')];
  const measure = document.createElement('canvas').getContext('2d')!;
  measure.font = font;
  return {
    width,
    height: HEIGHT,
    legend: { show: false },
    // The right side leaves room for half of the last time label.
    padding: [10, 18, 0, 0],
    scales: {
      x: { time: true },
      y: {
        range: (_u, _min, max) => {
          if (top !== undefined) return [0, Math.max(top, max ?? 0)];
          return [0, uPlot.rangeNum(0, max || 1, 0.1, true)[1]!];
        },
      },
    },
    axes: [
      {
        font,
        stroke: muted,
        grid: { show: false },
        ticks: { stroke: line, width: 1, size: 4 },
        size: 28,
        space: 70,
        values: (_u, splits, _axis, _space, increment) =>
          splits.map((s) => {
            const time = formatClock(s * 1000);
            if (increment >= 86_400 || time === '00:00') return formatDay(s * 1000);
            return increment < 60 ? formatPrecise(s * 1000) : time;
          }),
      },
      {
        font,
        stroke: muted,
        grid: { stroke: line, width: 1 },
        ticks: { show: false },
        space: 36,
        gap: 6,
        ...(unit.startsWith('bytes') ? { incrs: BINARY } : {}),
        size: (_u, values) => Math.max(32, ...(values ?? []).map((v) => measure.measureText(v).width + 12)),
        values: (_u, splits) => splits.map((v) => formatValue(v, unit)),
      },
    ],
    series: [
      {},
      ...lines.map(({ key, label }): uPlot.Series => {
        const color = ink(`--series-${slots.get(key)}`);
        return {
          label,
          stroke: color,
          width: 2,
          points: { show: false },
          // The palette is plain hex, so two more digits make it 10% opaque.
          ...(lines.length === 1 ? { fill: `${color}1a` } : {}),
        };
      }),
    ],
    cursor: {
      y: false,
      sync: { key: 'time' },
      drag: { x: props.onZoom !== undefined, y: false, setScale: false },
      points: {
        size: 10,
        width: 2,
        stroke: () => surface,
        fill: (u, i) => (u.series[i]!.stroke as () => string)(),
      },
    },
    hooks: { drawAxes: [drawLimits(limits, unit, font)] },
  };
}

export function TimeChart(props: Props) {
  const { title, unit, ts, step, lines, limits = [], note, onZoom } = props;
  const box = useRef<HTMLDivElement>(null);
  const plot = useRef<uPlot | null>(null);
  const [width, setWidth] = useState(0);
  const [tip, setTip] = useState<{ index: number; left: number; width: number } | null>(null);
  const [table, setTable] = useState(false);
  const theme = useThemeKey();

  const remembered = useRef<Map<string, number>>(new Map());
  const keys = lines.map((line) => line.key).join('\n');
  const slots = useMemo(() => {
    remembered.current = assignSlots(remembered.current, keys.split('\n'));
    return remembered.current;
  }, [keys]);

  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry!.contentRect.width)));
    observer.observe(box.current!);
    return () => observer.disconnect();
  }, []);

  // The plot is rebuilt when its shape changes; new values only replace the data.
  const zoom = useRef(onZoom);
  zoom.current = onZoom;
  const shape = JSON.stringify([keys, limits, unit, props.top, width, theme, table]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `shape` stands for everything used here
  useEffect(() => {
    if (table || width === 0 || lines.length === 0 || theme === '') return;
    const u = new uPlot(options(props, slots, width), undefined, box.current!);
    plot.current = u;
    let inside = false;
    const show = () => {
      const { idx, left } = u.cursor;
      const pointed = inside || document.activeElement === box.current;
      setTip(
        pointed && idx != null && left! >= 0 ? { index: idx, left: left! + u.over.offsetLeft, width } : null,
      );
    };
    u.over.addEventListener('mouseenter', () => {
      inside = true;
    });
    u.over.addEventListener('mouseleave', () => {
      inside = false;
      setTip(null);
    });
    u.hooks.setCursor = [show];
    u.hooks.setSelect = [
      () => {
        const { left, width: size } = u.select;
        if (size < 8) return;
        zoom.current?.(u.posToVal(left, 'x'), u.posToVal(left + size, 'x'));
        u.setSelect({ left: 0, top: 0, width: 0, height: 0 }, false);
      },
    ];
    return () => {
      plot.current = null;
      u.destroy();
      setTip(null);
    };
  }, [shape]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a rebuilt plot needs its data again
  useEffect(() => {
    const u = plot.current;
    if (!u || ts.length === 0) return;
    u.batch(() => {
      u.setData([ts, ...lines.map((line) => line.values)] as uPlot.AlignedData, false);
      u.setScale('x', { min: ts[0]!, max: ts.at(-1)! + step });
    });
  }, [ts, lines, step, shape]);

  const move = (event: KeyboardEvent) => {
    const u = plot.current;
    const by = { ArrowLeft: -1, ArrowRight: 1, PageUp: -10, PageDown: 10 }[event.key];
    if (!u || by === undefined) return;
    event.preventDefault();
    const index = Math.min(ts.length - 1, Math.max(0, (tip?.index ?? ts.length) + by));
    u.setCursor({ left: u.valToPos(ts[index]!, 'x'), top: 0 });
  };

  const single = lines.length === 1 ? lines[0]! : null;
  const now = single && latest(single.values);
  const show = (value: number | null) => (value === null ? 'no data' : formatValue(value, unit));
  // After a zoom the pointer can still refer to a point the shorter period no longer has.
  const pointed = tip && ts[tip.index];

  return (
    <section aria-label={title} className="min-w-0 rounded-xl border border-line bg-surface p-4">
      <div className="flex min-h-9 items-start justify-between gap-3">
        <div>
          <h3 className="font-semibold">{title}</h3>
          {note && <p className="text-muted">{note}</p>}
        </div>
        <div className="flex items-center gap-2">
          {now !== null && <span className="font-medium">{show(now)}</span>}
          <Button
            look="quiet"
            className="-my-1 -mr-2"
            icon={table ? ChartLine : Table2}
            aria-label={table ? `Show ${title} as a chart` : `Show ${title} as a table`}
            title={table ? 'Chart' : 'Table'}
            onClick={() => setTable(!table)}
          />
        </div>
      </div>

      {lines.length > 1 && (
        <ul className="mb-1 flex flex-wrap gap-x-4 gap-y-0.5">
          {lines.map((line) => (
            <li key={line.key} className="flex items-center gap-1.5">
              <Key slot={slots.get(line.key)!} />
              <span className="text-muted">{line.label}</span>
              <span className="font-medium">{show(latest(line.values))}</span>
            </li>
          ))}
        </ul>
      )}

      {table && <DataTable {...props} show={show} />}
      {/* biome-ignore lint/a11y/useSemanticElements: a chart that is read with the arrow keys, not a set of fields */}
      <div
        ref={box}
        tabIndex={table || lines.length === 0 ? -1 : 0}
        role="group"
        aria-label={`${title}, use the arrow keys to read values`}
        onKeyDown={move}
        onBlur={() => plot.current?.setCursor({ left: -10, top: -10 })}
        className={cx('relative rounded', table && 'h-0 overflow-hidden')}
        style={table ? undefined : { minHeight: HEIGHT }}
      >
        {lines.length === 0 && (
          <p className="grid place-items-center text-muted" style={{ height: HEIGHT }}>
            No data in this period
          </p>
        )}
        {tip && pointed && !table && (
          <div
            aria-live="polite"
            className="pointer-events-none absolute top-2 z-10 rounded-lg border border-line bg-surface px-3 py-2 shadow-lg"
            style={{
              left: tip.left,
              translate: tip.left > tip.width / 2 ? 'calc(-100% - 12px)' : '12px',
            }}
          >
            <p className="mb-1 whitespace-nowrap text-muted">{when(pointed, step)}</p>
            <ul>
              {lines
                .map((line) => ({
                  line,
                  value: line.values[tip.index] ?? null,
                  peak: line.peaks[tip.index] ?? null,
                }))
                .toSorted((a, b) => (b.value ?? -1) - (a.value ?? -1))
                .map(({ line, value, peak }) => (
                  <li key={line.key} className="flex items-center gap-2 whitespace-nowrap">
                    <Key slot={slots.get(line.key)!} />
                    <span className="font-semibold tabular-nums">{show(value)}</span>
                    <span className="text-muted">
                      {single ? '' : line.label}
                      {value !== null && peak !== null && show(peak) !== show(value) && ` peak ${show(peak)}`}
                    </span>
                  </li>
                ))}
              {limits.map((limit) => (
                <li key={limit.label} className="flex gap-2 whitespace-nowrap text-muted">
                  <span>{`${limit.label} at ${show(limit.value)}`}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </section>
  );
}

const Key = ({ slot }: { slot: number }) => (
  <span
    aria-hidden
    className="h-0.5 w-3.5 shrink-0 rounded-full"
    style={{ background: `var(--series-${slot})` }}
  />
);

function DataTable({
  title,
  ts,
  step,
  lines,
  limits = [],
  show,
}: Props & { show: (value: number | null) => string }) {
  return (
    <div className="max-h-[14.5rem] overflow-auto rounded-lg border border-line">
      <table className="grid-table">
        <caption className="sr-only">
          {title}
          {limits.map((limit) => `, ${limit.label} at ${show(limit.value)}`)}
        </caption>
        <thead className="sticky top-0 bg-surface">
          <tr>
            <th scope="col">Time</th>
            {lines.map((line) => (
              <th key={line.key} scope="col" className="num">
                {line.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {ts
            .map((t, i) => ({ t, values: lines.map((line) => line.values[i] ?? null) }))
            .filter(({ values }) => values.some((value) => value !== null))
            .toReversed()
            .map(({ t, values }) => (
              <tr key={t}>
                <td className="whitespace-nowrap">{when(t, step)}</td>
                {values.map((value, i) => (
                  <td key={lines[i]!.key} className="num">
                    {show(value)}
                  </td>
                ))}
              </tr>
            ))}
        </tbody>
      </table>
    </div>
  );
}

/** A line without axes for a card; the number next to it carries the value. */
export function Sparkline({ values, top }: { values: (number | null)[]; top: number }) {
  const [w, h] = [120, 32];
  const x = (i: number) => (i / Math.max(1, values.length - 1)) * w;
  const y = (v: number) => h - 1 - (Math.min(v, top) / top) * (h - 2);
  const path = values
    .map((v, i) =>
      v === null ? '' : `${values[i - 1] == null ? 'M' : 'L'}${x(i).toFixed(1)} ${y(v).toFixed(1)}`,
    )
    .join('');
  return (
    <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden="true" className="h-8 w-full">
      <path
        d={path}
        fill="none"
        stroke="var(--series-1)"
        strokeWidth="1.5"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}
