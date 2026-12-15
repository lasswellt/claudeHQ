import { describe, it, expect } from 'vitest';
import { matchesScope, parseScope } from '../projectScope';

const ID = '0b9f3c1e-7a52-4c1d-9e0b-3f2a6d8c4b10';

describe('matchesScope', () => {
  it('matches everything for the empty scope', () => {
    expect(matchesScope(ID, '')).toBe(true);
    expect(matchesScope(undefined, '')).toBe(true);
  });

  it('none matches only items without a project', () => {
    expect(matchesScope(undefined, 'none')).toBe(true);
    expect(matchesScope(null, 'none')).toBe(true);
    expect(matchesScope(ID, 'none')).toBe(false);
  });

  it('a project id matches only that project', () => {
    expect(matchesScope(ID, ID)).toBe(true);
    expect(matchesScope('other', ID)).toBe(false);
    expect(matchesScope(undefined, ID)).toBe(false);
  });
});

describe('parseScope', () => {
  it('accepts none and a uuid', () => {
    expect(parseScope('none')).toBe('none');
    expect(parseScope(ID)).toBe(ID);
    expect(parseScope(ID.toUpperCase())).toBe(ID);
  });

  it('takes the first of a repeated query value', () => {
    expect(parseScope([ID, 'none'])).toBe(ID);
  });

  it('falls back to all for missing or malformed values', () => {
    expect(parseScope(undefined)).toBe('');
    expect(parseScope(null)).toBe('');
    expect(parseScope('')).toBe('');
    expect(parseScope('not-a-uuid')).toBe('');
    expect(parseScope(42)).toBe('');
    expect(parseScope([])).toBe('');
  });
});
