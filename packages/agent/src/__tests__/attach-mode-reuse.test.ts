import { describe, expect, it } from 'vitest';
import { agentBgAttachedSchema } from '@chq/shared';
import { resolveAttachState, applyFitState, applyReconcileResult, type TmuxAttachState } from '../daemon.js';

const ID = 'babd7721-4829-4908-a473-477d40bfd81f';
const control: TmuxAttachState = { readonly: false, socket: 's', paneId: '%1', sharedSize: false };
const readonlyState: TmuxAttachState = { readonly: true, socket: 's', paneId: '%1', sharedSize: true };

describe('second attach keeps the live attach mode', () => {
  it('control then readonly: stays control, reply mode control with existing sharedSize', () => {
    const r = resolveAttachState(true, control, readonlyState);
    expect(r.state).toBe(control);
    expect(r.state?.readonly).toBe(false);
    expect(r.mode).toBe('control');
    expect(r.sharedSize).toBe(false);
  });

  it('readonly then control: stays readonly, reply mode readonly with existing sharedSize', () => {
    const r = resolveAttachState(true, readonlyState, control);
    expect(r.state).toBe(readonlyState);
    expect(r.mode).toBe('readonly');
    expect(r.sharedSize).toBe(true);
  });

  it('first attach uses the planned state', () => {
    const r = resolveAttachState(false, undefined, readonlyState);
    expect(r.state).toBe(readonlyState);
    expect(r.mode).toBe('readonly');
  });

  it('non-tmux attach reports control and no sharedSize', () => {
    const r = resolveAttachState(true, undefined, undefined);
    expect(r.state).toBeUndefined();
    expect(r.mode).toBe('control');
    expect(r.sharedSize).toBeUndefined();
  });

  it('agent:bg:attached accepts mode and stays back-compat without it', () => {
    expect(agentBgAttachedSchema.parse({ type: 'agent:bg:attached', sessionId: ID, mode: 'readonly' }).mode).toBe('readonly');
    expect(agentBgAttachedSchema.safeParse({ type: 'agent:bg:attached', sessionId: ID }).success).toBe(true);
    expect(agentBgAttachedSchema.safeParse({ type: 'agent:bg:attached', sessionId: ID, mode: 'x' }).success).toBe(false);
  });
});

describe('size ownership state', () => {
  const base: TmuxAttachState = { readonly: false, socket: 'chq', paneId: '%1', sharedSize: true, autoShared: true };

  it('Fit sets fitRequested and clears sharedSize and autoShared', () => {
    const r = applyFitState(base);
    expect(r).toMatchObject({ fitRequested: true, sharedSize: false, autoShared: false });
  });

  it('applies a reconcile result', () => {
    const r = applyReconcileResult(
      { ...base, sharedSize: false, autoShared: false },
      { sharedSize: true, autoShared: true, foreignClients: 1 },
    );
    expect(r).toMatchObject({ sharedSize: true, autoShared: true });
  });

  it('leaves state unchanged on a null result', () => {
    expect(applyReconcileResult(base, null)).toBe(base);
  });

  it('keeps fitRequested while a real terminal is attached', () => {
    const r = applyReconcileResult({ ...base, fitRequested: true }, { sharedSize: false, autoShared: false, foreignClients: 2 });
    expect(r.fitRequested).toBe(true);
  });

  it('clears fitRequested when no real terminal is left', () => {
    const r = applyReconcileResult({ ...base, fitRequested: true }, { sharedSize: false, autoShared: false, foreignClients: 0 });
    expect(r.fitRequested).toBe(false);
  });
});
