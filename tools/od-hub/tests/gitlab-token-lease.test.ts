import { afterEach, describe, expect, it } from 'vitest';

import { parseHubConfig } from '../src/server/config.js';
import { MemoryHubStore } from '../src/server/memory-store.js';
import { createTokenCipher } from '../src/server/token-cipher.js';
import type { AuditRow, HubStore } from '../src/server/store.js';
import { ALICE, BOB, loginViaHttp, startGitLabHub, type GitLabHubFixture } from './helpers/gitlab-hub.js';
import { CONTROL_KEY, seededStore, startHub } from './helpers.js';

/**
 * F14b — hub GitLab token lease (slice spec §3, §10 T5-a…g).
 *
 * `GITLAB_ACCESS_TOKEN` rides the existing reveal path: same gates, same audit
 * row, one enum member and one fixed name wider. Refresh stays hub-only under
 * the per-user lock; abuse is bounded by an in-memory limiter.
 */
const fixtures: GitLabHubFixture[] = [];
afterEach(async () => {
  for (const f of fixtures.splice(0)) await f.close();
});

async function fx(options: Parameters<typeof startGitLabHub>[0] = {}): Promise<GitLabHubFixture> {
  const created = await startGitLabHub(options);
  fixtures.push(created);
  return created;
}

const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
const GL = { kind: 'gitlab', daemonInstanceId: 'd1', operation: 'push', projectId: 'proj-1', ref: 'work/alice/hero' };

const reveal = (url: string, key: string, body: unknown) =>
  fetch(`${url}/api/v1/me/secrets/reveal`, { method: 'POST', headers: { ...bearer(key), 'content-type': 'application/json' }, body: JSON.stringify(body) });

const lease = (url: string, key: string, purpose: Record<string, unknown> = GL, names: string[] = ['GITLAB_ACCESS_TOKEN']) => reveal(url, key, { names, purpose });

type RevealBody = { values: Record<string, string>; unavailable: string[]; reasons: Record<string, string>; expiresAt?: Record<string, string> };

const auditOf = async (store: HubStore, action: string): Promise<AuditRow[]> => (await store.listAudit()).filter((row) => row.action === action);
const refreshCalls = (f: GitLabHubFixture) => f.gitlab.requests.filter((r) => r.path === '/oauth/token' && r.body.includes('grant_type=refresh_token')).length;
const tokensOf = (f: GitLabHubFixture) => [...f.gitlab.accessTokens.keys()];
const refreshTokensOf = (f: GitLabHubFixture) => [...f.gitlab.refreshTokens.keys(), ...f.gitlab.revokedRefreshTokens];

/** Every 8-char window of every token must be absent from the serialized audit trail (L7). */
function expectNoTokenMaterial(serialized: string, tokens: string[]): void {
  for (const token of tokens) {
    for (let i = 0; i + 8 <= token.length; i += 1) expect(serialized).not.toContain(token.slice(i, i + 8));
  }
}

describe.each([['memory'], ['sqlite']] as const)('GitLab token lease over HTTP (%s)', (storeKind) => {
  it('T5-a: gates are unchanged — odc_ refused and audited, purpose grammar 400s, reserved name on PUT/DELETE', async () => {
    const f = await fx({ store: storeKind });
    const alice = await loginViaHttp(f, ALICE.id);

    const denied = await lease(f.hubUrl, alice.controlKey);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: 'runtime_key_required' });
    const deniedRows = await auditOf(f.store, 'reveal_denied');
    expect(deniedRows).toHaveLength(1);
    expect(deniedRows[0]!.details).toMatchObject({ reason: 'control_key' });

    const noDaemon = await lease(f.hubUrl, alice.runtimeKey, { kind: 'gitlab', operation: 'push' });
    expect(noDaemon.status).toBe(400);
    expect(await noDaemon.json()).toEqual({ error: 'invalid_request' });
    expect((await lease(f.hubUrl, alice.runtimeKey, { kind: 'gitlab', daemonInstanceId: 'd1' })).status).toBe(400);
    expect((await lease(f.hubUrl, alice.runtimeKey, { kind: 'gitlab', daemonInstanceId: 'd1', operation: 'nuke' })).status).toBe(400);
    expect((await lease(f.hubUrl, alice.runtimeKey, { kind: 'run', daemonInstanceId: 'd1' })).status).toBe(400);
    expect((await lease(f.hubUrl, alice.runtimeKey, GL, ['OPENAI_API_KEY'])).status).toBe(400);
    // No lease was recorded for any refused request.
    expect(await auditOf(f.store, 'secret_read')).toHaveLength(0);

    const put = await fetch(`${f.hubUrl}/api/v1/me/secrets/GITLAB_ACCESS_TOKEN`, {
      method: 'PUT', headers: { ...bearer(alice.controlKey), 'content-type': 'application/json' }, body: JSON.stringify({ value: 'glpat-not-allowed-1234' }),
    });
    expect(put.status).toBe(400);
    expect(await put.json()).toEqual({ error: 'reserved_secret_name' });
    const del = await fetch(`${f.hubUrl}/api/v1/me/secrets/GITLAB_ACCESS_TOKEN`, { method: 'DELETE', headers: bearer(alice.controlKey) });
    expect(del.status).toBe(400);
    expect(await del.json()).toEqual({ error: 'reserved_secret_name' });
    expect(await f.store.listUserSecrets(alice.user.id)).toEqual([]);
    // The catalog may list the name.
    const settings = (await (await fetch(`${f.hubUrl}/api/v1/me/settings`, { headers: bearer(alice.controlKey) })).json()) as { catalog: { fixed: string[] } };
    expect(settings.catalog.fixed).toContain('GITLAB_ACCESS_TOKEN');
  });

  it('T5-b: a happy lease returns the current token + expiresAt and writes one value-free secret_read', async () => {
    const f = await fx({ store: storeKind });
    const alice = await loginViaHttp(f, ALICE.id);
    await fetch(`${f.hubUrl}/api/v1/me/secrets/OPENAI_API_KEY`, {
      method: 'PUT', headers: { ...bearer(alice.controlKey), 'content-type': 'application/json' }, body: JSON.stringify({ value: 'sk-openai-12345678' }),
    });
    const grant = (await f.store.getOAuthGrant(alice.user.id))!;
    const current = tokensOf(f).at(-1)!;

    const res = await lease(f.hubUrl, alice.runtimeKey);
    expect(res.status).toBe(200);
    const body = (await res.json()) as RevealBody;
    expect(body.values).toEqual({ GITLAB_ACCESS_TOKEN: current });
    expect(body.unavailable).toEqual([]);
    expect(body.reasons).toEqual({});
    expect(body.expiresAt).toEqual({ GITLAB_ACCESS_TOKEN: grant.accessExpiresAt });
    expect(refreshCalls(f)).toBe(0);

    const reads = await auditOf(f.store, 'secret_read');
    expect(reads).toHaveLength(1);
    const runtimeKeyId = (await f.store.authenticate(alice.runtimeKey, f.clock.now))!.apiKey.id;
    expect(reads[0]!.details).toEqual({
      names: ['GITLAB_ACCESS_TOKEN'],
      tails: { GITLAB_ACCESS_TOKEN: current.slice(-4) },
      unavailable: [],
      reasons: {},
      purpose: 'gitlab',
      operation: 'push',
      projectId: 'proj-1',
      ref: 'work/alice/hero',
      daemonInstanceId: 'd1',
      keyId: runtimeKeyId,
      expiresAt: grant.accessExpiresAt,
      refreshed: false,
    });
    expectNoTokenMaterial(JSON.stringify(await f.store.listAudit()), [...tokensOf(f), ...refreshTokensOf(f)]);

    // Mixed names: a user secret and the pseudo-name in one call.
    const mixed = (await (await lease(f.hubUrl, alice.runtimeKey, { ...GL, operation: 'clone' }, ['OPENAI_API_KEY', 'GITLAB_ACCESS_TOKEN'])).json()) as RevealBody;
    expect(mixed.values).toEqual({ GITLAB_ACCESS_TOKEN: current, OPENAI_API_KEY: 'sk-openai-12345678' });
    expect(Object.keys(mixed.expiresAt ?? {})).toEqual(['GITLAB_ACCESS_TOKEN']);
    // A user-secret-only reveal has no expiresAt key at all (F11 clients parse unchanged).
    const only = (await (await reveal(f.hubUrl, alice.runtimeKey, { names: ['OPENAI_API_KEY'], purpose: { kind: 'run', daemonInstanceId: 'd1' } })).json()) as RevealBody;
    expect('expiresAt' in only).toBe(false);
    expect(await auditOf(f.store, 'secret_read')).toHaveLength(3);
  });

  it('T5-c: no grant → no_grant; insufficient scope → scope_insufficient; both 200, audited, nothing revoked', async () => {
    // Dev-seed account: no oauth_grants row at all.
    const seeded = await startHub(seededStore());
    try {
      const res = await fetch(`${seeded.url}/api/v1/me/secrets/reveal`, { method: 'POST', headers: { ...bearer(CONTROL_KEY), 'content-type': 'application/json' }, body: JSON.stringify({ names: ['GITLAB_ACCESS_TOKEN'], purpose: GL }) });
      // The seeded key is a control key: still 403 (gate first).
      expect(res.status).toBe(403);
    } finally {
      await seeded.hub.close();
    }

    const f = await fx({ store: storeKind });
    const alice = await loginViaHttp(f, ALICE.id);
    await f.store.deleteOAuthGrant(alice.user.id);
    const noGrant = await lease(f.hubUrl, alice.runtimeKey);
    expect(noGrant.status).toBe(200);
    expect(await noGrant.json()).toEqual({ values: {}, unavailable: ['GITLAB_ACCESS_TOKEN'], reasons: { GITLAB_ACCESS_TOKEN: 'no_grant' } });
    expect(await auditOf(f.store, 'secret_read')).toHaveLength(1);
    expect(await f.store.authenticate(alice.runtimeKey, f.clock.now)).not.toBeNull();

    // An insufficient grant cannot yield a GitLab token lease.
    const bob = await loginViaHttp(f, BOB.id);
    const grant = (await f.store.getOAuthGrant(bob.user.id))!;
    await f.store.putOAuthGrant({ ...grant, scope: 'read_user' });
    const insufficient = await lease(f.hubUrl, bob.runtimeKey);
    expect(insufficient.status).toBe(200);
    expect(await insufficient.json()).toEqual({ values: {}, unavailable: ['GITLAB_ACCESS_TOKEN'], reasons: { GITLAB_ACCESS_TOKEN: 'scope_insufficient' } });
    expect(refreshCalls(f)).toBe(0);
    expect(await auditOf(f.store, 'secret_read')).toHaveLength(2);
    expect(await auditOf(f.store, 'session_revoked')).toHaveLength(0);
    expect((await fetch(`${f.hubUrl}/api/v1/me`, { headers: bearer(bob.controlKey) })).status).toBe(200);
    expect((await fetch(`${f.hubUrl}/api/v1/me/settings`, { headers: bearer(bob.runtimeKey) })).status).toBe(200);
    const run = await reveal(f.hubUrl, bob.runtimeKey, { names: ['OPENAI_API_KEY'], purpose: { kind: 'run', daemonInstanceId: 'd1' } });
    expect(run.status).toBe(200);
    expect(await run.json()).toEqual({ values: {}, unavailable: ['OPENAI_API_KEY'], reasons: { OPENAI_API_KEY: 'not_set' } });
  });

  it('T5-d: an expired grant refreshes once under the lock for 10 concurrent leases', async () => {
    const f = await fx({ store: storeKind, gitlab: { accessTokenTtlS: 60 } });
    const alice = await loginViaHttp(f, ALICE.id);
    const before = tokensOf(f).at(-1)!;
    f.clock.now = new Date(f.clock.now.getTime() + 120_000);
    const responses = await Promise.all(Array.from({ length: 10 }, () => lease(f.hubUrl, alice.runtimeKey)));
    expect(responses.map((r) => r.status)).toEqual(Array(10).fill(200));
    const bodies = (await Promise.all(responses.map((r) => r.json()))) as RevealBody[];
    expect(refreshCalls(f)).toBe(1);
    const after = tokensOf(f).at(-1)!;
    expect(after).not.toBe(before);
    for (const body of bodies) expect(body.values.GITLAB_ACCESS_TOKEN).toBe(after);
    const reads = await auditOf(f.store, 'secret_read');
    expect(reads).toHaveLength(10);
    for (const row of reads) expect(row.details).toMatchObject({ tails: { GITLAB_ACCESS_TOKEN: after.slice(-4) } });
    // Leases that arrived while the refresh was in flight report 'expiry'; one that arrived after it landed sees a fresh grant.
    const refreshedValues = reads.map((row) => (row.details as { refreshed: unknown }).refreshed);
    expect(refreshedValues).toContain('expiry');
    expect(refreshedValues).not.toContain('forced');
    expectNoTokenMaterial(JSON.stringify(reads), [...tokensOf(f), ...refreshTokensOf(f)]);
  });

  it('T5-e: a matching rejectedTokenTail forces exactly one refresh; a stale tail refreshes nothing; a rejected refresh revokes with trigger:lease', async () => {
    const f = await fx({ store: storeKind });
    const alice = await loginViaHttp(f, ALICE.id);
    const current = tokensOf(f).at(-1)!;

    // Stale tail first: no GitLab call, current token returned.
    const stale = (await (await lease(f.hubUrl, alice.runtimeKey, { ...GL, rejectedTokenTail: 'zzzz' })).json()) as RevealBody;
    expect(stale.values.GITLAB_ACCESS_TOKEN).toBe(current);
    expect(refreshCalls(f)).toBe(0);
    expect((await auditOf(f.store, 'secret_read')).at(-1)!.details).toMatchObject({ refreshed: false, rejectedTail: 'stale' });

    // Matching tail under concurrency: one forced refresh, everyone gets the rotated token.
    const forced = await Promise.all(Array.from({ length: 5 }, () => lease(f.hubUrl, alice.runtimeKey, { ...GL, rejectedTokenTail: current.slice(-4) })));
    expect(forced.map((r) => r.status)).toEqual(Array(5).fill(200));
    expect(refreshCalls(f)).toBe(1);
    const rotated = tokensOf(f).at(-1)!;
    expect(rotated).not.toBe(current);
    for (const r of forced) expect(((await r.json()) as RevealBody).values.GITLAB_ACCESS_TOKEN).toBe(rotated);
    const rows = (await auditOf(f.store, 'secret_read')).slice(-5);
    // The lease that performed the refresh reports 'forced'; the ones that waited on the lock share the outcome.
    for (const row of rows) expect(row.details).toMatchObject({ rejectedTail: 'matched', tails: { GITLAB_ACCESS_TOKEN: rotated.slice(-4) } });
    expect(rows.some((row) => (row.details as { refreshed: unknown }).refreshed === 'forced')).toBe(true);

    // Deterministic form of the race above: a lease that reads the grant AFTER the
    // rotation landed but still reports the pre-rotation tail is the same claim —
    // "the token you gave me was rejected" — and shares the outcome: 'matched',
    // the rotated token, and no second /oauth/token call.
    const late = await lease(f.hubUrl, alice.runtimeKey, { ...GL, rejectedTokenTail: current.slice(-4) });
    expect(late.status).toBe(200);
    expect(((await late.json()) as RevealBody).values.GITLAB_ACCESS_TOKEN).toBe(rotated);
    expect(refreshCalls(f)).toBe(1);
    expect((await auditOf(f.store, 'secret_read')).at(-1)!.details).toMatchObject({ rejectedTail: 'matched', refreshed: false, tails: { GITLAB_ACCESS_TOKEN: rotated.slice(-4) } });
    // An unrelated tail is still 'stale'.
    await lease(f.hubUrl, alice.runtimeKey, { ...GL, rejectedTokenTail: 'zzzz' });
    expect((await auditOf(f.store, 'secret_read')).at(-1)!.details).toMatchObject({ rejectedTail: 'stale' });

    // GitLab now rejects the refresh: 401, every key revoked, session_revoked{trigger:'lease'}.
    f.gitlab.failRefresh = true;
    const dead = await lease(f.hubUrl, alice.runtimeKey, { ...GL, rejectedTokenTail: rotated.slice(-4) });
    expect(dead.status).toBe(401);
    expect(await dead.json()).toEqual({ error: 'invalid_api_key' });
    const revoked = await auditOf(f.store, 'session_revoked');
    expect(revoked).toHaveLength(1);
    expect(revoked[0]!.details).toMatchObject({ trigger: 'lease' });
    expect(await f.store.getOAuthGrant(alice.user.id)).toBeNull();
    f.gitlab.failRefresh = false;
    expect((await fetch(`${f.hubUrl}/api/v1/me`, { headers: bearer(alice.controlKey) })).status).toBe(401);
    expect((await fetch(`${f.hubUrl}/api/v1/me`, { headers: bearer(alice.runtimeKey) })).status).toBe(401);
    expectNoTokenMaterial(JSON.stringify(await f.store.listAudit()), [...tokensOf(f), ...refreshTokensOf(f)]);
  });

  it('T5-f: GitLab unreachable during refresh → 503 with keys intact; a rotated cipher → 401 + revoke (asymmetry)', async () => {
    const f = await fx({ store: storeKind, gitlab: { accessTokenTtlS: 60 } });
    const alice = await loginViaHttp(f, ALICE.id);
    f.clock.now = new Date(f.clock.now.getTime() + 120_000);
    f.gitlab.refreshOutageStatus = 502;
    const down = await lease(f.hubUrl, alice.runtimeKey);
    expect(down.status).toBe(503);
    expect(await down.json()).toEqual({ error: 'gitlab_unavailable' });
    expect(await f.store.authenticate(alice.runtimeKey, f.clock.now)).not.toBeNull();
    expect(await auditOf(f.store, 'session_revoked')).toHaveLength(0);
    expect(await auditOf(f.store, 'secret_read')).toHaveLength(0);
    f.gitlab.refreshOutageStatus = null;
    expect((await lease(f.hubUrl, alice.runtimeKey)).status).toBe(200);

    // Restart the hub over the same store with a cipher that cannot open the grant.
    const store = new MemoryHubStore({}, { now: () => f.clock.now });
    const first = await fx({ storeInstance: store, gitlabInstance: f.gitlab, cipher: createTokenCipher({ current: Buffer.alloc(32, 1) }) });
    const bob = await loginViaHttp(first, BOB.id);
    await first.hub.close();
    const second = await fx({ storeInstance: store, gitlabInstance: f.gitlab, cipher: createTokenCipher({ current: Buffer.alloc(32, 2) }) });
    const res = await lease(second.hubUrl, bob.runtimeKey);
    expect(res.status).toBe(401);
    expect(await store.getOAuthGrant(bob.user.id)).toBeNull();
    expect(await auditOf(store, 'session_revoked')).toHaveLength(1);
    await store.close();
  });

  it('T5-g: budgets — 61st lease/min and 11th/2 s are 429 with one reveal_denied; forced budget → 429 without a token; run reveals unaffected', async () => {
    const f = await fx({ store: storeKind });
    const alice = await loginViaHttp(f, ALICE.id);
    const bob = await loginViaHttp(f, BOB.id);
    const current = tokensOf(f).filter((t) => f.gitlab.accessTokens.get(t)!.userId === ALICE.id).at(-1)!;

    // Burst: 10 immediate leases pass, the 11th is 429 with Retry-After and exactly one audit row.
    for (let i = 0; i < 10; i += 1) expect((await lease(f.hubUrl, alice.runtimeKey)).status).toBe(200);
    const burst = await lease(f.hubUrl, alice.runtimeKey);
    expect(burst.status).toBe(429);
    expect(burst.headers.get('retry-after')).toMatch(/^\d+$/);
    expect(await burst.json()).toMatchObject({ error: 'rate_limited', retryAfterSec: expect.any(Number) });
    for (let i = 0; i < 20; i += 1) expect((await lease(f.hubUrl, alice.runtimeKey)).status).toBe(429);
    const denials = await auditOf(f.store, 'reveal_denied');
    expect(denials).toHaveLength(1);
    expect(denials[0]!.details).toMatchObject({ reason: 'rate_limited', retryAfterSec: expect.any(Number) });
    // Bob is unaffected; a kind:'run' reveal by Alice is unaffected.
    expect((await lease(f.hubUrl, bob.runtimeKey)).status).toBe(200);
    expect((await reveal(f.hubUrl, alice.runtimeKey, { names: ['OPENAI_API_KEY'], purpose: { kind: 'run', daemonInstanceId: 'd1' } })).status).toBe(200);

    // Minute budget: 60 leases spread across the minute, the 61st is 429.
    f.clock.now = new Date(f.clock.now.getTime() + 61_000);
    for (let i = 0; i < 60; i += 1) {
      expect((await lease(f.hubUrl, alice.runtimeKey)).status).toBe(200);
      f.clock.now = new Date(f.clock.now.getTime() + 500);
    }
    expect((await lease(f.hubUrl, alice.runtimeKey)).status).toBe(429);
    expect(await auditOf(f.store, 'reveal_denied')).toHaveLength(2);

    // Forced budget: 5 forced refreshes pass, the 6th is 429 — no token, no /oauth/token call.
    f.clock.now = new Date(f.clock.now.getTime() + 61_000);
    let tail = tokensOf(f).filter((t) => f.gitlab.accessTokens.get(t)!.userId === ALICE.id).at(-1)!.slice(-4);
    for (let i = 0; i < 5; i += 1) {
      const r = await lease(f.hubUrl, alice.runtimeKey, { ...GL, rejectedTokenTail: tail });
      expect(r.status).toBe(200);
      tail = ((await r.json()) as RevealBody).values.GITLAB_ACCESS_TOKEN.slice(-4);
      f.clock.now = new Date(f.clock.now.getTime() + 3_000);
    }
    const refreshesBefore = refreshCalls(f);
    const sixth = await lease(f.hubUrl, alice.runtimeKey, { ...GL, rejectedTokenTail: tail });
    expect(sixth.status).toBe(429);
    expect(JSON.stringify(await sixth.json())).not.toContain(tail);
    expect(refreshCalls(f)).toBe(refreshesBefore);
    expect(current).toBeDefined();
  });

  it('T5-g: a denied lease never contacts GitLab — over budget with an expired grant is 429 and /oauth/token is not called (§3.4 ordering, L6)', async () => {
    const f = await fx({ store: storeKind, gitlab: { accessTokenTtlS: 60 }, env: { HUB_GITLAB_LEASE_RATE: '2,10,5' } });
    const alice = await loginViaHttp(f, ALICE.id);
    // Spend the minute budget while the grant is still fresh.
    expect((await lease(f.hubUrl, alice.runtimeKey)).status).toBe(200);
    expect((await lease(f.hubUrl, alice.runtimeKey)).status).toBe(200);
    expect(refreshCalls(f)).toBe(0);
    // 40 s on: the grant is past TTL-skew (expired), the minute window is still open.
    f.clock.now = new Date(f.clock.now.getTime() + 40_000);
    const grantBefore = (await f.store.getOAuthGrant(alice.user.id))!;
    const denied = await lease(f.hubUrl, alice.runtimeKey);
    expect(denied.status).toBe(429);
    expect(refreshCalls(f)).toBe(0);
    expect(await f.store.getOAuthGrant(alice.user.id)).toEqual(grantBefore);
    // Same during a GitLab outage: 429, not 503, and still no /oauth/token traffic.
    f.gitlab.refreshOutageStatus = 502;
    for (let i = 0; i < 5; i += 1) expect((await lease(f.hubUrl, alice.runtimeKey)).status).toBe(429);
    expect(refreshCalls(f)).toBe(0);
    // A rejected refresh on a denied request must not revoke the session either.
    f.gitlab.refreshOutageStatus = null;
    f.gitlab.failRefresh = true;
    expect((await lease(f.hubUrl, alice.runtimeKey)).status).toBe(429);
    expect(await auditOf(f.store, 'session_revoked')).toHaveLength(0);
    expect(await f.store.authenticate(alice.runtimeKey, f.clock.now)).not.toBeNull();
  });

  it('T5-g: HUB_GITLAB_LEASE_RATE overrides numbers and 0 is refused at startup', async () => {
    const f = await fx({ store: storeKind, env: { HUB_GITLAB_LEASE_RATE: '100,2,1' } });
    const alice = await loginViaHttp(f, ALICE.id);
    expect((await lease(f.hubUrl, alice.runtimeKey)).status).toBe(200);
    expect((await lease(f.hubUrl, alice.runtimeKey)).status).toBe(200);
    expect((await lease(f.hubUrl, alice.runtimeKey)).status).toBe(429);
    expect(() => parseHubConfig({ HUB_GITLAB_LEASE_RATE: '0,10,5' })).toThrow(/HUB_GITLAB_LEASE_RATE/);
  });
});
