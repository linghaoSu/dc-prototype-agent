// T2-e / T2-f — F14c §2.5 `withGitLabToken`: two calls → two reveals with the
// gitlab purpose, the service never retains a token, a rejected token is
// re-revealed once with `rejectedTokenTail`, a second rejection revokes the
// session, hub 429 → 429 without revoke, `<60 s` → pre-emptive re-lease,
// `!multiUser` → 409 and `actor:null` → 403 with no hub call.

import { describe, expect, it } from 'vitest';

import type { HubHttpResult, HubRevealBody } from '../../src/auth/hub-client.js';
import { sealRunActor } from '../../src/auth/principal.js';
import { GitLabLeaseError, createTokenLeaseService, type TokenLeaseService } from '../../src/services/gitlab/token-lease.js';

const T1 = 'glpat-fake-mem-a-0001';
const T2 = 'glpat-fake-mem-a-0002';

function actor() {
  return sealRunActor({ hubUserId: 'u1', hubUrl: 'https://hub.example.test', username: 'ada', origin: 'principal', runtimeKey: 'odr_' + 'r'.repeat(40), gitlab: { id: 42, username: 'ada' } });
}

interface FakeHub {
  reveals: Array<{ runtimeKey: string; body: HubRevealBody; timeoutMs: number }>;
  queue: Array<HubHttpResult | ((body: HubRevealBody) => HubHttpResult)>;
  reveal(runtimeKey: string, body: HubRevealBody, timeoutMs: number): Promise<HubHttpResult>;
}

function fakeHub(): FakeHub {
  const hub: FakeHub = {
    reveals: [],
    queue: [],
    async reveal(runtimeKey, body, timeoutMs) {
      hub.reveals.push({ runtimeKey, body, timeoutMs });
      const next = hub.queue.shift();
      if (!next) return ok(T1);
      return typeof next === 'function' ? next(body) : next;
    },
  };
  return hub;
}

function ok(token: string, expiresInMs = 2 * 60 * 60 * 1000): HubHttpResult {
  return { status: 200, body: { values: { GITLAB_ACCESS_TOKEN: token }, unavailable: [], reasons: {}, expiresAt: { GITLAB_ACCESS_TOKEN: new Date(Date.now() + expiresInMs).toISOString() } } };
}

function service(hub: FakeHub, overrides: Partial<Parameters<typeof createTokenLeaseService>[0]> = {}): { lease: TokenLeaseService; revoked: string[] } {
  const revoked: string[] = [];
  const lease = createTokenLeaseService({
    hub,
    multiUser: true,
    daemonInstanceId: 'daemon-1',
    timeoutMs: 5_000,
    onSessionRevoked: (id) => revoked.push(id),
    log: () => {},
    ...overrides,
  });
  return { lease, revoked };
}

function walk(value: unknown, seen = new Set<unknown>()): string[] {
  if (typeof value === 'string') return [value];
  if (!value || typeof value !== 'object' || seen.has(value)) return [];
  seen.add(value);
  const out: string[] = [];
  for (const key of Object.getOwnPropertyNames(value)) out.push(...walk((value as Record<string, unknown>)[key], seen));
  return out;
}

describe('withGitLabToken (T2-e)', () => {
  it('two calls → two reveals with the gitlab purpose; nothing retained on the service; lease zeroed after fn', async () => {
    const hub = fakeHub();
    const { lease } = service(hub);
    let captured: { token: string; expiresAt: number; tail: string } | null = null;
    const r1 = await lease.withGitLabToken(actor(), { operation: 'fetch', projectId: 'p1' }, async (l) => { captured = { ...l }; return l.token; });
    const r2 = await lease.withGitLabToken(actor(), { operation: 'push', projectId: 'p1', ref: 'refs/heads/od/42-ada/main' }, async (l) => l.token);
    expect(r1).toBe(T1);
    expect(r2).toBe(T1);
    expect(hub.reveals.length).toBe(2);
    for (const r of hub.reveals) {
      expect(r.runtimeKey).toBe('odr_' + 'r'.repeat(40));
      expect(r.body.names).toEqual(['GITLAB_ACCESS_TOKEN']);
      expect(r.body.purpose.kind).toBe('gitlab');
      expect(r.body.purpose.daemonInstanceId).toBe('daemon-1');
      expect(r.body.purpose.projectId).toBe('p1');
    }
    expect(hub.reveals[0]!.body.purpose.operation).toBe('fetch');
    expect(hub.reveals[1]!.body.purpose.operation).toBe('push');
    expect(hub.reveals[1]!.body.purpose.ref).toBe('refs/heads/od/42-ada/main');
    expect(captured!.token).toBe(T1);
    expect(captured!.tail).toBe(T1.slice(-4));
    expect(walk(lease)).not.toContain(T1);
    expect(JSON.stringify(lease)).not.toContain(T1);
  });

  it('zeroes the lease object after fn and never puts the token on a thrown error', async () => {
    const hub = fakeHub();
    const { lease } = service(hub);
    let leaked: { token: string } | null = null;
    await lease.withGitLabToken(actor(), { operation: 'fetch' }, async (l) => { leaked = l; });
    expect(leaked!.token).toBe('');
    hub.queue.push({ status: 503, body: { error: 'gitlab_unavailable' } });
    let err: unknown;
    try { await lease.withGitLabToken(actor(), { operation: 'fetch' }, async () => 1); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(GitLabLeaseError);
    expect((err as GitLabLeaseError).code).toBe('GITLAB_UNAVAILABLE');
    expect(JSON.stringify(err, Object.getOwnPropertyNames(err as object))).not.toContain(T1);
    // A throw from fn is re-thrown untouched but the lease is still zeroed.
    let l2: { token: string } | null = null;
    await expect(lease.withGitLabToken(actor(), { operation: 'fetch' }, async (l) => { l2 = l; throw new Error('boom'); })).rejects.toThrow('boom');
    expect(l2!.token).toBe('');
  });
});

describe('withGitLabToken (T2-f)', () => {
  it('first rejected() → re-reveal with rejectedTokenTail and rerun fn with gen 2; second rejected() → SESSION_REVOKED + onSessionRevoked once', async () => {
    const hub = fakeHub();
    const { lease, revoked } = service(hub);
    hub.queue.push(ok(T1), (body) => (body.purpose.rejectedTokenTail === T1.slice(-4) ? ok(T2) : { status: 500, body: {} }));
    const seen: string[] = [];
    const out = await lease.withGitLabToken(actor(), { operation: 'fetch' }, async (l, retry) => {
      seen.push(l.token);
      if (l.token === T1) throw retry.rejected();
      return 'done';
    });
    expect(out).toBe('done');
    expect(seen).toEqual([T1, T2]);
    expect(hub.reveals.length).toBe(2);
    expect(hub.reveals[1]!.body.purpose.rejectedTokenTail).toBe(T1.slice(-4));
    expect(revoked).toEqual([]);

    hub.reveals.length = 0;
    hub.queue.push(ok(T1), ok(T2));
    let err: unknown;
    try {
      await lease.withGitLabToken(actor(), { operation: 'fetch' }, async (_l, retry) => { throw retry.rejected(); });
    } catch (e) { err = e; }
    expect((err as GitLabLeaseError).code).toBe('GITLAB_SESSION_REVOKED');
    expect((err as GitLabLeaseError).status).toBe(401);
    expect(hub.reveals.length).toBe(2); // exactly one retry per call
    expect(revoked).toEqual(['u1']);
  });

  it('hub 429 on the forced re-reveal → GITLAB_LEASE_RATE_LIMITED with retryAfterSec, no revoke; hub 401 → SESSION_REVOKED', async () => {
    const hub = fakeHub();
    const { lease, revoked } = service(hub);
    hub.queue.push(ok(T1), { status: 429, body: { error: 'rate_limited', retryAfterSec: 7 } });
    let err: unknown;
    try { await lease.withGitLabToken(actor(), { operation: 'fetch' }, async (_l, retry) => { throw retry.rejected(); }); } catch (e) { err = e; }
    expect((err as GitLabLeaseError).code).toBe('GITLAB_LEASE_RATE_LIMITED');
    expect((err as GitLabLeaseError).status).toBe(429);
    expect((err as GitLabLeaseError).details).toMatchObject({ retryAfterSec: 7 });
    expect(revoked).toEqual([]);
    hub.queue.push({ status: 401, body: { error: 'invalid_api_key' } });
    try { await lease.withGitLabToken(actor(), { operation: 'fetch' }, async () => 1); } catch (e) { err = e; }
    expect((err as GitLabLeaseError).code).toBe('GITLAB_SESSION_REVOKED');
    expect(revoked).toEqual(['u1']);
  });

  it('maps unavailable no_grant/scope_insufficient → 428, network → 503; < 60 s → one pre-emptive re-lease', async () => {
    const hub = fakeHub();
    const { lease } = service(hub);
    hub.queue.push({ status: 200, body: { values: {}, unavailable: ['GITLAB_ACCESS_TOKEN'], reasons: { GITLAB_ACCESS_TOKEN: 'scope_insufficient' } } });
    await expect(lease.withGitLabToken(actor(), { operation: 'fetch' }, async () => 1)).rejects.toMatchObject({ code: 'GITLAB_SCOPE_UPGRADE_REQUIRED', status: 428 });
    hub.queue.push({ status: 200, body: { values: {}, unavailable: ['GITLAB_ACCESS_TOKEN'], reasons: { GITLAB_ACCESS_TOKEN: 'no_grant' } } });
    await expect(lease.withGitLabToken(actor(), { operation: 'fetch' }, async () => 1)).rejects.toMatchObject({ code: 'GITLAB_SCOPE_UPGRADE_REQUIRED' });
    hub.queue.push({ status: 0, error: 'network' });
    await expect(lease.withGitLabToken(actor(), { operation: 'fetch' }, async () => 1)).rejects.toMatchObject({ code: 'GITLAB_UNAVAILABLE', status: 503 });
    hub.reveals.length = 0;
    hub.queue.push(ok(T1, 30_000), ok(T2));
    const got = await lease.withGitLabToken(actor(), { operation: 'fetch' }, async (l) => l.token);
    expect(got).toBe(T2);
    expect(hub.reveals.length).toBe(2);
    expect(hub.reveals[1]!.body.purpose.rejectedTokenTail).toBeUndefined();
  });

  it('!multiUser → 409 before any hub call; actor:null in multi-user → 403 with no hub call', async () => {
    const hub = fakeHub();
    const local = service(hub, { multiUser: false });
    await expect(local.lease.withGitLabToken(actor(), { operation: 'fetch' }, async () => 1)).rejects.toMatchObject({ code: 'GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE', status: 409 });
    await expect(local.lease.withGitLabToken(null, { operation: 'fetch' }, async () => 1)).rejects.toMatchObject({ code: 'GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE' });
    const multi = service(hub);
    await expect(multi.lease.withGitLabToken(null, { operation: 'fetch' }, async () => 1)).rejects.toMatchObject({ code: 'GITLAB_ACTOR_REQUIRED', status: 403 });
    expect(hub.reveals.length).toBe(0);
  });
});
