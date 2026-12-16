import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { initDatabase } from '../db.js';
import { createAuditLogger } from '../audit-log.js';
import { assertAuthConfig, registerAuth, signSession, verifyToken } from '../auth.js';

const SECRET = 'test-secret';
const TOKEN = 'dash-token';

describe('verifyToken', () => {
  it('accepts equal, rejects different/undefined/empty', () => {
    expect(verifyToken('abc', 'abc')).toBe(true);
    expect(verifyToken('abd', 'abc')).toBe(false);
    expect(verifyToken('abcd', 'abc')).toBe(false);
    expect(verifyToken(undefined, 'abc')).toBe(false);
    expect(verifyToken('', 'abc')).toBe(false);
  });
});

describe('assertAuthConfig', () => {
  const full = { CHQ_DASHBOARD_TOKEN: 'a', CHQ_AGENT_TOKEN: 'b', CHQ_HOOK_TOKEN: 'c' };
  it('passes with all tokens', () => {
    expect(() => assertAuthConfig(full)).not.toThrow();
  });
  it('throws when the dashboard token is missing or empty', () => {
    expect(() => assertAuthConfig({})).toThrow(/CHQ_DASHBOARD_TOKEN/);
    expect(() => assertAuthConfig({ ...full, CHQ_DASHBOARD_TOKEN: '' })).toThrow(/CHQ_DASHBOARD_TOKEN/);
  });
  it('does not require the shared agent/hook tokens (enrolled machines use their own)', () => {
    expect(() => assertAuthConfig({ CHQ_DASHBOARD_TOKEN: 'a' })).not.toThrow();
    expect(() => assertAuthConfig({ ...full, CHQ_HOOK_TOKEN: '', CHQ_AGENT_TOKEN: '' })).not.toThrow();
  });
  it('does not throw with CHQ_INSECURE_DEV=1 and warns', () => {
    const warns: string[] = [];
    expect(() => assertAuthConfig({ CHQ_INSECURE_DEV: '1' }, { warn: (m) => warns.push(m) })).not.toThrow();
    expect(warns).toHaveLength(1);
  });
});

describe('registerAuth', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = Fastify();
    await registerAuth(app, { dashboardToken: TOKEN, sessionSecret: SECRET });
    app.get('/health', async () => ({ status: 'ok' }));
    app.get('/api/ping', async () => ({ pong: true }));
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
  });

  const login = (token: string, headers: Record<string, string> = {}) =>
    app.inject({ method: 'POST', url: '/api/auth/login', payload: { token }, headers });

  const cookieOf = (setCookie: unknown): string => String(setCookie).split(';')[0] ?? '';

  it('401 without cookie', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/ping' });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'Unauthorized' });
  });

  it.each(['/%61pi/ping', '/%61%70%69/ping', '/api/%70ing', '/API/ping', '/api//ping', '/api/ping/', '/api/ping?x=1', '//api/ping'])(
    'never serves a protected route without a cookie via path variant %s',
    async (url) => {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode === 200 && res.body.includes('pong')).toBe(false);
    },
  );

  it('rejects a percent-encoded /api path without a cookie', async () => {
    expect((await app.inject({ method: 'GET', url: '/%61pi/ping' })).statusCode).toBe(401);
  });

  it('rejects wrong token', async () => {
    expect((await login('nope')).statusCode).toBe(401);
  });

  it('sets HttpOnly SameSite=Strict cookie on right token', async () => {
    const res = await login(TOKEN);
    expect(res.statusCode).toBe(200);
    const sc = String(res.headers['set-cookie']);
    expect(sc).toContain('chq_session=');
    expect(sc).toContain('HttpOnly');
    expect(sc).toContain('SameSite=Strict');
    expect(sc).toContain('Max-Age=604800');
    expect(sc).not.toContain('Secure');
  });

  it('adds Secure behind https proxy', async () => {
    const res = await login(TOKEN, { 'x-forwarded-proto': 'https' });
    expect(String(res.headers['set-cookie'])).toContain('Secure');
  });

  it('cookie grants access and /api/auth/me', async () => {
    const cookie = cookieOf((await login(TOKEN)).headers['set-cookie']);
    const ping = await app.inject({ method: 'GET', url: '/api/ping', headers: { cookie } });
    expect(ping.statusCode).toBe(200);
    const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
    expect(me.json()).toEqual({ authenticated: true });
    expect((await app.inject({ method: 'GET', url: '/api/auth/me' })).statusCode).toBe(401);
  });

  it('rejects tampered and expired cookies', async () => {
    const good = cookieOf((await login(TOKEN)).headers['set-cookie']);
    const tampered = `${good.slice(0, -1)}${good.endsWith('0') ? '1' : '0'}`;
    const expired = `chq_session=${signSession(SECRET, Date.now() - 1000)}`;
    const forged = `chq_session=${signSession('other-secret', Date.now() + 100000)}`;
    for (const cookie of [tampered, expired, forged]) {
      const res = await app.inject({ method: 'GET', url: '/api/ping', headers: { cookie } });
      expect(res.statusCode).toBe(401);
    }
  });

  it('/health and login reachable unauthenticated; logout clears cookie', async () => {
    expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
    expect((await login('x')).statusCode).toBe(401);
    const out = await app.inject({ method: 'POST', url: '/api/auth/logout' });
    expect(String(out.headers['set-cookie'])).toContain('Max-Age=0');
  });
});

describe('registerAuth with stored sessions', () => {
  let app: FastifyInstance;
  let db: ReturnType<typeof initDatabase>;
  let audit: ReturnType<typeof createAuditLogger>;

  beforeEach(async () => {
    db = initDatabase(':memory:');
    audit = createAuditLogger(db);
    app = Fastify();
    await registerAuth(app, { dashboardToken: TOKEN, db, audit });
    app.get('/api/ping', async () => ({ pong: true }));
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    db.close();
  });

  const signIn = async (ua = 'agent-a'): Promise<string> => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { token: TOKEN },
      headers: { 'user-agent': ua },
    });
    return String(res.headers['set-cookie']).split(';')[0] ?? '';
  };
  const call = (method: 'GET' | 'POST' | 'DELETE', url: string, cookie: string, payload?: object) =>
    app.inject({ method, url, headers: { cookie }, payload });
  const actions = (): string[] => audit.list().map((r) => r.action);

  it('stores the sign-in hashed and audits login ok and fail', async () => {
    const cookie = await signIn();
    await app.inject({ method: 'POST', url: '/api/auth/login', payload: { token: 'bad' } });
    const value = cookie.split('=')[1] ?? '';
    const row = db.prepare('SELECT token_hash FROM dashboard_sessions').get() as { token_hash: string };
    expect(row.token_hash).not.toBe(value);
    expect(row.token_hash).toHaveLength(64);
    expect((await call('GET', '/api/ping', cookie)).statusCode).toBe(200);
    expect(actions()).toEqual(expect.arrayContaining(['auth.login', 'auth.login_failed']));
  });

  it('lists sign-ins and marks the current one', async () => {
    const a = await signIn('ua-a');
    await signIn('ua-b');
    const res = await call('GET', '/api/auth/sessions', a);
    const { sessions } = res.json() as { sessions: Array<{ userAgent: string; current: boolean }> };
    expect(sessions).toHaveLength(2);
    expect(sessions.filter((s) => s.current).map((s) => s.userAgent)).toEqual(['ua-a']);
  });

  it('revokes one session: its cookie stops working, others keep working', async () => {
    const a = await signIn('ua-a');
    const b = await signIn('ua-b');
    const list = (await call('GET', '/api/auth/sessions', a)).json() as { sessions: Array<{ id: string; userAgent: string }> };
    const bId = list.sessions.find((s) => s.userAgent === 'ua-b')?.id ?? '';
    expect((await call('DELETE', `/api/auth/sessions/${bId}`, a)).statusCode).toBe(200);
    expect((await call('GET', '/api/ping', b)).statusCode).toBe(401);
    expect((await call('GET', '/api/ping', a)).statusCode).toBe(200);
    expect((await call('DELETE', `/api/auth/sessions/${bId}`, a)).statusCode).toBe(404);
    expect(actions()).toContain('auth.session_revoked');
  });

  it('logout revokes the stored session and clears the cookie', async () => {
    const a = await signIn();
    const out = await call('POST', '/api/auth/logout', a);
    expect(String(out.headers['set-cookie'])).toContain('Max-Age=0');
    expect((await call('GET', '/api/ping', a)).statusCode).toBe(401);
    expect(actions()).toContain('auth.logout');
  });

  it('logout-all with keepCurrent keeps only this session', async () => {
    const a = await signIn('ua-a');
    const b = await signIn('ua-b');
    const res = await call('POST', '/api/auth/logout-all', a, { keepCurrent: true });
    expect(res.json()).toEqual({ revoked: 1 });
    expect((await call('GET', '/api/ping', a)).statusCode).toBe(200);
    expect((await call('GET', '/api/ping', b)).statusCode).toBe(401);
    expect(actions()).toContain('auth.logout_all');
  });

  it('logout-all without keepCurrent revokes everything', async () => {
    const a = await signIn('ua-a');
    const b = await signIn('ua-b');
    const res = await call('POST', '/api/auth/logout-all', a, {});
    expect(res.json()).toEqual({ revoked: 2 });
    expect((await call('GET', '/api/ping', a)).statusCode).toBe(401);
    expect((await call('GET', '/api/ping', b)).statusCode).toBe(401);
  });

  it('session management requires a sign-in', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/auth/sessions' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/auth/logout-all' })).statusCode).toBe(401);
  });
});
