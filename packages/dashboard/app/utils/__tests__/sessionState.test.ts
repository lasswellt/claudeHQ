import { describe, expect, it } from 'vitest';
import { displayState, isDormant } from '../sessionState';

describe('displayState', () => {
  it('ignores ended attention while running and uses agent_status', () => {
    expect(displayState({ status: 'running', attention_state: 'ended', agent_status: 'idle' })).toBe('idle');
  });

  it('falls back to status when running with no agent_status', () => {
    expect(displayState({ status: 'running', attention_state: 'ended', agent_status: undefined })).toBe('running');
  });

  it('keeps ended when the session completed', () => {
    expect(displayState({ status: 'completed', attention_state: 'ended', agent_status: undefined })).toBe('ended');
  });

  it('keeps a waiting attention state', () => {
    expect(displayState({ status: 'running', attention_state: 'waiting', agent_status: 'idle' })).toBe('waiting');
  });
});

describe('isDormant', () => {
  it('is true only for a dormant agent_status', () => {
    expect(isDormant({ agent_status: 'dormant' })).toBe(true);
    expect(isDormant({ agent_status: 'idle' })).toBe(false);
    expect(isDormant({ agent_status: undefined })).toBe(false);
  });

  it('reads Dormant as the state for a dormant session', () => {
    expect(displayState({ status: 'running', attention_state: undefined, agent_status: 'dormant' })).toBe('dormant');
  });
});
