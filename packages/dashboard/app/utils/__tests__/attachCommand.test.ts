import { describe, it, expect } from 'vitest';
import {
  attachKind,
  buildAttachCommand,
  buildAttachUrl,
  defaultSshHost,
  isValidSshHost,
} from '../attachCommand';

const UUID = '3f2b8c1e-aaaa-4bbb-8ccc-123456789abc';

function make(over: Record<string, unknown> = {}) {
  return {
    id: UUID,
    machine_id: 'devbox',
    status: 'running' as const,
    source: 'hub' as const,
    kind: 'interactive',
    tmux_target: { socket: 'chq' as const, session: 'chq-0a1b2c3d', pane: '%4' },
    ...over,
  };
}
const bg = (over: Record<string, unknown> = {}) =>
  make({ source: 'agent_view', kind: 'background', tmux_target: null, ...over });

describe('attachKind', () => {
  it('tmux when target set', () => expect(attachKind(make())).toBe('tmux'));
  it('tmux wins over background', () =>
    expect(attachKind(bg({ tmux_target: make().tmux_target }))).toBe('tmux'));
  it('bg for agent_view background without target', () => expect(attachKind(bg())).toBe('bg'));
  it('null for agent_view interactive/terminal without target', () => {
    expect(attachKind(bg({ kind: 'interactive' }))).toBeNull();
    expect(attachKind(bg({ kind: 'terminal' }))).toBeNull();
  });
  it('null for bg-looking kind value', () => expect(attachKind(bg({ kind: 'bg' }))).toBeNull());
  it('null for legacy hub session', () =>
    expect(attachKind(make({ tmux_target: null }))).toBeNull());
  it('null when not running', () => {
    expect(attachKind(make({ status: 'completed' }))).toBeNull();
    expect(attachKind(bg({ status: 'failed' }))).toBeNull();
  });
});

describe('isValidSshHost / defaultSshHost', () => {
  it('accepts normal hosts', () => {
    for (const h of ['devbox', 'me@dev.box', 'a_b'.replace('_', '-'), '10.0.0.1'])
      expect(isValidSshHost(h)).toBe(true);
  });
  it('rejects hostile hosts', () => {
    for (const h of ['', '-oProxy', 'a b', "a'b", 'a$(id)', 'a;b', 'a`b`', 'x'.repeat(129)])
      expect(isValidSshHost(h)).toBe(false);
  });
  it('defaultSshHost prefers ssh_host, falls back to id', () => {
    expect(defaultSshHost({ ssh_host: 'h.example' }, 'devbox')).toBe('h.example');
    expect(defaultSshHost({ ssh_host: null }, 'devbox')).toBe('devbox');
    expect(defaultSshHost(undefined, 'devbox')).toBe('devbox');
    expect(defaultSshHost(null, 'devbox')).toBe('devbox');
  });
});

describe('buildAttachCommand', () => {
  it('chq-named session on chq socket', () => {
    expect(buildAttachCommand(make(), 'devbox')).toBe(
      "ssh -t devbox tmux -L chq attach -t '=chq-0a1b2c3d'",
    );
  });
  it('chq name with 4-hex suffix', () => {
    const s = make({ tmux_target: { socket: 'chq', session: 'chq-0a1b2c3d-00ff', pane: '%1' } });
    expect(buildAttachCommand(s, 'h')).toBe("ssh -t h tmux -L chq attach -t '=chq-0a1b2c3d-00ff'");
  });
  it('other name uses pane id; default socket omits -L', () => {
    const s = make({ tmux_target: { socket: 'default', session: 'work', pane: '%12' } });
    expect(buildAttachCommand(s, 'h')).toBe("ssh -t h tmux attach -t '%12'");
  });
  it('other name on chq socket keeps -L chq', () => {
    const s = make({ tmux_target: { socket: 'chq', session: 'work', pane: '%3' } });
    expect(buildAttachCommand(s, 'h')).toBe("ssh -t h tmux -L chq attach -t '%3'");
  });
  it('near-miss chq names fall to pane', () => {
    const s = make({ tmux_target: { socket: 'chq', session: 'chq-0A1B2C3D', pane: '%2' } });
    expect(buildAttachCommand(s, 'h')).toBe("ssh -t h tmux -L chq attach -t '%2'");
  });
  it('bg', () =>
    expect(buildAttachCommand(bg(), 'devbox')).toBe(
      `ssh -t devbox claude attach ${UUID.slice(0, 8)}`,
    ));
  it('null for non-attachable', () => {
    expect(buildAttachCommand(make({ tmux_target: null }), 'h')).toBeNull();
    expect(buildAttachCommand(make({ status: 'completed' }), 'h')).toBeNull();
  });
  it('null for hostile host', () => {
    for (const h of ['-oProxyCommand=x', 'a b', "a'b", '$(id)', ''])
      expect(buildAttachCommand(make(), h)).toBeNull();
  });
  it('null for hostile pane', () => {
    for (const pane of ["%1'; id", '%', '%a', '1', '%1 2', '%$(id)']) {
      const s = make({ tmux_target: { socket: 'chq', session: 'work', pane } });
      expect(buildAttachCommand(s, 'h')).toBeNull();
    }
  });
  it('hostile tmux session name never reaches output', () => {
    const s = make({ tmux_target: { socket: 'chq', session: "x';$(id) ", pane: '%5' } });
    const out = buildAttachCommand(s, 'h');
    expect(out).toBe("ssh -t h tmux -L chq attach -t '%5'");
    expect(out).not.toContain('$(');
  });
  it('null for hostile bg session id', () => {
    for (const id of [
      'a b',
      "a'b",
      '$(id)',
      '-x;y',
      '',
      '--dangerously-skip-permissions',
      '3F2B8C1E-AAAA-4BBB-8CCC-123456789ABC',
      'abc12345',
    ])
      expect(buildAttachCommand(bg({ id }), 'h')).toBeNull();
  });
});

describe('buildAttachUrl', () => {
  it('chq-named', () => {
    expect(buildAttachUrl(make())).toBe(
      'chq://attach?machine=devbox&kind=tmux&socket=chq&target=chq-0a1b2c3d',
    );
  });
  it('other name uses pane digits, default socket', () => {
    const s = make({ tmux_target: { socket: 'default', session: 'work', pane: '%12' } });
    expect(buildAttachUrl(s)).toBe('chq://attach?machine=devbox&kind=tmux&socket=default&pane=12');
  });
  it('bg', () => {
    expect(buildAttachUrl(bg())).toBe(`chq://attach?machine=devbox&kind=bg&id=${UUID}`);
  });
  it('never contains a host', () => {
    const s = make();
    expect(buildAttachUrl(s)).not.toMatch(/host|ssh|@/);
  });
  it('null for non-attachable', () => {
    expect(buildAttachUrl(make({ tmux_target: null }))).toBeNull();
    expect(buildAttachUrl(make({ status: 'failed' }))).toBeNull();
  });
  it('null for hostile machine id', () => {
    for (const machine_id of ['a b', "a'b", '$(id)', 'a&b=c', '', 'x'.repeat(65)]) {
      expect(buildAttachUrl(make({ machine_id }))).toBeNull();
      expect(buildAttachUrl(bg({ machine_id }))).toBeNull();
    }
  });
  it('null for hostile pane and bg id', () => {
    const s = make({ tmux_target: { socket: 'chq', session: 'work', pane: '%1&x=2' } });
    expect(buildAttachUrl(s)).toBeNull();
    expect(buildAttachUrl(bg({ id: 'a&b' }))).toBeNull();
  });
});
