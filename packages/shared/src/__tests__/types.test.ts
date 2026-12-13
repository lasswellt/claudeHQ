import { describe, it, expect } from 'vitest';
import { sessionRecordSchema, machineRecordSchema, queueTaskSchema } from '../types.js';

describe('SessionRecord schema', () => {
  it('parses a valid session', () => {
    const result = sessionRecordSchema.parse({
      id: 'sess-001',
      machine_id: 'studio-pc',
      prompt: 'Fix the auth bug',
      cwd: '/home/user/project',
      status: 'running',
      created_at: 1710000000,
    });
    expect(result.id).toBe('sess-001');
    expect(result.status).toBe('running');
  });

  it('rejects invalid status', () => {
    expect(() =>
      sessionRecordSchema.parse({
        id: 'sess-001',
        machine_id: 'studio-pc',
        prompt: 'Fix bug',
        cwd: '/home',
        status: 'invalid-status',
        created_at: 1710000000,
      }),
    ).toThrow();
  });
});

describe('SessionRecord tmux_target', () => {
  const base = { id: 's', machine_id: 'm', prompt: 'p', cwd: '/', status: 'running', created_at: 1 } as const;

  it('keeps tmux_target through parsing', () => {
    const tmux_target = { socket: 'chq', session: 'chq-1', pane: '%3' };
    expect(sessionRecordSchema.parse({ ...base, tmux_target }).tmux_target).toEqual(tmux_target);
  });

  it('accepts null and omitted tmux_target', () => {
    expect(sessionRecordSchema.parse({ ...base, tmux_target: null }).tmux_target).toBeNull();
    expect(sessionRecordSchema.parse(base).tmux_target).toBeUndefined();
  });

  it('rejects a malformed pane', () => {
    expect(() => sessionRecordSchema.parse({ ...base, tmux_target: { socket: 'chq', session: 's', pane: '3' } })).toThrow();
  });
});

describe('MachineRecord ssh_host', () => {
  const base = { id: 'm', last_seen: 1, status: 'online' } as const;

  it('keeps ssh_host, accepts null and omitted', () => {
    expect(machineRecordSchema.parse({ ...base, ssh_host: 'me@box' }).ssh_host).toBe('me@box');
    expect(machineRecordSchema.parse({ ...base, ssh_host: null }).ssh_host).toBeNull();
    expect(machineRecordSchema.parse(base).ssh_host).toBeUndefined();
  });
});

describe('MachineRecord schema', () => {
  it('parses a valid machine', () => {
    const result = machineRecordSchema.parse({
      id: 'studio-pc',
      last_seen: 1710000000,
      status: 'online',
    });
    expect(result.max_sessions).toBe(2); // default
  });
});

describe('QueueTask schema', () => {
  it('parses a valid task with defaults', () => {
    const result = queueTaskSchema.parse({
      id: 'task-001',
      machine_id: 'studio-pc',
      prompt: 'Run tests',
      cwd: '/project',
      position: 0,
      created_at: 1710000000,
    });
    expect(result.priority).toBe(100); // default
  });
});
