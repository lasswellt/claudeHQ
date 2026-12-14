import { describe, it, expect } from 'vitest';
import { requiredFeatureFor } from '../features';

describe('requiredFeatureFor', () => {
  it('gates /costs on the costs feature', () => {
    expect(requiredFeatureFor('/costs')).toBe('costs');
  });

  it('gates /queues and its children on the queue feature', () => {
    expect(requiredFeatureFor('/queues')).toBe('queue');
    expect(requiredFeatureFor('/queues/m1')).toBe('queue');
  });

  it('leaves ungated routes alone', () => {
    expect(requiredFeatureFor('/sessions')).toBeNull();
  });
});
