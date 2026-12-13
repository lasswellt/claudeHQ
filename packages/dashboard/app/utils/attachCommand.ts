import type { MachineRecord, SessionRecord, TmuxTarget } from '@chq/shared/browser';

export type AttachKind = 'tmux' | 'bg';

type AttachSession = Pick<SessionRecord, 'id' | 'machine_id' | 'status' | 'source' | 'kind'> & {
  tmux_target?: TmuxTarget | null;
};

const SSH_HOST_RE = /^[A-Za-z0-9._@-]{1,128}$/;
const MACHINE_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
// Same shape the laptop handler accepts (lowercase UUID).
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PANE_RE = /^%(\d{1,9})$/;
const CHQ_NAME_RE = /^chq-[0-9a-f]{8}(-[0-9a-f]{4})?$/;

export function isValidSshHost(host: string): boolean {
  return SSH_HOST_RE.test(host) && !host.startsWith('-');
}

/** The host to ssh to: the machine's registered ssh_host, else its id (works before the machine record loads). */
export function defaultSshHost(
  machine: Pick<MachineRecord, 'ssh_host'> | null | undefined,
  machineId: string,
): string {
  return machine?.ssh_host ?? machineId;
}

export function attachKind(session: AttachSession): AttachKind | null {
  if (session.status !== 'running') return null;
  if (session.tmux_target) return 'tmux';
  if (session.source === 'agent_view' && session.kind === 'background') return 'bg';
  return null;
}

interface TmuxParts {
  socket: 'chq' | 'default';
  name: string | null;
  paneNum: string | null;
}

function tmuxParts(target: TmuxTarget): TmuxParts | null {
  if (CHQ_NAME_RE.test(target.session))
    return { socket: target.socket, name: target.session, paneNum: null };
  const m = PANE_RE.exec(target.pane);
  return m?.[1] ? { socket: target.socket, name: null, paneNum: m[1] ?? null } : null;
}

export function buildAttachCommand(session: AttachSession, host: string): string | null {
  if (!isValidSshHost(host)) return null;
  const kind = attachKind(session);
  if (kind === 'bg') {
    // `claude attach` matches the 8-character short id and rejects the full UUID.
    return SESSION_ID_RE.test(session.id)
      ? `ssh -t ${host} claude attach ${session.id.slice(0, 8)}`
      : null;
  }
  if (kind === 'tmux' && session.tmux_target) {
    const p = tmuxParts(session.tmux_target);
    if (!p) return null;
    const sock = p.socket === 'chq' ? ' -L chq' : '';
    const target = p.name !== null ? `'=${p.name}'` : `'%${p.paneNum}'`;
    return `ssh -t ${host} tmux${sock} attach -t ${target}`;
  }
  return null;
}

export function buildAttachUrl(session: AttachSession): string | null {
  if (!MACHINE_ID_RE.test(session.machine_id)) return null;
  const kind = attachKind(session);
  const machine = `machine=${session.machine_id}`;
  if (kind === 'bg') {
    return SESSION_ID_RE.test(session.id)
      ? `chq://attach?${machine}&kind=bg&id=${session.id}`
      : null;
  }
  if (kind === 'tmux' && session.tmux_target) {
    const p = tmuxParts(session.tmux_target);
    if (!p) return null;
    const tail = p.name !== null ? `target=${p.name}` : `pane=${p.paneNum}`;
    return `chq://attach?${machine}&kind=tmux&socket=${p.socket}&${tail}`;
  }
  return null;
}
