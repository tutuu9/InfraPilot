import { cx } from './ui';

export const Logo = ({ className }: { className?: string }) => (
  <span className={cx('flex items-center gap-2.5 font-semibold tracking-tight', className)}>
    <svg viewBox="0 0 32 32" className="size-7 shrink-0" aria-hidden="true">
      <rect width="32" height="32" rx="8" className="fill-accent" />
      <path d="M16 6.5 24 25l-8-4-8 4z" fill="#fff" />
    </svg>
    InfraPilot
  </span>
);
