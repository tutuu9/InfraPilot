import { formatDuration } from '@infrapilot/contracts';

/** The interface is English with a 24-hour clock, in the viewer's own time zone. */
const clock = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' });
const precise = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const day = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' });
const full = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'long' });

type Moment = string | number | Date;
const at = (value: Moment) => new Date(value);

export const formatClock = (value: Moment) => clock.format(at(value));
export const formatPrecise = (value: Moment) => precise.format(at(value));
export const formatDay = (value: Moment) => day.format(at(value));
export const formatFull = (value: Moment) => full.format(at(value));
export const formatMoment = (value: Moment) => `${formatDay(value)}, ${formatClock(value)}`;

export function formatAgo(value: Moment, now = Date.now()): string {
  const seconds = Math.round((now - at(value).getTime()) / 1000);
  if (Math.abs(seconds) < 10) return 'just now';
  const [amount] = formatDuration(Math.abs(seconds)).split(' ');
  return seconds > 0 ? `${amount} ago` : `in ${amount}`;
}

export const formatBetween = (from: Moment, to: Moment | null, now = Date.now()) =>
  formatDuration(((to === null ? now : at(to).getTime()) - at(from).getTime()) / 1000);

export const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;
