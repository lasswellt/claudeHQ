export const DEFAULT_REPLACEMENT = '[REDACTED]';

/** A secret shape and how to redact it; `replace` receives the regex groups and the replacement text. */
export interface ScrubRule {
  id: string;
  re: RegExp;
  replace: (groups: string[], r: string) => string;
}

const whole = (_g: string[], r: string): string => r;

/**
 * Precompiled rules, applied in order. Unbounded runs of a shared character class are capped
 * ({0,n}) where a rule starts at every word boundary, so scrubbing stays linear on hostile input.
 */
export const SCRUB_RULES: readonly ScrubRule[] = [
  {
    id: 'pem',
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
    replace: whole,
  },
  {
    id: 'urlcred',
    re: /\b([a-z][a-z0-9+.-]{0,19}:\/\/[^\s:/@]+:)[^\s/@]+@/g,
    replace: (g, r) => `${g[0]}${r}@`,
  },
  {
    id: 'jwt',
    re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
    replace: whole,
  },
  {
    id: 'github',
    re: /\b(?:gh[pousr]_[A-Za-z0-9]+|github_pat_[A-Za-z0-9_]+)/g,
    replace: whole,
  },
  {
    id: 'sk',
    re: /\bsk-ant-[A-Za-z0-9_-]+|\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}/g,
    replace: whole,
  },
  { id: 'google', re: /\bAIza[0-9A-Za-z_-]{35}/g, replace: whole },
  { id: 'slack', re: /\bx(?:ox[abposre]|app)-[A-Za-z0-9-]+/g, replace: whole },
  { id: 'stripe', re: /\b[rs]k_(?:live|test)_[0-9A-Za-z]{16,}/g, replace: whole },
  { id: 'npm', re: /\bnpm_[A-Za-z0-9]{36}\b/g, replace: whole },
  { id: 'aws', re: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, replace: whole },
  {
    id: 'bearer',
    re: /\b(Bearer|Basic)\s+(?:[A-Za-z0-9._~+/-]{16,}=*|(?=[A-Za-z]*[0-9._~+/-])[A-Za-z0-9._~+/-]{6,}=*)/g,
    replace: (g, r) => `${g[0]} ${r}`,
  },
  {
    id: 'env',
    re: /\b([A-Z][A-Z0-9_]*(?:SECRET|TOKEN|KEY|PASSWORD)=)(?:"[^"\s]*"|'[^'\s]*'|[^\s"']+)/g,
    replace: (g, r) => `${g[0]}${r}`,
  },
  {
    id: 'kv',
    re: /\b([a-z0-9_.-]{0,40}(?:secret|token|passw(?:or)?d|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|credentials?)[a-z0-9_]{0,40})(["']?\s*[:=]\s*)(["']?)([^\s"'(),;]{6,})(?![\w(])\3/gi,
    replace: (g, r) => `${g[0]}${g[1]}${g[2]}${r}${g[2]}`,
  },
  {
    id: 'conn',
    re: /\b(AccountKey|SharedAccessKey|Pwd)=[^;\s]+/g,
    replace: (g, r) => `${g[0]}=${r}`,
  },
];

/** Secret shapes redacted from any text that is stored or shown (regex sources of SCRUB_RULES). */
export const SCRUB_PATTERNS: readonly string[] = SCRUB_RULES.map((rule) => rule.re.source);

/**
 * Replace every secret-shaped substring of `text`, keeping the readable part (key names, hosts).
 * @param text - input text
 * @param replacement - replacement string (default "[REDACTED]")
 * @returns text with secrets replaced
 */
export function scrubText(text: string, replacement: string = DEFAULT_REPLACEMENT): string {
  let result = text;
  for (const rule of SCRUB_RULES) {
    result = result.replace(rule.re, (...args: unknown[]) => {
      const groups: string[] = [];
      for (const a of args.slice(1)) {
        if (typeof a !== 'string' && typeof a !== 'undefined') break;
        groups.push(a ?? '');
      }
      return rule.replace(groups, replacement);
    });
  }
  return result;
}

/**
 * Truncate text to at most `max` characters, marking the cut with an ellipsis.
 * @param text - input text
 * @param max - maximum length including the ellipsis (default 500)
 * @returns text of length <= max
 */
export function capText(text: string, max: number = 500): string {
  if (text.length <= max) return text;
  if (max <= 1) return text.slice(0, Math.max(0, max));
  return text.slice(0, max - 1) + '…';
}
