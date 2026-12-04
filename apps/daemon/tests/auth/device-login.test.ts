import express from 'express';
import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerAuthRoutes } from '../../src/routes/auth.js';
import { createPendingLoginCache } from '../../src/auth/pending-login.js';
import { nativeHubCapabilities } from '../helpers/native-hub-capabilities.js';

const servers: Server[] = [];
afterEach(async () => { for (const server of servers.splice(0)) await new Promise<void>(resolve => server.close(() => resolve())); });
const control = 'odc_' + 'a'.repeat(40), runtime = 'odr_' + 'b'.repeat(40);
async function fixture() {
  let clock = 1000, outcome = 'pending', native = true, persistenceFails = false;
  const inputs: unknown[] = [];
  const start = vi.fn(async () => ({ status: 200, body: { deviceCode: 'h'.repeat(43), userCode: 'LOOM-1234', verificationUri: 'https://gitlab.example/device', verificationUriComplete: null, interval: 2, expiresIn: 10 } }));
  const poll = vi.fn(async () => outcome === 'complete'
    ? { status: 200, body: { controlKey: control, runtimeKey: runtime, user: { id: 'user-b', email: 'b@example.test' } } }
    : { status: 400, body: { error: outcome === 'pending' ? 'authorization_pending' : outcome === 'slow_down' ? 'slow_down' : 'access_denied' } });
  const revoke = vi.fn(async (_key: string) => ({ status: 200, body: { ok: true } }));
  const app = express(); app.use(express.json());
  const server = createServer(app); servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  registerAuthRoutes(app, {
    multiUser: true, publicOrigin: origin, now: () => clock,
    hub: { capabilities: async () => ({ status: 200, body: native ? nativeHubCapabilities : {} }), deviceStart: start, devicePoll: poll, revoke,
      me: async () => ({ status: 200, body: { user: { id: 'user-b', email: 'b@example.test' } } }) } as never,
    sessions: () => ({ create: (input: unknown) => { inputs.push(input); if (persistenceFails) throw Error('db unavailable'); return { cookieValue: 's'.repeat(43), id: 'session-1' }; } } as never),
    resolver: () => null, isolation: { kind: 'process', sharedProcessAcknowledged: true }, pendingLogins: createPendingLoginCache(),
  });
  const request = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${origin}/api/auth/device${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin, ...headers }, body: JSON.stringify(body) });
  return { request, start, poll, revoke, inputs, origin, setOutcome: (value: string) => { outcome = value; }, advance: (ms: number) => { clock += ms; }, disableNative: () => { native = false; }, failPersistence: () => { persistenceFails = true; } };
}

describe('native device login authority and lifecycle', () => {
  it('bounds pending/slow_down polling, hides Hub authority, creates the existing session and consumes its nonce once', async () => {
    const f = await fixture();
    const beginning = await f.request('', {}); const start = await beginning.json() as { loginId: string; interval: number };
    expect(beginning.headers.get('cache-control')).toBe('no-store'); expect(start.loginId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(JSON.stringify(start)).not.toContain('h'.repeat(43));
    expect((await f.request('/token', { loginId: start.loginId })).status).toBe(202);
    expect(f.poll).toHaveBeenCalledTimes(1);
    expect((await f.request('/token', { loginId: start.loginId })).status).toBe(202); expect(f.poll).toHaveBeenCalledTimes(1);
    f.advance(2000); f.setOutcome('slow_down');
    expect(await (await f.request('/token', { loginId: start.loginId })).json()).toEqual({ status: 'pending', interval: 7 });
    f.advance(6999); expect((await f.request('/token', { loginId: start.loginId })).status).toBe(202); expect(f.poll).toHaveBeenCalledTimes(2);
    f.advance(1); f.setOutcome('complete');
    const completed = await f.request('/token', { loginId: start.loginId }); const body = await completed.text();
    expect(JSON.parse(body)).toEqual({ status: 'complete', session: { schemaVersion: 1, daemonOrigin: f.origin, cookieValue: 's'.repeat(43) } });
    expect(body).not.toContain(control); expect(body).not.toContain(runtime);
    expect(f.inputs).toEqual([{ hubUserId: 'user-b', controlKey: control, runtimeKey: runtime, user: expect.objectContaining({ id: 'user-b' }) }]);
    expect((await f.request('/token', { loginId: start.loginId })).status).toBe(410); expect(f.inputs).toHaveLength(1);
  });

  it('rejects cross-origin, caller-supplied credentials and spoofed keys before Hub authorization', async () => {
    const f = await fixture();
    for (const headers of [{ origin: 'https://attacker.example' }, { authorization: 'Bearer ' + control }]) expect((await f.request('', {}, headers)).status).toBeGreaterThanOrEqual(400);
    expect((await f.request('', { controlKey: control, runtimeKey: runtime })).status).toBe(400);
    expect((await f.request('/token', { loginId: 'x'.repeat(43), runtimeKey: runtime })).status).toBe(400);
    expect(f.start).not.toHaveBeenCalled(); expect(f.poll).not.toHaveBeenCalled(); expect(f.inputs).toEqual([]);
  });

  it('requires native GitLab capability and expires a daemon nonce before polling the Hub', async () => {
    const f = await fixture(); f.disableNative();
    expect((await f.request('', {})).status).toBe(503); expect(f.start).not.toHaveBeenCalled();
    const live = await fixture(); const start = await (await live.request('', {})).json() as { loginId: string };
    live.advance(10_000);
    expect((await live.request('/token', { loginId: start.loginId })).status).toBe(410); expect(live.poll).not.toHaveBeenCalled();
  });

  it('revokes both newly issued Hub keys when session persistence fails, never returning them', async () => {
    const f = await fixture(); f.setOutcome('complete'); f.failPersistence();
    const start = await (await f.request('', {})).json() as { loginId: string };
    const response = await f.request('/token', { loginId: start.loginId }); const body = await response.text();
    expect(response.status).toBe(500); expect(body).not.toContain(control); expect(body).not.toContain(runtime);
    expect(f.revoke.mock.calls.map(call => call[0])).toEqual([control, runtime]);
    expect((await f.request('/token', { loginId: start.loginId })).status).toBe(410);
  });
});
