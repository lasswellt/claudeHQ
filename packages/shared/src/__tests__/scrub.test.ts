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

describe('scrubText v2', () => {
  const R = '[REDACTED]';
  const vectors: Array<[string, string, string]> = [
    ['aws secret env', 'AWS_SECRET_ACCESS_KEY=abcd1234abcd1234abcd1234abcd1234abcd1234', `AWS_SECRET_ACCESS_KEY=${R}`],
    ['json apiKey', '"apiKey": "zzzzzzzzzzzzzzzz"', `"apiKey": "${R}"`],
    ['yaml password', 'db_password: hunter2hunter2', `db_password: ${R}`],
    ['url credentials', 'postgres://app:s3cretpw@db:5432/x', `postgres://app:${R}@db:5432/x`],
    ['jwt', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.c2lnbmF0dXJlLXRlc3Q', R],
    ['github ghp', 'ghp_' + 'a'.repeat(36), R],
    ['github gho', 'gho_' + 'b'.repeat(36), R],
    ['sk-proj', 'sk-proj-' + 'x'.repeat(24), R],
    ['google', 'AIza' + 'c'.repeat(35), R],
    ['slack', 'xoxb-1111111111-abcdef', R],
    ['stripe', 'sk_live_' + 'd'.repeat(24), R],
    ['npm', 'npm_' + 'e'.repeat(36), R],
    ['bearer header', 'Authorization: Bearer abcdefghijklmnop1234', `Authorization: Bearer ${R}`],
    ['openssh key', '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----', R],
    ['unterminated pem', 'x\n-----BEGIN RSA PRIVATE KEY-----\nAAAA\nBBBB', `x\n${R}`],
    ['azure conn', 'AccountKey=abc123==;Other=1', `AccountKey=${R};Other=1`],
  ];
  for (const [name, input, expected] of vectors) {
    it(`redacts ${name}`, () => {
      expect(scrubText(input)).toBe(expected);
    });
  }

  const unchanged = [
    'const token = getToken()',
    'Bearer token auth is used',
    'a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0',
    '123e4567-e89b-12d3-a456-426614174000',
    'PRIMARY_KEY_COLUMN is set',
    'use sk-learn here',
    'password: ',
    'https://example.com/a@b',
  ];
  for (const input of unchanged) {
    it(`leaves "${input}" alone`, () => {
      expect(scrubText(input)).toBe(input);
    });
  }

  it('runs in linear time on hostile input', () => {
    for (const unit of ['a=', 'eyJ', 'a.', 'http://a:', 'token=']) {
      const input = unit.repeat(Math.ceil(102400 / unit.length));
      const start = performance.now();
      scrubText(input);
      expect(performance.now() - start).toBeLessThan(200);
    }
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
