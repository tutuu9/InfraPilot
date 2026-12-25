'use client';

import type { CurrentUser, Overview, Role } from '@infrapilot/contracts';
import { hasRole } from '@infrapilot/contracts';
import {
  Activity,
  BellRing,
  Bot,
  Boxes,
  Gauge,
  LogOut,
  type LucideIcon,
  Menu,
  ScrollText,
  Server,
  ShieldCheck,
  Siren,
  UserRound,
  Users,
} from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { type ReactNode, useEffect, useState } from 'react';
import { api, useApi, useMe, useSend } from '@/lib/api';
import { Logo } from './logo';
import { Button, cx, Dialog, Pending } from './ui';

interface Item {
  href: string;
  label: string;
  icon: LucideIcon;
  role?: Role;
  count?: (overview: Overview) => number;
}

const ITEMS: Item[] = [
  { href: '/', label: 'Overview', icon: Gauge },
  { href: '/incidents', label: 'Incidents', icon: Siren, count: (o) => o.incidents.open },
  { href: '/servers', label: 'Servers', icon: Server },
  { href: '/services', label: 'Services', icon: Boxes },
  { href: '/assistant', label: 'Assistant', icon: Bot },
  { href: '/approvals', label: 'Approvals', icon: ShieldCheck, count: (o) => o.pendingActions },
  { href: '/rules', label: 'Alert rules', icon: BellRing },
];
const ADMIN: Item[] = [
  { href: '/users', label: 'Users', icon: Users, role: 'admin' },
  { href: '/audit', label: 'Audit log', icon: ScrollText, role: 'admin' },
  { href: '/system', label: 'System', icon: Activity, role: 'admin' },
];
/** The four most needed pages on a phone; the rest is behind "Menu". */
const THUMB = ['/', '/incidents', '/servers', '/approvals'];

const isCurrent = (path: string, href: string) =>
  href === '/' ? path === '/' : path === href || path.startsWith(`${href}/`);

function Count({ value }: { value: number }) {
  if (value === 0) return null;
  return (
    <span className="ml-auto rounded-full bg-critical px-1.5 text-xs leading-5 font-semibold text-white tabular-nums">
      {value}
    </span>
  );
}

function Navigation({ user, overview }: { user: CurrentUser; overview?: Overview }) {
  const path = usePathname();
  const list = (items: Item[]) => (
    <ul className="space-y-0.5">
      {items
        .filter((item) => !item.role || hasRole(user.role, item.role))
        .map(({ href, label, icon: Icon, count }) => {
          const current = isCurrent(path, href);
          return (
            <li key={href}>
              <Link
                href={href}
                aria-current={current ? 'page' : undefined}
                className={cx(
                  'flex min-h-11 items-center gap-3 rounded-lg px-3 lg:min-h-9',
                  current ? 'bg-raised font-semibold' : 'text-muted hover:bg-raised hover:text-ink',
                )}
              >
                <Icon aria-hidden className="size-4 shrink-0" />
                {label}
                {count && overview && <Count value={count(overview)} />}
              </Link>
            </li>
          );
        })}
    </ul>
  );
  return (
    <nav aria-label="Main" className="flex-1 space-y-4 overflow-y-auto">
      {list(ITEMS)}
      {hasRole(user.role, 'admin') && (
        <div>
          <p className="px-3 pb-1 text-xs font-medium text-muted">Administration</p>
          {list(ADMIN)}
        </div>
      )}
    </nav>
  );
}

function Account({ user }: { user: CurrentUser }) {
  const logout = useSend(
    () => api('/auth/logout', { method: 'POST' }),
    () => location.assign('/login'),
  );
  return (
    <div className="flex items-center gap-1 border-t border-line pt-3">
      <Link
        href="/account"
        className="flex min-w-0 flex-1 items-center gap-3 rounded-lg px-3 py-1.5 hover:bg-raised"
      >
        <UserRound aria-hidden className="size-4 shrink-0 text-muted" />
        <span className="min-w-0">
          <span className="block truncate font-medium">{user.name}</span>
          <span className="block truncate text-xs text-muted capitalize">{user.role}</span>
        </span>
      </Link>
      <Button
        look="quiet"
        icon={LogOut}
        aria-label="Sign out"
        busy={logout.isPending}
        onClick={() => logout.mutate()}
      />
    </div>
  );
}

export function Shell({ children }: { children: ReactNode }) {
  const path = usePathname();
  const { data: user, error } = useMe();
  const { data: overview } = useApi<Overview>(user ? '/overview' : null);
  const [menu, setMenu] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new page closes the menu
  useEffect(() => setMenu(false), [path]);
  if (!user) return <Pending error={error?.status === 401 ? null : error} />;

  return (
    <div className="lg:pl-60">
      <a
        href="#content"
        className="sr-only z-50 rounded-lg bg-accent px-3 py-2 text-white focus:not-sr-only focus:fixed focus:top-2 focus:left-2"
      >
        Skip to content
      </a>
      <aside className="fixed inset-y-0 left-0 hidden w-60 flex-col gap-5 border-r border-line bg-surface p-3 lg:flex">
        <Logo className="px-2 pt-2 text-base" />
        <Navigation user={user} overview={overview} />
        <Account user={user} />
      </aside>
      <main
        id="content"
        className="mx-auto max-w-[90rem] px-4 pt-5 pb-28 md:px-6 lg:pb-10"
        // Lets "Skip to content" move the focus here.
        tabIndex={-1}
        style={{ outline: 'none' }}
      >
        {children}
      </main>

      <nav
        aria-label="Quick"
        className="fixed inset-x-0 bottom-0 z-20 border-t border-line bg-surface pb-[env(safe-area-inset-bottom)] lg:hidden"
      >
        <ul className="grid grid-cols-5">
          {ITEMS.filter((item) => THUMB.includes(item.href)).map(({ href, label, icon: Icon, count }) => {
            const current = isCurrent(path, href);
            const waiting = count && overview ? count(overview) : 0;
            return (
              <li key={href}>
                <Link
                  href={href}
                  aria-current={current ? 'page' : undefined}
                  className={cx(
                    'relative flex h-14 flex-col items-center justify-center gap-1 text-xs',
                    current ? 'font-semibold' : 'text-muted',
                  )}
                >
                  <Icon aria-hidden className="size-5" />
                  {label}
                  {waiting > 0 && (
                    <span className="absolute top-1.5 left-1/2 ml-2 min-w-4 rounded-full bg-critical px-1 text-center text-[0.6875rem] leading-4 font-semibold text-white">
                      {waiting}
                      <span className="sr-only"> waiting</span>
                    </span>
                  )}
                </Link>
              </li>
            );
          })}
          <li>
            <button
              type="button"
              onClick={() => setMenu(true)}
              className="flex h-14 w-full flex-col items-center justify-center gap-1 text-xs text-muted"
            >
              <Menu aria-hidden className="size-5" />
              Menu
            </button>
          </li>
        </ul>
      </nav>
      <Dialog title="Menu" open={menu} onClose={() => setMenu(false)}>
        <div className="space-y-3">
          <Navigation user={user} overview={overview} />
          <Account user={user} />
        </div>
      </Dialog>
    </div>
  );
}
