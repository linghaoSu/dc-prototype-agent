import { createHash } from 'node:crypto';
import type { Request } from 'express';
import { describe, expect, it } from 'vitest';

import type { HubClient, HubHttpResult } from '../../src/auth/hub-client.js';
import { createSessionCipher } from '../../src/auth/session-cipher.js';
import type { SessionRow, SessionStore } from '../../src/auth/session-store.js';
import { createPrincipalResolver, hubUserFromMeBody, shouldClearSessionCookie } from '../../src/auth/resolve-principal.js';
import { sessionIdForCookie } from '../../src/auth/session-store.js';

const HUB = 'https://hub.example.test';
const PUBLIC = 'https://od.example.test';
const KEY_A = 'odc_' + 'a'.repeat(40);
const KEY_B = 'odc_' + 'b'.repeat(40);

function fakeReq(headers: Record<string, string>): Request {
  const lower: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v;
  return {
    headers: lower,
    method: 'GET',
    get: (name: string) => lower[name.toLowerCase()],
  } as unknown as Request;
}

type MeHandler = (key: string) => HubHttpResult;

function fakeHub(me: MeHandler): HubClient & { calls: string[] } {
  const calls: string[] = [];
  return {
    hubUrl: HUB,
    calls,
    async me(key) {
      calls.push(key);
      return me(key);
    },
    async exchange() {
      return { status: 500, body: null };
    },
    async revoke() {
      return { status: 200, body: { ok: true } };
    },
    async healthz() {
      return { status: 200, body: { ok: true } };
    },
    async settings() {
      return { status: 500, body: null };
    },
    async reveal() {
      return { status: 500, body: null };
    },
    async settingsPut() {
      return { status: 500, body: null };
    },
    async secretPut() {
      return { status: 500, body: null };
    },
    async credentialFilePut() {
      return { status: 200, body: {} };
    },
    async credentialFileDelete() {
      return { status: 204, body: null };
    },
    async credentialFilesReveal() {
      return { status: 200, body: { files: {}, unavailable: [] } };
    },
    async credentialFileWriteBack() {
      return { status: 200, body: {} };
    },
    async secretDelete() {
      return { status: 500, body: null };
    },
    async reconsent() {
      return { status: 500, body: null };
    },
    async keys() {
      return { status: 500, body: null };
    },
    async keyDelete() {
      return { status: 500, body: null };
    },
    async workspaceSettings() {
      return { status: 500, body: null };
    },
    async workspaceSettingsPut() {
      return { status: 500, body: null };
    },
    async gitlabGroups() {
      return { status: 500, body: null };
    },
    async workspaceMemberGrant() {
      return { status: 500, body: null };
    },
    async workspaceMembers() {
      return { status: 500, body: null };
    },
    async postReviewEvent() {
      return { status: 500, body: null };
    },
  };
}

const okUser = (id: string): HubHttpResult => ({ status: 200, body: { user: { id, email: `${id}@example.test`, plan: 'team' } } });

/** Minimal in-memory SessionStore mirroring the SQLite semantics the resolver relies on. */
function memoryStore(now: () => number) {
  const cipher = createSessionCipher(Buffer.alloc(32, 9));
  const rows = new Map<string, SessionRow>();
  const revokeAllCalls: Array<{ hubUserId: string; reason: string }> = [];
  const revokeCalls: Array<{ id: string; reason: string }> = [];
  const touchCalls: Array<{ id: string; force: boolean }> = [];
  const ttl = 30 * 86_400_000;
  const store: SessionStore = {
    create(input) {
      const cookieValue = `cookie-${rows.size + 1}`;
      const id = sessionIdForCookie(cookieValue);
      const at = now();
      rows.set(id, {
        id,
        hub_user_id: input.hubUserId,
        control_key_enc: cipher.encrypt(input.controlKey, id),
        runtime_key_enc: cipher.encrypt(input.runtimeKey, id),
        key_id: cipher.keyId,
        user_json: JSON.stringify(input.user),
        created_at: at,
        last_seen_at: at,
        expires_at: at + ttl,
        revoked_at: null,
        revoke_reason: null,
      });
      return { cookieValue, id, expiresAt: at + ttl };
    },
    lookup(id, nowMs) {
      const row = rows.get(id);
      if (!row) return null;
      if (row.revoked_at === null && row.expires_at <= nowMs) row.revoke_reason = 'expired';
      return { ...row };
    },
    decryptKeys(row) {
      return {
        controlKey: cipher.decrypt(row.control_key_enc, row.key_id, row.id),
        runtimeKey: cipher.decrypt(row.runtime_key_enc, row.key_id, row.id),
      };
    },
    touch(id, nowMs, options = {}) {
      const row = rows.get(id);
      if (!row) return false;
      touchCalls.push({ id, force: options.force === true });
      if (!options.force && nowMs - row.last_seen_at < 5 * 60_000) return false;
      row.last_seen_at = nowMs;
      return true;
    },
    revoke(id, reason, nowMs = now()) {
      revokeCalls.push({ id, reason });
      const row = rows.get(id);
      if (row && row.revoked_at === null) {
        row.revoked_at = nowMs;
        row.revoke_reason = reason;
      }
    },
    revokeAllForUser(hubUserId, reason, nowMs = now()) {
      revokeAllCalls.push({ hubUserId, reason });
      let n = 0;
      for (const row of rows.values()) {
        if (row.hub_user_id === hubUserId && row.revoked_at === null) {
          row.revoked_at = nowMs;
          row.revoke_reason = reason;
          n += 1;
        }
      }
      return n;
    },
    liveSessionsForUser() {
      return [];
    },
    liveUserIds() { return []; },
    hasLiveSessionForUser() {
      return false;
    },
    purgeExpired() {
      return 0;
    },
  };
  return { store, rows, revokeAllCalls, revokeCalls, touchCalls };
}

function setup(me: MeHandler, opts: { apiToken?: string | null; cacheMax?: number } = {}) {
  let t = 1_000_000;
  const now = () => t;
  const advance = (ms: number) => {
    t += ms;
  };
  const hub = fakeHub(me);
  const mem = memoryStore(now);
  const warnings: string[] = [];
  const resolver = createPrincipalResolver({
    hub,
    sessions: () => mem.store,
    apiToken: opts.apiToken ?? null,
    publicOrigin: PUBLIC,
    now,
    ...(opts.cacheMax === undefined ? {} : { cacheMax: opts.cacheMax }),
    warn: (m) => {
      warnings.push(m);
    },
  });
  return { resolver, hub, mem, advance, warnings };
}

describe('resolve-principal: bearer', () => {
  it('resolves odc_ to a bearer user with identityKey = sha256(key) and caches for 60 s', async () => {
    const { resolver, hub, advance } = setup(() => okUser('u_a'));
    const req = fakeReq({ authorization: `Bearer ${KEY_A}` });
    for (let i = 0; i < 5; i += 1) {
      const out = await resolver.resolve(req);
      expect(out.ok).toBe(true);
      if (out.ok && out.principal.kind === 'user') {
        expect(out.principal.source).toEqual({ via: 'bearer' });
        expect(out.principal.identityKey).toBe(createHash('sha256').update(KEY_A).digest('hex'));
        expect(out.principal.controlKey).toBe(KEY_A);
        expect(out.principal.runtimeKey).toBeNull();
        expect(out.principal.hubUrl).toBe(HUB);
      }
      advance(10_000);
    }
    expect(hub.calls).toHaveLength(1);
    advance(11_000); // now 61 s past first
    await resolver.resolve(req);
    expect(hub.calls).toHaveLength(2);
  });

  it('negative-caches a hub 401 for 5 s then refetches', async () => {
    const { resolver, hub, advance } = setup(() => ({ status: 401, body: { error: 'invalid_api_key' } }));
    const req = fakeReq({ authorization: `Bearer ${KEY_A}` });
    expect(await resolver.resolve(req)).toEqual({ ok: false, reason: 'invalid', hadCookie: false, failedCredential: 'bearer' });
    advance(1_000);
    expect(await resolver.resolve(req)).toEqual({ ok: false, reason: 'invalid', hadCookie: false, failedCredential: 'bearer' });
    expect(hub.calls).toHaveLength(1);
    advance(4_500);
    await resolver.resolve(req);
    expect(hub.calls).toHaveLength(2);
  });

  it('maps hub 5xx / network / timeout to hub_unavailable and never caches it', async () => {
    let mode: HubHttpResult = { status: 503, body: null };
    const { resolver, hub } = setup(() => mode);
    const req = fakeReq({ authorization: `Bearer ${KEY_A}` });
    expect(await resolver.resolve(req)).toEqual({ ok: false, reason: 'hub_unavailable', hadCookie: false, failedCredential: 'bearer' });
    mode = { status: 0, error: 'network' };
    expect(await resolver.resolve(req)).toEqual({ ok: false, reason: 'hub_unavailable', hadCookie: false, failedCredential: 'bearer' });
    mode = { status: 0, error: 'timeout' };
    expect(await resolver.resolve(req)).toEqual({ ok: false, reason: 'hub_unavailable', hadCookie: false, failedCredential: 'bearer' });
    expect(hub.calls).toHaveLength(3);
    // A healthy hub clears the outage immediately (no negative entry).
    mode = okUser('u_a');
    expect((await resolver.resolve(req)).ok).toBe(true);
    expect(hub.calls).toHaveLength(4);
  });

  it('treats a 200 without user.id as unavailable, not as a user', async () => {
    const { resolver } = setup(() => ({ status: 200, body: { user: {} } }));
    expect(await resolver.resolve(fakeReq({ authorization: `Bearer ${KEY_A}` }))).toEqual({
      ok: false, reason: 'hub_unavailable', hadCookie: false, failedCredential: 'bearer',
    });
    expect(hubUserFromMeBody({ user: { id: '' } })).toBeNull();
    expect(hubUserFromMeBody({ user: { id: 'x', email: 1 } })).toEqual({ id: 'x', email: '' });
  });

  it('two bearers never share a cache entry', async () => {
    const { resolver, hub } = setup((key) => okUser(key === KEY_A ? 'u_a' : 'u_b'));
    const a = await resolver.resolve(fakeReq({ authorization: `Bearer ${KEY_A}` }));
    const b = await resolver.resolve(fakeReq({ authorization: `Bearer ${KEY_B}` }));
    expect(a.ok && a.principal.kind === 'user' && a.principal.hubUserId).toBe('u_a');
    expect(b.ok && b.principal.kind === 'user' && b.principal.hubUserId).toBe('u_b');
    expect(b.ok && b.principal.kind === 'user' && b.principal.controlKey).toBe(KEY_B);
    expect(hub.calls).toEqual([KEY_A, KEY_B]);
  });

  it('evicts the least-recently used entry at cacheMax', async () => {
    const { resolver, hub } = setup((key) => okUser(key), { cacheMax: 2 });
    const keys = ['odc_' + 'x'.repeat(40), 'odc_' + 'y'.repeat(40), 'odc_' + 'z'.repeat(40)];
    await resolver.resolve(fakeReq({ authorization: `Bearer ${keys[0]}` }));
    await resolver.resolve(fakeReq({ authorization: `Bearer ${keys[1]}` }));
    await resolver.resolve(fakeReq({ authorization: `Bearer ${keys[0]}` })); // hit → refreshed
    await resolver.resolve(fakeReq({ authorization: `Bearer ${keys[2]}` })); // evicts keys[1]
    expect(hub.calls).toHaveLength(3);
    await resolver.resolve(fakeReq({ authorization: `Bearer ${keys[0]}` }));
    expect(hub.calls).toHaveLength(3);
    await resolver.resolve(fakeReq({ authorization: `Bearer ${keys[1]}` }));
    expect(hub.calls).toHaveLength(4);
  });

  it('returns invalid for odr_ and malformed bearers without calling the hub', async () => {
    const { resolver, hub } = setup(() => okUser('u_a'));
    for (const bearer of ['odr_' + 'a'.repeat(40), 'odc_short', 'garbage', 'odc_' + '!'.repeat(40), 'odc_' + 'a'.repeat(200)]) {
      expect(await resolver.resolve(fakeReq({ authorization: `Bearer ${bearer}` }))).toEqual({
        ok: false, reason: 'invalid', hadCookie: false, failedCredential: 'bearer',
      });
    }
    expect(hub.calls).toHaveLength(0);
  });

  it('accepts OD_API_TOKEN as Bearer only (Basic is refused, no cookie fall-through)', async () => {
    const token = 't'.repeat(40);
    const { resolver, mem } = setup(() => okUser('u_a'), { apiToken: token });
    const { cookieValue } = mem.store.create({ hubUserId: 'u_c', controlKey: KEY_A, runtimeKey: 'odr_x', user: { id: 'u_c', email: 'c@x' } });
    const asBearer = await resolver.resolve(fakeReq({ authorization: `Bearer ${token}` }));
    expect(asBearer).toEqual({ ok: true, principal: { kind: 'service', via: 'api-token' } });
    const basic = Buffer.from(`open-design:${token}`).toString('base64');
    expect(await resolver.resolve(fakeReq({ authorization: `Basic ${basic}`, cookie: `od_session=${cookieValue}` }))).toEqual({
      ok: false, reason: 'invalid', hadCookie: true, failedCredential: 'bearer',
    });
  });

  it('I5: invalid bearer + valid cookie → invalid (first credential wins)', async () => {
    const { resolver, mem, hub } = setup(() => ({ status: 401, body: null }));
    const { cookieValue } = mem.store.create({ hubUserId: 'u_c', controlKey: KEY_A, runtimeKey: 'odr_x', user: { id: 'u_c', email: 'c@x' } });
    const out = await resolver.resolve(fakeReq({ authorization: `Bearer ${KEY_B}`, cookie: `od_session=${cookieValue}` }));
    expect(out).toEqual({ ok: false, reason: 'invalid', hadCookie: true, failedCredential: 'bearer' });
    expect(hub.calls).toEqual([KEY_B]);
    // odr_ bearer alongside a valid cookie: also no fall-through.
    expect(await resolver.resolve(fakeReq({ authorization: 'Bearer odr_abc', cookie: `od_session=${cookieValue}` }))).toEqual({
      ok: false, reason: 'invalid', hadCookie: true, failedCredential: 'bearer',
    });
  });

  it('names the failing credential so a bad bearer never clears a still-valid cookie', async () => {
    const { resolver, mem } = setup(() => ({ status: 401, body: null }));
    const { cookieValue } = mem.store.create({ hubUserId: 'u_c', controlKey: KEY_A, runtimeKey: 'odr_x', user: { id: 'u_c', email: 'c@x' } });
    const badBearerGoodCookie = await resolver.resolve(fakeReq({ authorization: `Bearer ${KEY_B}`, cookie: `od_session=${cookieValue}` }));
    expect(badBearerGoodCookie).toMatchObject({ ok: false, hadCookie: true, failedCredential: 'bearer' });
    expect(shouldClearSessionCookie(badBearerGoodCookie)).toBe(false);
    // Non-Bearer Authorization alongside a cookie: the Authorization header failed, not the cookie.
    const basic = await resolver.resolve(fakeReq({ authorization: 'Basic abc', cookie: `od_session=${cookieValue}` }));
    expect(basic).toMatchObject({ ok: false, reason: 'invalid', hadCookie: true, failedCredential: 'bearer' });
    expect(shouldClearSessionCookie(basic)).toBe(false);
    // The cookie itself failing is the only thing that clears it.
    const badCookie = await resolver.resolve(fakeReq({ cookie: 'od_session=nope' }));
    expect(badCookie).toEqual({ ok: false, reason: 'invalid', hadCookie: true, failedCredential: 'cookie' });
    expect(shouldClearSessionCookie(badCookie)).toBe(true);
    // No credential at all: nothing to clear.
    const none = await resolver.resolve(fakeReq({}));
    expect(none).toEqual({ ok: false, reason: 'none', hadCookie: false, failedCredential: 'none' });
    expect(shouldClearSessionCookie(none)).toBe(false);
    // Bearer alone failing carries no cookie to clear either.
    expect(shouldClearSessionCookie(await resolver.resolve(fakeReq({ authorization: `Bearer ${KEY_B}` })))).toBe(false);
    // Outage is never a reason to clear.
    expect(shouldClearSessionCookie({ ok: false, reason: 'hub_unavailable', hadCookie: true, failedCredential: 'cookie' })).toBe(false);
    expect(shouldClearSessionCookie({ ok: true, principal: { kind: 'local-implicit' } })).toBe(false);
  });
});

describe('resolve-principal: cookie', () => {
  function seed(me: MeHandler = () => okUser('u_c')) {
    const s = setup(me);
    const created = s.mem.store.create({
      hubUserId: 'u_c',
      controlKey: KEY_A,
      runtimeKey: 'odr_runtime_1',
      user: { id: 'u_c', email: 'c@example.test' },
    });
    return { ...s, created, req: fakeReq({ cookie: `od_session=${created.cookieValue}` }) };
  }

  it('resolves a fresh session without calling the hub and exposes the runtime key', async () => {
    const { resolver, hub, req, created } = seed();
    const out = await resolver.resolve(req);
    expect(out.ok).toBe(true);
    if (out.ok && out.principal.kind === 'user') {
      expect(out.principal.source).toEqual({ via: 'cookie', sessionId: created.id });
      expect(out.principal.controlKey).toBe(KEY_A);
      expect(out.principal.runtimeKey).toBe('odr_runtime_1');
      expect(out.principal.hubUserId).toBe('u_c');
      expect(JSON.stringify(out.principal)).not.toContain('odc_');
      expect(JSON.stringify(out.principal)).not.toContain('odr_');
      expect(JSON.parse(JSON.stringify(out.principal))).toEqual({
        kind: 'user', hubUserId: 'u_c', user: { id: 'u_c', email: 'c@example.test' }, via: 'cookie',
      });
      expect(Object.keys(out.principal)).not.toContain('controlKey');
    }
    expect(hub.calls).toHaveLength(0);
  });

  it('parses odd Cookie headers (quotes, spaces, other cookies, duplicates)', async () => {
    const { resolver, created } = seed();
    const v = created.cookieValue;
    for (const header of [
      `a=1; od_session=${v}; b=2`,
      `od_session="${v}"`,
      `  od_session =  ${v}  ;`,
      `od_session=${v}; od_session=other`,
      `x; od_session=${v}`,
    ]) {
      const out = await resolver.resolve(fakeReq({ cookie: header }));
      expect(out.ok, header).toBe(true);
    }
    expect(await resolver.resolve(fakeReq({ cookie: `od_session=` }))).toEqual({ ok: false, reason: 'none', hadCookie: false, failedCredential: 'none' });
    expect(await resolver.resolve(fakeReq({ cookie: `od_session=nope` }))).toEqual({ ok: false, reason: 'invalid', hadCookie: true, failedCredential: 'cookie' });
  });

  it('reports revoked and expired distinctly', async () => {
    const { resolver, mem, created, req, advance } = seed();
    mem.store.revoke(created.id, 'logout');
    expect(await resolver.resolve(req)).toEqual({ ok: false, reason: 'revoked', hadCookie: true, failedCredential: 'cookie' });
    const second = seed();
    second.advance(31 * 86_400_000);
    expect(await second.resolver.resolve(second.req)).toEqual({ ok: false, reason: 'expired', hadCookie: true, failedCredential: 'cookie' });
    void advance;
  });

  it('probes the hub once the session is idle ≥ 60 s; 401 revokes every session of the user', async () => {
    let status = 200;
    const { resolver, hub, mem, req, advance } = seed(() => (status === 200 ? okUser('u_c') : { status, body: null }));
    mem.store.create({ hubUserId: 'u_c', controlKey: KEY_B, runtimeKey: 'odr_2', user: { id: 'u_c', email: 'c@example.test' } });
    await resolver.resolve(req);
    expect(hub.calls).toHaveLength(0);
    advance(60_000);
    expect((await resolver.resolve(req)).ok).toBe(true);
    expect(hub.calls).toEqual([KEY_A]);
    // The successful probe force-touched, so the next request within 60 s does not probe again.
    advance(30_000);
    await resolver.resolve(req);
    expect(hub.calls).toHaveLength(1);
    advance(31_000);
    status = 401;
    expect(await resolver.resolve(req)).toEqual({ ok: false, reason: 'revoked', hadCookie: true, failedCredential: 'cookie' });
    expect(mem.revokeAllCalls).toEqual([{ hubUserId: 'u_c', reason: 'hub_401' }]);
    expect([...mem.rows.values()].every((r) => r.revoked_at !== null)).toBe(true);
  });

  it('probe 403 is a dead key like 401: revokes every session of the user, never hub_unavailable', async () => {
    let status = 200;
    const { resolver, hub, mem, req, advance } = seed(() => (status === 200 ? okUser('u_c') : { status, body: { error: 'forbidden' } }));
    mem.store.create({ hubUserId: 'u_c', controlKey: KEY_B, runtimeKey: 'odr_2', user: { id: 'u_c', email: 'c@example.test' } });
    advance(60_000);
    status = 403;
    expect(await resolver.resolve(req)).toEqual({ ok: false, reason: 'revoked', hadCookie: true, failedCredential: 'cookie' });
    expect(hub.calls).toEqual([KEY_A]);
    expect(mem.revokeAllCalls).toEqual([{ hubUserId: 'u_c', reason: 'hub_403' }]);
    expect([...mem.rows.values()].every((r) => r.revoked_at !== null)).toBe(true);
    // The row is now revoked locally: the next request is answered from the store, no probe.
    status = 200;
    expect(await resolver.resolve(req)).toEqual({ ok: false, reason: 'revoked', hadCookie: true, failedCredential: 'cookie' });
    expect(hub.calls).toHaveLength(1);
  });

  it('hub 503 during liveness: within grace continue with last-good, past grace hub_unavailable', async () => {
    const { resolver, hub, req, advance } = seed(() => ({ status: 503, body: null }));
    advance(60_000);
    expect((await resolver.resolve(req)).ok).toBe(true); // 60 s idle, probe fails, inside grace
    expect(hub.calls).toHaveLength(1);
    advance(6_000); // probe backoff elapsed
    expect((await resolver.resolve(req)).ok).toBe(true);
    expect(hub.calls).toHaveLength(2);
    advance(60_000); // 126 s idle ≥ 60 s liveness + 60 s grace
    expect(await resolver.resolve(req)).toEqual({ ok: false, reason: 'hub_unavailable', hadCookie: true, failedCredential: 'cookie' });
  });

  it('revokes an undecryptable row and warns with the key id only', async () => {
    const { resolver, mem, created, req, warnings } = seed();
    const row = mem.rows.get(created.id)!;
    row.key_id = 'k_rotated00000';
    expect(await resolver.resolve(req)).toEqual({ ok: false, reason: 'invalid', hadCookie: true, failedCredential: 'cookie' });
    expect(mem.revokeCalls).toEqual([{ id: created.id, reason: 'undecryptable' }]);
    expect(warnings).toEqual(['[auth] session_undecryptable key_id=k_rotated00000']);
    expect(warnings.join()).not.toContain(created.cookieValue);
  });

  it('never derives identity from proxy or workspace headers (I4)', async () => {
    const { resolver, hub } = setup(() => okUser('u_a'));
    const out = await resolver.resolve(fakeReq({
      'x-forwarded-user': 'admin',
      'x-real-ip': '10.0.0.1',
      'x-forwarded-for': '10.0.0.1',
      'remote-user': 'admin',
      'x-od-app-user-id': 'u_a',
      'x-od-workspace-member-id': 'm_1',
    }));
    expect(out).toEqual({ ok: false, reason: 'none', hadCookie: false, failedCredential: 'none' });
    expect(hub.calls).toHaveLength(0);
  });

  it('invalidateBearer drops the cache entry', async () => {
    const { resolver, hub } = setup(() => okUser('u_a'));
    const req = fakeReq({ authorization: `Bearer ${KEY_A}` });
    await resolver.resolve(req);
    await resolver.resolve(req);
    expect(hub.calls).toHaveLength(1);
    resolver.invalidateBearer(KEY_A);
    await resolver.resolve(req);
    expect(hub.calls).toHaveLength(2);
  });
});
