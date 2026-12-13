import { describe, it, expect } from 'vitest';
import { agentRegisterSchema } from '@chq/shared';
import { buildRegisterMessage } from '../ws-client.js';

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
