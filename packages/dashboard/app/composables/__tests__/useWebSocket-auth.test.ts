import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

class FakeSocket {
  static instances: FakeSocket[] = [];
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  readyState = FakeSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {
    FakeSocket.instances.push(this);
  }
  send(): void {}
  close(): void {}
  closeWith(code: number): void {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

async function load(): Promise<typeof import('../useWebSocket')> {
  vi.resetModules();
  return import('../useWebSocket');
}

describe('useWebSocket sign-in revoked (4401)', () => {
  let assign: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    FakeSocket.instances = [];
    const g = globalThis as unknown as Record<string, unknown>;
    delete g.__chq_ws_state;
    delete g.__chq_ws;
    delete g.__chq_ws_init;
    delete g.__chq_ws_attempts;
    delete g.__chq_ws_timer;
    vi.stubGlobal('WebSocket', FakeSocket);
    assign = vi.fn();
    vi.spyOn(window, 'location', 'get').mockReturnValue({
      ...window.location,
      pathname: '/sessions',
      protocol: 'http:',
      host: 'hub.test',
      assign,
    } as unknown as Location);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('hard-navigates to /login, marks unauthorized and does not reconnect', async () => {
    const { useWebSocket } = await load();
    const ws = useWebSocket();
    expect(FakeSocket.instances).toHaveLength(1);

    FakeSocket.instances[0]!.closeWith(4401);
    await vi.advanceTimersByTimeAsync(120_000);

    expect(assign).toHaveBeenCalledExactlyOnceWith('/login');
    expect(ws.state.value).toBe('unauthorized');
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('reconnects with backoff and does not navigate on an ordinary close', async () => {
    const { useWebSocket } = await load();
    const ws = useWebSocket();

    FakeSocket.instances[0]!.closeWith(1006);
    expect(ws.state.value).toBe('disconnected');
    await vi.advanceTimersByTimeAsync(1_500);

    expect(assign).not.toHaveBeenCalled();
    expect(FakeSocket.instances).toHaveLength(2);
  });
});
