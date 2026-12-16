import { describe, it, expect } from 'vitest';
import { agentRegisterSchema, PROTOCOL_VERSION } from '@chq/shared';
import { buildRegisterMessage, readBuildId, readPackageVersion } from '../ws-client.js';

const base = { machineId: 'm1', version: '0.1.0', maxSessions: 3, os: 'linux-x64' };

describe('buildRegisterMessage', () => {
  it('includes sshHost when given and parses with agentRegisterSchema', () => {
    const msg = buildRegisterMessage({ ...base, sshHost: 'me@box.local' });
    expect(agentRegisterSchema.parse(msg).sshHost).toBe('me@box.local');
  });

  it('omits sshHost when not given', () => {
    const msg = buildRegisterMessage(base);
    expect('sshHost' in msg).toBe(false);
    expect(agentRegisterSchema.safeParse(msg).success).toBe(true);
  });

  it('omits an sshHost the hub would reject, so registration still parses', () => {
    for (const bad of ['my host', 'box;rm', 'a'.repeat(129)]) {
      const msg = buildRegisterMessage({ ...base, sshHost: bad });
      expect('sshHost' in msg).toBe(false);
      expect(agentRegisterSchema.safeParse(msg).success).toBe(true);
    }
  });
});

describe('buildRegisterMessage identity fields', () => {
  it('sends protocolVersion, buildId and arch and they parse', () => {
    const msg = buildRegisterMessage({ ...base, buildId: 'abc1234', arch: 'arm64' });
    const parsed = agentRegisterSchema.parse(msg);
    expect(parsed.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(parsed.buildId).toBe('abc1234');
    expect(parsed.arch).toBe('arm64');
  });

  it('omits buildId and arch when not given but still sends protocolVersion', () => {
    const msg = buildRegisterMessage(base);
    expect('buildId' in msg).toBe(false);
    expect('arch' in msg).toBe(false);
    expect(msg.protocolVersion).toBe(PROTOCOL_VERSION);
  });
});

describe('readPackageVersion', () => {
  it('reads the version from package.json', () => {
    expect(readPackageVersion(() => '{"version":"2.3.4"}')).toBe('2.3.4');
  });

  it('falls back to unknown when unreadable or malformed', () => {
    expect(readPackageVersion(() => { throw new Error('ENOENT'); })).toBe('unknown');
    expect(readPackageVersion(() => 'not json')).toBe('unknown');
  });
});

describe('readBuildId', () => {
  const missing = (): string => { throw new Error('ENOENT'); };

  it('prefers CHQ_BUILD_ID', () => {
    expect(readBuildId({ CHQ_BUILD_ID: ' deadbeef ' }, () => '{"buildId":"file"}')).toBe('deadbeef');
  });

  it('reads build-info.json when env is unset', () => {
    expect(readBuildId({}, () => '{"buildId":"fromfile"}')).toBe('fromfile');
  });

  it('is unknown when neither exists', () => {
    expect(readBuildId({}, missing)).toBe('unknown');
  });
});
