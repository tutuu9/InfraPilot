'use client';

import type { Severity } from '@infrapilot/contracts';
import {
  CircleCheck,
  CircleDashed,
  CircleX,
  Info,
  LoaderCircle,
  type LucideIcon,
  OctagonAlert,
  TriangleAlert,
  X,
} from 'lucide-react';
import Link from 'next/link';
import {
  type ButtonHTMLAttributes,
  type ComponentProps,
  cloneElement,
  type ReactElement,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import type { ApiFailure } from '@/lib/api';
import { formatAgo, formatFull } from '@/lib/format';

export const cx = (...names: (string | false | null | undefined)[]) => names.filter(Boolean).join(' ');

// ---- text and layout

export function PageHeader({
  title,
  lead,
  above,
  children,
}: {
  title: string;
  lead?: ReactNode;
  above?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <header className="mb-5 flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
      <title>{`${title} · InfraPilot`}</title>
      <div className="min-w-0">
        {above}
        <h1 className="text-xl font-semibold tracking-tight text-balance break-words">{title}</h1>
        {lead && <div className="mt-1 text-muted">{lead}</div>}
      </div>
      {children && <div className="flex flex-wrap items-center gap-2">{children}</div>}
    </header>
  );
}

export function Card({
  title,
  aside,
  flush = false,
  className,
  children,
  ...rest
}: { title?: ReactNode; aside?: ReactNode; flush?: boolean } & Omit<ComponentProps<'section'>, 'title'>) {
  return (
    <section
      className={cx(
        'min-w-0 rounded-xl border border-line bg-surface',
        // Without a heading the first row of a list touches the edge of the card.
        !title && flush && 'edgeless',
        className,
      )}
      {...rest}
    >
      {title && (
        <div className="flex min-h-12 flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 pt-2 pb-1">
          <h2 className="font-semibold">{title}</h2>
          {aside && <div className="flex items-center gap-2 text-muted">{aside}</div>}
        </div>
      )}
      <div className={flush ? 'pb-1' : cx('px-4 pb-4', !title && 'pt-4')}>{children}</div>
    </section>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="px-4 py-8 text-center">
      <p className="font-medium">{title}</p>
      {children && <div className="mx-auto mt-1 max-w-prose text-muted">{children}</div>}
    </div>
  );
}

export function Loading({ rows = 3 }: { rows?: number }) {
  return (
    <div role="status" className="space-y-3 p-4">
      <span className="sr-only">Loading</span>
      {Array.from({ length: rows }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: identical placeholders
        <div key={i} className="h-4 animate-pulse rounded bg-raised" style={{ width: `${90 - i * 14}%` }} />
      ))}
    </div>
  );
}

type Tone = Severity | 'good';
const TONES: Record<Tone, { icon: LucideIcon; ink: string; mark: string; wash: string }> = {
  critical: {
    icon: OctagonAlert,
    ink: 'text-critical-ink',
    mark: 'text-critical',
    wash: 'border-critical/40 bg-critical/8',
  },
  warning: {
    icon: TriangleAlert,
    ink: 'text-warning-ink',
    mark: 'text-warning-ink',
    wash: 'border-warning/50 bg-warning/10',
  },
  info: { icon: Info, ink: 'text-link', mark: 'text-link', wash: 'border-line bg-raised' },
  good: { icon: CircleCheck, ink: 'text-good-ink', mark: 'text-good-ink', wash: 'border-good/40 bg-good/8' },
};

export function Notice({ tone, title, children }: { tone: Tone; title?: ReactNode; children?: ReactNode }) {
  const { icon: Icon, mark, wash } = TONES[tone];
  return (
    <div
      role={tone === 'critical' ? 'alert' : undefined}
      className={cx('flex gap-3 rounded-lg border px-3 py-2.5', wash)}
    >
      <Icon aria-hidden className={cx('mt-0.5 size-4 shrink-0', mark)} />
      <div className="min-w-0 break-words">
        {title && <p className="font-medium">{title}</p>}
        {children}
      </div>
    </div>
  );
}

/** What to show while a query has no data: its error, or a placeholder. */
export function Pending({ error, rows }: { error: ApiFailure | null; rows?: number }) {
  if (!error) return <Loading rows={rows} />;
  return (
    <div className="p-4">
      <Notice tone="critical" title={error.status === 404 ? 'Not found' : 'This could not be loaded'}>
        <p>{error.message}</p>
      </Notice>
    </div>
  );
}

// ---- status: always an icon with a word, never a colour alone

export function Status({
  tone,
  icon,
  children,
}: {
  tone: Tone | 'muted';
  icon?: LucideIcon;
  children: ReactNode;
}) {
  const look = tone === 'muted' ? { icon: CircleDashed, ink: 'text-muted' } : TONES[tone];
  const Icon = icon ?? look.icon;
  return (
    <span className={cx('inline-flex items-start gap-1.5 font-medium md:whitespace-nowrap', look.ink)}>
      <Icon aria-hidden className="mt-0.5 size-4 shrink-0" />
      {children}
    </span>
  );
}

const SEVERITY = { critical: 'Critical', warning: 'Warning', info: 'Info' } as const;
export const SeverityMark = ({ severity }: { severity: Severity }) => (
  <Status tone={severity}>{SEVERITY[severity]}</Status>
);

export const Healthy = ({ ok, yes = 'Healthy', no }: { ok: boolean; yes?: string; no: string }) =>
  ok ? (
    <Status tone="good">{yes}</Status>
  ) : (
    <Status tone="critical" icon={CircleX}>
      {no}
    </Status>
  );

export function Tag({ children, title }: { children: ReactNode; title?: string }) {
  return (
    <span
      title={title}
      className="inline-flex items-center gap-1 rounded-md bg-raised px-1.5 py-0.5 text-xs font-medium text-muted"
    >
      {children}
    </span>
  );
}

export function Meter({
  label,
  value,
  warn = 80,
  bad = 92,
}: {
  label: string;
  value: number | null;
  warn?: number;
  bad?: number;
}) {
  const level = value === null ? null : value >= bad ? 'critical' : value >= warn ? 'warning' : 'normal';
  const fill = { critical: 'bg-critical', warning: 'bg-warning', normal: 'bg-accent' };
  const track = { critical: 'bg-critical/20', warning: 'bg-warning/25', normal: 'bg-accent/20' };
  return (
    <div>
      <div className="flex justify-between gap-2">
        <span className="text-muted">{label}</span>
        <span className="font-medium tabular-nums">
          {level === 'critical' && 'High, '}
          {value === null ? '–' : `${Math.round(value)}%`}
        </span>
      </div>
      {/* biome-ignore lint/a11y/useSemanticElements: browsers do not let CSS style a meter element reliably */}
      <div
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={value === null ? 0 : Math.round(value)}
        aria-valuetext={value === null ? 'no data' : `${Math.round(value)}%`}
        className={cx('mt-1 h-1.5 overflow-hidden rounded-full', level ? track[level] : 'bg-raised')}
      >
        {level && (
          <div
            className={cx('h-full rounded-full', fill[level])}
            style={{ width: `${Math.min(100, Math.max(1, value!))}%` }}
          />
        )}
      </div>
    </div>
  );
}

/** Relative time that stays current; the exact moment is in the title. */
export function Ago({ at }: { at: string | number }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick((n) => n + 1), 15_000);
    return () => clearInterval(timer);
  }, []);
  return (
    <time dateTime={new Date(at).toISOString()} title={formatFull(at)} className="whitespace-nowrap">
      {formatAgo(at)}
    </time>
  );
}

// ---- controls

const BUTTON = {
  primary: 'bg-accent text-white hover:brightness-110',
  secondary: 'border border-edge/60 bg-surface hover:bg-raised',
  danger: 'border border-critical/60 bg-surface text-critical-ink hover:bg-critical/8',
  quiet: 'text-muted hover:bg-raised hover:text-ink',
} as const;
const SHAPE =
  'inline-flex min-h-10 items-center justify-center gap-2 rounded-lg px-3 py-1.5 font-medium whitespace-nowrap transition-colors md:min-h-9 disabled:cursor-not-allowed disabled:opacity-55';

type ButtonLook = { look?: keyof typeof BUTTON; icon?: LucideIcon };

export function Button({
  look = 'secondary',
  icon: Icon,
  busy = false,
  className,
  children,
  disabled,
  ...rest
}: ButtonLook & { busy?: boolean } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      className={cx(SHAPE, BUTTON[look], !children && 'w-10 px-0 md:w-9', className)}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      {...rest}
    >
      {busy ? (
        <LoaderCircle aria-hidden className="size-4 animate-spin" />
      ) : (
        Icon && <Icon aria-hidden className="size-4 shrink-0" />
      )}
      {children}
    </button>
  );
}

export function LinkButton({
  look = 'secondary',
  icon: Icon,
  className,
  children,
  ...rest
}: ButtonLook & ComponentProps<typeof Link>) {
  return (
    <Link className={cx(SHAPE, BUTTON[look], className)} {...rest}>
      {Icon && <Icon aria-hidden className="size-4 shrink-0" />}
      {children}
    </Link>
  );
}

export const TextLink = ({ className, ...rest }: ComponentProps<typeof Link>) => (
  <Link className={cx('text-link underline-offset-2 hover:underline', className)} {...rest} />
);

/** Ties a label, a hint and an error to exactly one control. */
export function Field({
  label,
  hint,
  error,
  className,
  children,
}: {
  label: string;
  hint?: ReactNode;
  error?: string | null;
  className?: string;
  children: ReactElement<{ id?: string; 'aria-describedby'?: string; 'aria-invalid'?: boolean }>;
}) {
  const id = useId();
  const described = [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(' ');
  return (
    <div className={className}>
      <label htmlFor={id} className="mb-1 block font-medium">
        {label}
      </label>
      {cloneElement(children, {
        id,
        'aria-describedby': described || undefined,
        'aria-invalid': error ? true : undefined,
      })}
      {hint && (
        <p id={`${id}-hint`} className="mt-1 text-muted">
          {hint}
        </p>
      )}
      {error && (
        <p id={`${id}-error`} className="mt-1 text-critical-ink">
          {error}
        </p>
      )}
    </div>
  );
}

export const Check = ({ label, ...rest }: { label: ReactNode } & ComponentProps<'input'>) => (
  <label className="flex min-h-9 items-start gap-2.5 py-1.5">
    <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-accent" {...rest} />
    <span>{label}</span>
  </label>
);

/** One choice out of a few, as buttons in a row. */
export function Segments<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <fieldset className="strip inline-flex max-w-full min-w-0 rounded-lg border border-line bg-surface p-0.5">
      <legend className="sr-only">{label}</legend>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={option.value === value}
          onClick={() => onChange(option.value)}
          className={cx(
            'min-h-9 grow rounded-md px-2 whitespace-nowrap sm:px-3 md:min-h-8',
            option.value === value ? 'bg-raised font-semibold' : 'text-muted hover:text-ink',
          )}
        >
          {option.label}
        </button>
      ))}
    </fieldset>
  );
}

export function Tabs({
  tabs,
  current,
}: {
  tabs: { id: string; label: string; count?: number }[];
  current: string;
}) {
  const ref = useRef<HTMLElement>(null);
  // On a phone the strip is wider than the screen, and the current tab may be outside.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new tab has to be shown as well
  useEffect(() => {
    ref.current?.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest', inline: 'center' });
  }, [current]);
  return (
    <nav
      ref={ref}
      aria-label="Sections"
      className="strip -mx-4 mb-5 border-b border-line px-4 md:mx-0 md:px-0"
    >
      <ul className="flex gap-1">
        {tabs.map(({ id, label, count }) => (
          <li key={id}>
            <Link
              href={`?tab=${id}`}
              scroll={false}
              aria-current={id === current ? 'page' : undefined}
              className={cx(
                'flex min-h-11 items-center gap-1.5 border-b-2 px-3 whitespace-nowrap',
                id === current
                  ? 'border-accent font-semibold'
                  : 'border-transparent text-muted hover:text-ink',
              )}
            >
              {label}
              {count !== undefined && count > 0 && <Tag>{count}</Tag>}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/** The browser's own modal: focus stays inside, Escape closes it. */
export function Dialog({
  title,
  open,
  onClose,
  children,
}: {
  title: string;
  open: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useId();
  useEffect(() => {
    const dialog = ref.current!;
    if (open && !dialog.open) {
      dialog.showModal();
      // The browser would start at the close button, where Enter throws everything away.
      dialog.querySelector<HTMLElement>('[data-content] :is(input, select, textarea, button)')?.focus();
    }
    if (!open && dialog.open) dialog.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      aria-labelledby={heading}
      onClose={onClose}
      className="m-auto max-h-[calc(100dvh-1.5rem)] w-[min(34rem,calc(100vw-1.5rem))] overflow-y-auto rounded-xl border border-line bg-surface p-0 text-ink shadow-xl"
    >
      {open && (
        <>
          <div className="sticky top-0 z-10 flex items-center justify-between gap-4 border-b border-line bg-surface py-2 pr-2 pl-4">
            <h2 id={heading} className="font-semibold">
              {title}
            </h2>
            <Button look="quiet" icon={X} aria-label="Close" onClick={onClose} />
          </div>
          <div data-content className="p-4">
            {children}
          </div>
        </>
      )}
    </dialog>
  );
}

/** "spec.criticalDays" becomes "Critical days". */
function describeIssue({ path, message }: ApiFailure['issues'][number]): string {
  const field = path
    .split('.')
    .at(-1)!
    .replace(/([A-Z])/g, ' $1')
    .toLowerCase();
  return [field, message]
    .filter(Boolean)
    .join(': ')
    .replace(/^./, (c) => c.toUpperCase());
}

/** A form with its error message and its buttons. */
export function Form({
  submit,
  look = 'primary',
  busy,
  error,
  onSubmit,
  onCancel,
  children,
}: {
  submit: string;
  look?: keyof typeof BUTTON;
  busy: boolean;
  error: ApiFailure | null;
  onSubmit: () => void;
  onCancel?: () => void;
  children: ReactNode;
}) {
  const problems = error?.issues.map(describeIssue) ?? [];
  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      {children}
      {error && (
        <Notice tone="critical" title={problems.length === 0 ? error.message : problems[0]!}>
          {problems.slice(1).map((problem) => (
            <p key={problem}>{problem}</p>
          ))}
        </Notice>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        {onCancel && <Button onClick={onCancel}>Cancel</Button>}
        <Button type="submit" look={look} busy={busy}>
          {submit}
        </Button>
      </div>
    </form>
  );
}

/** Asks once more before something that cannot be undone. */
export function Confirm({
  title,
  submit,
  open,
  busy,
  error,
  onConfirm,
  onClose,
  children,
}: {
  title: string;
  submit: string;
  open: boolean;
  busy: boolean;
  error: ApiFailure | null;
  onConfirm: () => void;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <Dialog title={title} open={open} onClose={onClose}>
      <Form submit={submit} look="danger" busy={busy} error={error} onSubmit={onConfirm} onCancel={onClose}>
        <div className="space-y-2">{children}</div>
      </Form>
    </Dialog>
  );
}
