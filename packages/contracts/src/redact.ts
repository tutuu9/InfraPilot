import { createHash } from 'node:crypto';
import { isIP } from 'node:net';

/**
 * Removes secrets and personal data from text. The agent already did this once; the API repeats it before
 * storage and the assistant before every prompt. Mirrors `crates/agent/src/redact.rs`: both run the same
 * fixture file.
 */

const SECRET_NAME =
  '(?:password|passwd|pwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|session(?:[_-]?id)?)';
const QUOTED_VALUE = `"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'`;

const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
const AUTH_HEADER = /\b(authorization["']?\s*[:=]\s*["']?)(?:(?:bearer|basic|digest|token)\s+)?[^\s"',;]+/gi;
const BEARER = /\b(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const COOKIE = /\b((?:set-)?cookie\s*[:=]\s*)[^\r\n]+/gi;
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/g;
const URL_CREDENTIALS = /\b([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^\s/@:]*:[^\s/@]+@/g;
const QUOTED_SECRET = new RegExp(
  `(["'](?:[a-z0-9_.-]*[_.-])?${SECRET_NAME}["']\\s*:\\s*)(?:${QUOTED_VALUE}|[^\\s,}\\]]+)`,
  'gi',
);
const SECRET_PAIR = new RegExp(
  `\\b((?:[a-z0-9]+[_.-])*${SECRET_NAME}\\s*[=:]\\s*)(?:${QUOTED_VALUE}|[^\\s,;&]+)`,
  'gi',
);
const KNOWN_TOKEN =
  /\b(?:AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{16,}|[sr]k_(?:live|test)_[A-Za-z0-9]{10,}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[A-Za-z0-9_-]{30,})/g;
const TELEGRAM_TOKEN = /\d{8,10}:[A-Za-z0-9_-]{30,}/g;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const CARD = /\b\d(?:[ -]?\d){12,18}\b/g;
const PHONE = /\+\d{10,15}\b/g;
const IPV4 = /\b\d{1,3}(?:\.\d{1,3}){3}\b/g;
const IPV6 = /[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,7}(?:%[a-z0-9]+)?/gi;
const OPAQUE = /\b[A-Za-z0-9_+=-]{32,}/g;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class Redactor {
  constructor(private readonly salt: string) {}

  redact(input: string): string {
    return input
      .replace(PRIVATE_KEY, '[private-key]')
      .replace(COOKIE, '$1[secret]')
      .replace(JWT, '[jwt]')
      .replace(AUTH_HEADER, '$1[secret]')
      .replace(BEARER, '$1[secret]')
      .replace(URL_CREDENTIALS, '$1[secret]@')
      .replace(QUOTED_SECRET, '$1"[secret]"')
      .replace(SECRET_PAIR, '$1[secret]')
      .replace(KNOWN_TOKEN, '[token]')
      .replace(TELEGRAM_TOKEN, '[token]')
      .replace(EMAIL, (match) => this.pseudonym('email', match))
      .replace(CARD, (match) => (luhn(match) ? '[card]' : match))
      .replace(PHONE, '[phone]')
      .replace(IPV4, (match) => this.address(match))
      .replace(IPV6, (match) => this.address(match))
      .replace(OPAQUE, (match) => (isOpaqueToken(match) ? '[token]' : match));
  }

  private pseudonym(kind: string, value: string): string {
    const hash = createHash('sha256').update(this.salt).update(value.toLowerCase()).digest('hex');
    return `<${kind}:${hash.slice(0, 8)}>`;
  }

  private address(raw: string): string {
    const bare = raw.split('%')[0]!;
    return isIP(bare) !== 0 && !isInternal(bare) ? this.pseudonym('ip', bare) : raw;
  }
}

/** Internal addresses identify a machine, not a person, and are essential for diagnosis. */
function isInternal(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number) as [number, number];
    return (
      a === 10 ||
      a === 127 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      ip === '0.0.0.0' ||
      ip === '255.255.255.255'
    );
  }
  const first = Number.parseInt(ip.split(':')[0] || '0', 16);
  return /^[0:]*:0*[01]?$/.test(ip) || (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
}

function luhn(candidate: string): boolean {
  const digits = [...candidate].filter((c) => c >= '0' && c <= '9').map(Number);
  if (digits.length < 13 || digits.length > 19) return false;
  const sum = digits.reverse().reduce((total, digit, i) => {
    const value = i % 2 === 1 ? digit * 2 : digit;
    return total + (value > 9 ? value - 9 : value);
  }, 0);
  return sum % 10 === 0;
}

/** Long mixed strings are almost always keys or hashes; long words and UUIDs are not. */
function isOpaqueToken(candidate: string): boolean {
  return (
    /\d/.test(candidate) && /[A-Za-z]/.test(candidate) && !UUID.test(candidate) && !looksLikeWords(candidate)
  );
}

function looksLikeWords(candidate: string): boolean {
  return /[-_]/.test(candidate) && candidate.split(/[-_]/).every((part) => part.length <= 12);
}
