import { describe, it, expect } from 'vitest';
import { isAgentOutdated, agentVersionLabel } from '../agentVersion';

type Meta = NonNullable<Parameters<typeof isAgentOutdated>[0]>;

function makeMeta(overrides: Partial<Meta> = {}): Meta {
  return { version: '1.0.0', os: 'linux', arch: 'x64', ...overrides };
}

describe('isAgentOutdated', () => {
  it('flags an agent with no protocolVersion as protocol 1', () => {
    expect(isAgentOutdated(makeMeta(), 2)).toBe(true);
  });

  it('flags a lower protocolVersion', () => {
    expect(isAgentOutdated(makeMeta({ protocolVersion: 1 }), 2)).toBe(true);
  });

  it('does not flag a current or newer protocolVersion', () => {
    expect(isAgentOutdated(makeMeta({ protocolVersion: 2 }), 2)).toBe(false);
    expect(isAgentOutdated(makeMeta({ protocolVersion: 3 }), 2)).toBe(false);
  });

  it('honours the hub outdated flag', () => {
    expect(isAgentOutdated(makeMeta({ protocolVersion: 2, outdated: true }), 2)).toBe(true);
  });

  it('does not flag a machine that has no meta', () => {
    expect(isAgentOutdated(undefined, 2)).toBe(false);
  });
});

describe('agentVersionLabel', () => {
  it('joins version and build id', () => {
    expect(agentVersionLabel(makeMeta({ buildId: 'abc1234' }))).toBe('1.0.0 (abc1234)');
  });

  it('shows only the version without a build id', () => {
    expect(agentVersionLabel(makeMeta())).toBe('1.0.0');
  });

  it('says unknown without meta', () => {
    expect(agentVersionLabel(undefined)).toBe('unknown');
  });
});
