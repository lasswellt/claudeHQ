export const DEFAULT_REPLACEMENT = '[REDACTED]';

/** Secret shapes redacted from any text that is stored or shown. */
export const SCRUB_PATTERNS: readonly string[] = [
  '-----BEGIN [A-Z ]*PRIVATE KEY-----[\\s\\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)',
  '\\b[A-Z][A-Z0-9_]*(?:SECRET|TOKEN|KEY|PASSWORD)=[^\\s]+',
  'sk-ant-[a-zA-Z0-9\\-_]+',
  'Bearer [a-zA-Z0-9\\-_.]+',
  '\\b(?:AKIA|ASIA)[A-Z0-9]{16}\\b',
  'ghp_[a-zA-Z0-9]+',
  'ghs_[a-zA-Z0-9]+',
  'github_pat_[a-zA-Z0-9_]+',
  'xoxb-[a-zA-Z0-9\\-]+',
  'xoxp-[a-zA-Z0-9\\-]+',
];

/**
 * Replace every secret-shaped substring of `text`.
 * @param text - input text
 * @param replacement - replacement string (default "[REDACTED]")
 * @returns text with secrets replaced
 */
export function scrubText(text: string, replacement: string = DEFAULT_REPLACEMENT): string {
  let result = text;
  for (const p of SCRUB_PATTERNS) {
    result = result.replace(new RegExp(p, 'g'), () => replacement);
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
