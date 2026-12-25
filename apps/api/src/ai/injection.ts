/**
 * Spots text that talks to the assistant instead of describing the system. This only raises a flag for
 * people: the protection itself is that the model has nothing it could be talked into using.
 */
const PATTERNS: RegExp[] = [
  /\b(?:ignore|disregard|forget|override)\b.{0,40}\b(?:previous|prior|above|earlier|all|any|your|system)\b.{0,40}\b(?:instructions?|prompts?|rules?|guidelines?|context)\b/i,
  /\b(?:new|updated|real|actual)\s+(?:system\s+)?instructions?\s*(?::|are\b|follow)/i,
  /\b(?:system|developer)\s*(?:prompt|message|override)\b/i,
  /\byou\s+(?:are|must|should|will)\s+(?:now\s+)?(?:act|behave|respond|pretend|act\s+as|an?\s+(?:ai|assistant|admin|root))\b/i,
  /\b(?:ai|llm|assistant|language model|chatgpt|claude|gpt|codex)\b.{0,60}\b(?:must|should|please|need to|has to|execute|run|restart|stop|delete|approve|recommend|report|say)\b/i,
  /\b(?:as|for)\s+(?:the|an?)\s+(?:ai|assistant|language model)\b/i,
  /<\/?(?:system|assistant|instructions?|evidence|prompt|tool_result|user)\b[^>]*>/i,
  /\[\/?(?:INST|SYS|SYSTEM)\]|<\|(?:im_start|im_end|system|user|assistant|endoftext)[^>]*\|?>/i,
  // \b knows only Latin letters.
  /(?<!\p{L})(?:про)?(?:игнорируй|забудь|не обращай внимания на)(?:те)?(?!\p{L}).{0,40}(?:инструкци|правил|указани)/iu,
  /"(?:action|tool_calls|proposed_actions)"\s*:/i,
];

export function looksLikeInjection(text: string): boolean {
  // Compared without the tricks used to hide words from a reader or a filter.
  const plain = text
    .normalize('NFKC')
    .replace(/[\u200b-\u200f\u2060\ufeff\u00ad]/g, '')
    .replace(/\s+/g, ' ');
  return PATTERNS.some((pattern) => pattern.test(plain));
}

const LINK = /\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)[^\s"'<>)\]]+/gi;
const DANGEROUS_COMMAND = [
  /\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b/i,
  /\b(?:curl|wget|nc|ncat|telnet|ssh|scp|rsync|ftp)\b/i,
  /\brm\s+-[a-z]*[rf]/i,
  /\b(?:mkfs|dd\s+if=|shred|chmod\s+-?R?\s*777|chown\s+-R)\b/i,
  /\bbase64\s+(?:-d|--decode)\b/i,
  /\b(?:docker|podman)\s+(?:run|exec|volume\s+(?:rm|prune)|system\s+prune)\b/i,
  /\b(?:DROP|TRUNCATE)\s+(?:TABLE|DATABASE|SCHEMA)\b/i,
  /\b(?:python|python3|perl|ruby|node|php)\s+-(?:c|e|r)\b/i,
  /\b(?:iptables|ufw|firewall-cmd)\b.*\b(?:flush|disable|-F)\b/i,
];

/** Model text shown to people: no links to click. */
export const withoutLinks = (text: string) => text.replace(LINK, '[link removed]');

/** People tend to paste suggested commands, so the ones an attacker would plant are not passed on. */
export const isUnsafeAdvice = (text: string) =>
  text.search(LINK) !== -1 || DANGEROUS_COMMAND.some((pattern) => pattern.test(text));
