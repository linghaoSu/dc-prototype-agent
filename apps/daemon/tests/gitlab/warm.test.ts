// M8 — project-open warm policy: cheap on a read route, never bypasses the
// fetch route's gates, joins an in-flight clone, remembers failures.

import { describe, expect, it } from 'vitest';

import { sealRunActor, type RunActor } from '../../src/auth/principal.js';
import { WARM_FAILURE_COOLDOWN_MS, createWarmGitLabClone } from '../../src/services/gitlab/warm.js';

const U: RunActor = sealRunActor({ hubUserId: 'user-u', hubUrl: 'https://hub.example.test', username: 'u', origin: 'principal', runtimeKey: 'odr_u' });
const project = { id: 'p1', metadata: { gitlab: { provider: 'gitlab' } } };

function fixture(over: Partial<Parameters<typeof createWarmGitLabClone>[0]> = {}) {
  const calls = { ensure: 0, scope: 0, state: 0, changed: 0, logs: [] as string[] };
  let clock = 1_000_000;
  let resolveEnsure: (() => void) | null = null;
  const deps: Parameters<typeof createWarmGitLabClone>[0] = {
    multiUser: true,
    isGitLabBacked: (m) => Boolean((m as { gitlab?: unknown } | undefined)?.gitlab),
    actorFor: () => U,
    cloneState: async () => { calls.state += 1; return 'absent'; },
    isBusy: () => false,
    scopeSufficient: async () => { calls.scope += 1; return true; },
    ensureUserClone: () => { calls.ensure += 1; return new Promise<void>((r) => { resolveEnsure = r; }); },
    onChanged: () => { calls.changed += 1; },
    log: (m) => { calls.logs.push(m); },
    now: () => clock,
    ...over,
  };
  const svc = createWarmGitLabClone(deps);
  return { svc, calls, tick: (ms: number) => { clock += ms; }, finishEnsure: () => resolveEnsure?.() };
}

describe('warmGitLabClone policy (M8)', () => {
  it('skips non-GitLab, no actor, single-user; probes scope before any lease; starts once and joins concurrent opens', async () => {
    const f = fixture();
    expect(await f.svc.warm({}, { id: 'm', metadata: {} })).toBe('skipped:not-gitlab');
    // A still-scaffolding project never arms the cool-down (no clone can exist yet).
    const pending = { id: 'p', metadata: { gitlab: { ...(project.metadata as { gitlab: object }).gitlab, pathWithNamespace: '', scaffold: { state: 'pending', step: 'create_repo', code: null, attempt: 1, updatedAt: 1 } } } };
    expect(await f.svc.warm({}, pending)).toBe('skipped:scaffold');
    expect(await f.svc.warm({}, { ...pending, metadata: { gitlab: { ...pending.metadata.gitlab, scaffold: { ...pending.metadata.gitlab.scaffold, state: 'failed' } } } })).toBe('skipped:scaffold');
    expect(f.calls.ensure).toBe(0);
    const noActor = fixture({ actorFor: () => null });
    expect(await noActor.svc.warm({}, project)).toBe('skipped:no-actor');
    const local = fixture({ multiUser: false });
    expect(await local.svc.warm({}, project)).toBe('skipped:not-gitlab');
    expect(await f.svc.warm({}, project)).toBe('started');
    expect(f.calls.scope).toBe(1);
    expect(f.calls.ensure).toBe(1);
    // A second open while the first is cloning joins; no second reveal/fetch.
    expect(await f.svc.warm({}, project)).toBe('joined');
    expect(f.calls.ensure).toBe(1);
    expect(f.svc.inflight()).toBe(1);
    f.finishEnsure();
    await new Promise((r) => setTimeout(r, 0));
    expect(f.svc.inflight()).toBe(0);
    expect(f.calls.changed).toBe(1);
  });

  it('never re-fetches an existing clone from a read route; never races an explicit fetch', async () => {
    const present = fixture({ cloneState: async () => 'ready' });
    expect(await present.svc.warm({}, project)).toBe('skipped:present');
    expect(present.calls.scope).toBe(0);
    expect(present.calls.ensure).toBe(0);
    const invalid = fixture({ cloneState: async () => 'invalid' });
    expect(await invalid.svc.warm({}, project)).toBe('skipped:present');
    const busy = fixture({ isBusy: () => true });
    expect(await busy.svc.warm({}, project)).toBe('skipped:busy');
    expect(busy.calls.ensure).toBe(0);
  });

  it('a 428 user never triggers a reveal; a failed warm is remembered for the cool-down and surfaced as a code + sync event', async () => {
    const scope = fixture({ scopeSufficient: async () => false });
    for (let i = 0; i < 5; i += 1) expect(await scope.svc.warm({}, project)).toBe('skipped:scope');
    expect(scope.calls.ensure).toBe(0);
    const err = Object.assign(new Error('fatal: token glpat-SECRET'), { code: 'GITLAB_FORBIDDEN' });
    const failing = fixture({ ensureUserClone: async () => { throw err; } });
    expect(await failing.svc.warm({}, project)).toBe('started');
    await new Promise((r) => setTimeout(r, 0));
    expect(failing.calls.logs).toEqual(['[gitlab-clone] warm p1 for user-u failed: GITLAB_FORBIDDEN']);
    expect(failing.calls.changed).toBe(1);
    for (let i = 0; i < 5; i += 1) expect(await failing.svc.warm({}, project)).toBe('skipped:cooldown');
    failing.tick(WARM_FAILURE_COOLDOWN_MS + 1);
    expect(await failing.svc.warm({}, project)).toBe('started');
  });
});

// Design Loom acceptance 2026-10-28 (7): a member's first open raced the warm.
// GET /api/projects/:id fires the warm without waiting, and the page's first
// raw reads (DESIGN.md, brand.json) landed before the clone existed → 404,
// while later reads succeeded. A file read must wait for the requester's first
// materialization: join the in-flight warm, or start it when the clone is absent.
describe('ready() — file reads wait for the first materialization', () => {
  it('waits for an in-flight warm started by the project open', async () => {
    const f = fixture();
    expect(await f.svc.warm({}, project)).toBe('started');
    let settled = false;
    const ready = f.svc.ready({}, project).then(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 0));
    expect(settled).toBe(false);
    f.finishEnsure();
    await ready;
    expect(settled).toBe(true);
    expect(f.calls.ensure).toBe(1);
  });

  it('starts the clone when a read arrives before the project open, and waits for it', async () => {
    const f = fixture();
    let settled = false;
    const ready = f.svc.ready({}, project).then(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 0));
    expect(f.calls.ensure).toBe(1);
    expect(settled).toBe(false);
    f.finishEnsure();
    await ready;
    expect(settled).toBe(true);
  });

  it('returns at once for an existing clone or a non-GitLab project, and never throws for a failed clone', async () => {
    const present = fixture({ cloneState: async () => 'ready' });
    await present.svc.ready({}, project);
    expect(present.calls.ensure).toBe(0);
    const f = fixture();
    await f.svc.ready({}, { id: 'm', metadata: {} });
    expect(f.calls.ensure).toBe(0);
    const failing = fixture({ ensureUserClone: async () => { throw Object.assign(new Error('x'), { code: 'GITLAB_FORBIDDEN' }); } });
    await expect(failing.svc.ready({}, project)).resolves.toBeUndefined();
  });
});
