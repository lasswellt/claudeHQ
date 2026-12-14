import { describe, it, expect } from 'vitest';
import { scrubText, capText } from '../scrub.js';

describe('scrubText', () => {
  const cases: Array<[string, string, string]> = [
    ['anthropic key', 'key sk-ant-abc123_x-y here', 'sk-ant-'],
    ['ANTHROPIC_API_KEY assignment', 'ANTHROPIC_API_KEY=abc123 next', 'abc123'],
    ['bearer', 'Authorization: Bearer abc.def-ghi', 'abc.def-ghi'],
    ['ghp', 'ghp_abcDEF123', 'ghp_abcDEF123'],
    ['ghs', 'ghs_abcDEF123', 'ghs_abcDEF123'],
    ['github_pat', 'github_pat_11AA_bb', 'github_pat_11AA_bb'],
    ['xoxb', 'xoxb-123-abc', 'xoxb-123-abc'],
    ['xoxp', 'xoxp-123-abc', 'xoxp-123-abc'],
    ['aws key', 'id AKIAIOSFODNN7EXAMPLE end', 'AKIAIOSFODNN7EXAMPLE'],
    ['db password', 'DB_PASSWORD=hunter2', 'hunter2'],
    ['api token', 'STRIPE_TOKEN=tok_live_1', 'tok_live_1'],
    ['secret', 'APP_SECRET=s3cr3t', 's3cr3t'],
    ['key', 'SIGNING_KEY=abcdef', 'abcdef'],
  ];
  for (const [name, input, secret] of cases) {
    it(`redacts ${name}`, () => {
      const out = scrubText(input);
      expect(out).toContain('[REDACTED]');
      expect(out).not.toContain(secret);
    });
  }

  it('redacts PEM private key block', () => {
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIabc\ndef\n-----END RSA PRIVATE KEY-----';
    const out = scrubText(`before\n${pem}\nafter`);
    expect(out).toBe('before\n[REDACTED]\nafter');
  });

  it('leaves ordinary text alone', () => {
    expect(scrubText('hello world, key point: AKIA short')).toBe('hello world, key point: AKIA short');
  });

  it('uses a custom replacement', () => {
    expect(scrubText('ghp_abc', '***')).toBe('***');
  });
});

describe('capText', () => {
  it('returns short text unchanged', () => {
    expect(capText('abc')).toBe('abc');
  });
  it('caps at max with ellipsis', () => {
    const out = capText('x'.repeat(600));
    expect(out).toHaveLength(500);
    expect(out.endsWith('…')).toBe(true);
  });
  it('honours a custom max', () => {
    expect(capText('abcdefgh', 4)).toBe('abc…');
  });
});
