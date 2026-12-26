import {
  CircleCheck,
  CircleDashed,
  LoaderCircle,
  type LucideIcon,
  OctagonAlert,
  TriangleAlert,
  X,
} from 'lucide-react';
import {
  type ButtonHTMLAttributes,
  cloneElement,
  type ReactElement,
  type ReactNode,
  useEffect,
  useId,
  useRef,
} from 'react';
import type { Tone } from './status';

export const cx = (...names: (string | false | null | undefined)[]) => names.filter(Boolean).join(' ');
/** The program words its errors like Rust does, without a capital. */
export const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
export const message = (error: unknown) => sentence(error instanceof Error ? error.message : String(error));

const LOOK = {
  primary: 'bg-accent text-white hover:brightness-110',
  secondary: 'border border-edge/60 bg-surface hover:bg-raised',
  danger: 'border border-critical/60 bg-surface text-critical-ink hover:bg-critical/8',
  quiet: 'text-muted hover:bg-raised hover:text-ink',
} as const;

export function Button({
  look = 'secondary',
  icon: Icon,
  busy = false,
  className,
  children,
  disabled,
  ...rest
}: {
  look?: keyof typeof LOOK;
  icon?: LucideIcon;
  busy?: boolean;
} & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      className={cx(
        'inline-flex min-h-9 items-center justify-center gap-2 rounded-lg px-3 py-1.5 font-medium whitespace-nowrap transition-colors disabled:cursor-not-allowed disabled:opacity-55',
        LOOK[look],
        !children && 'w-9 px-0',
        className,
      )}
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

const TONES: Record<Tone, { icon: LucideIcon; ink: string; wash: string }> = {
  good: { icon: CircleCheck, ink: 'text-good-ink', wash: 'border-good/40 bg-good/8' },
  warning: { icon: TriangleAlert, ink: 'text-warning-ink', wash: 'border-warning/50 bg-warning/10' },
  critical: { icon: OctagonAlert, ink: 'text-critical-ink', wash: 'border-critical/40 bg-critical/8' },
  muted: { icon: CircleDashed, ink: 'text-muted', wash: 'border-line bg-raised' },
};

/** Always an icon with a word, never a colour alone. */
export function Status({ tone, children }: { tone: Tone; children: ReactNode }) {
  const { icon: Icon, ink } = TONES[tone];
  return (
    <span className={cx('inline-flex items-center gap-1.5 font-medium whitespace-nowrap', ink)}>
      <Icon aria-hidden className="size-4 shrink-0" />
      {children}
    </span>
  );
}

export function Notice({ tone, title, children }: { tone: Tone; title?: string; children?: ReactNode }) {
  const { icon: Icon, ink, wash } = TONES[tone];
  return (
    <div
      role={tone === 'critical' ? 'alert' : undefined}
      className={cx('copy flex gap-3 rounded-lg border px-3 py-2.5', wash)}
    >
      <Icon aria-hidden className={cx('mt-0.5 size-4 shrink-0', ink)} />
      <div className="min-w-0 break-words whitespace-pre-line">
        {title && <p className="font-medium">{title}</p>}
        {children}
      </div>
    </div>
  );
}

export function Meter({ label, value }: { label: string; value: number | null }) {
  const level = value === null ? 'none' : value >= 92 ? 'critical' : value >= 80 ? 'warning' : 'normal';
  const fill = { critical: 'bg-critical', warning: 'bg-warning', normal: 'bg-accent', none: '' };
  const track = {
    critical: 'bg-critical/20',
    warning: 'bg-warning/25',
    normal: 'bg-accent/20',
    none: 'bg-raised',
  };
  const text = value === null ? 'no data' : `${Math.round(value)}%`;
  return (
    <div>
      <div className="flex justify-between gap-2">
        <span className="text-muted">{label}</span>
        <span className="font-medium tabular-nums">{value === null ? '–' : text}</span>
      </div>
      {/* biome-ignore lint/a11y/useSemanticElements: browsers do not let CSS style a meter element reliably */}
      <div
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(value ?? 0)}
        aria-valuetext={text}
        className={cx('mt-1 h-1.5 overflow-hidden rounded-full', track[level])}
      >
        <div
          className={cx('h-full rounded-full transition-[width] duration-500', fill[level])}
          style={{ width: `${Math.min(100, Math.max(0, value ?? 0))}%` }}
        />
      </div>
    </div>
  );
}

export function Card({ title, aside, children }: { title?: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-xl border border-line bg-surface">
      {title && (
        <div className="flex min-h-12 items-center justify-between gap-4 px-4 pt-2 pb-1">
          <h2 className="font-semibold">{title}</h2>
          <div className="text-muted">{aside}</div>
        </div>
      )}
      {children}
    </section>
  );
}

export function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: ReactNode;
  children: ReactElement<{ id?: string; 'aria-describedby'?: string }>;
}) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="mb-1 block font-medium">
        {label}
      </label>
      {cloneElement(children, { id, 'aria-describedby': hint ? `${id}-hint` : undefined })}
      {hint && (
        <p id={`${id}-hint`} className="mt-1 text-muted">
          {hint}
        </p>
      )}
    </div>
  );
}

/** Closes with Escape or the cross, unless work is running in it. */
export function Dialog({
  title,
  locked = false,
  onClose,
  children,
}: {
  title: string;
  locked?: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useId();
  useEffect(() => {
    ref.current?.showModal();
    // Without this the cross in the corner has the focus.
    ref.current?.querySelector<HTMLElement>('input:not([type=checkbox])')?.focus();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-labelledby={heading}
      className="w-[32rem] max-w-[calc(100vw-2rem)] rounded-2xl border border-line bg-surface p-0 shadow-2xl"
      onCancel={(event) => {
        event.preventDefault();
        if (!locked) onClose();
      }}
    >
      <div className="flex items-center justify-between gap-4 px-5 pt-4">
        <h2 id={heading} className="text-lg font-semibold tracking-tight">
          {title}
        </h2>
        <Button look="quiet" icon={X} aria-label="Close" disabled={locked} onClick={onClose} />
      </div>
      <div className="space-y-4 px-5 pt-3 pb-5">{children}</div>
    </dialog>
  );
}

export const Actions = ({ children }: { children: ReactNode }) => (
  <div className="flex flex-wrap justify-end gap-2 pt-1">{children}</div>
);
