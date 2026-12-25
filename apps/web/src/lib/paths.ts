/** Only paths inside this site; "//host" and "/\\host" would leave it. */
export const inside = (next: string | null): string => (next && /^\/(?![/\\])/.test(next) ? next : '/');
