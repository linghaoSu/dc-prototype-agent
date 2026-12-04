// F11c §3 — `run.actor` lifecycle: sealing, principal derivation, the
// `internalRunCreation.start` 4th parameter as the one choke point that pins an
// actor, persistence stripping, `statusBody` projection, and restart/hydration.

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  actorFromPrincipal,
  createUserPrincipal,
  principalForToolGrant,
  projectActorFromPrincipal,
  sealRunActor,
  toWirePrincipal,
  type RunActor,
} from '../../src/auth/principal.js';
import {
  createInternalRunCreationService,
  RunActorMismatchError,
  RunActorRequiredError,
  type InternalPhysicalRun,
  type InternalRunCreateInput,
  type InternalRunRegistry,
} from '../../src/services/internal-run-service.js';
import { createChatRunService } from '../../src/runtimes/runs.js';

const KEY_A = 'odr_' + 'a'.repeat(40);
const KEY_A2 = 'odr_' + 'A'.repeat(40);
const KEY_B = 'odr_' + 'b'.repeat(40);

function actor(hubUserId: string, runtimeKey: string, origin: RunActor['origin'] = 'principal'): RunActor {
  return sealRunActor({ hubUserId, runtimeKey, hubUrl: 'https://hub.example', username: `${hubUserId}@x`, origin });
}

describe('sealRunActor / actorFromPrincipal', () => {
  it('runtimeKey is non-enumerable, frozen, and absent from JSON/Object.keys', () => {
    const a = actor('user-a', KEY_A);
    expect(a.runtimeKey).toBe(KEY_A);
    expect(Object.keys(a)).toEqual(['hubUserId', 'hubUrl', 'username', 'origin']);
    expect(JSON.stringify(a)).not.toContain(KEY_A);
    expect(JSON.parse(JSON.stringify(a))).toEqual({ hubUserId: 'user-a', username: 'user-a@x', origin: 'principal' });
    expect(Object.isFrozen(a)).toBe(true);
    expect(() => { (a as { hubUserId: string }).hubUserId = 'x'; }).toThrow();
    expect(JSON.stringify({ nested: { a } })).not.toContain(KEY_A);
  });

  it('cookie principal → native Hub actor; bearer user (no runtime key) → null; service/local → null', () => {
    const cookie = createUserPrincipal({
      kind: 'user', hubUserId: 'user-a', user: { id: 'user-a', email: 'a@x' }, source: { via: 'cookie', sessionId: 's' },
      hubUrl: 'https://hub.example', controlKey: 'odc_' + 'c'.repeat(40), runtimeKey: KEY_A,
    });
    const derived = actorFromPrincipal(cookie)!;
    expect(derived).toMatchObject({ hubUserId: 'user-a', username: 'a@x', hubUrl: 'https://hub.example', origin: 'principal' });
    expect(derived.runtimeKey).toBe(KEY_A);
    expect(derived).not.toHaveProperty('linkUrl');
    const bearer = createUserPrincipal({
      kind: 'user', hubUserId: 'user-a', user: { id: 'user-a', email: 'a@x' }, source: { via: 'bearer' },
      hubUrl: 'https://hub.example', controlKey: 'odc_' + 'c'.repeat(40), runtimeKey: null,
    });
    expect(actorFromPrincipal(bearer)).toBeNull();
    expect(actorFromPrincipal({ kind: 'service', via: 'api-token' })).toBeNull();
    expect(actorFromPrincipal({ kind: 'local-implicit' })).toBeNull();
  });

  it('tool-token principal carries the run actor non-enumerably and off the wire', () => {
    const a = actor('user-a', KEY_A);
    const p = principalForToolGrant({ runId: 'run-1', projectId: 'p1' } as never, (runId) => (runId === 'run-1' ? a : null));
    expect(p.kind).toBe('service');
    expect((p as { actor?: RunActor | null }).actor).toBe(a);
    // F14c: a project-dir resolution from a tool-token principal acts as the run's actor.
    expect(projectActorFromPrincipal(p)).toBe(a);
    expect(projectActorFromPrincipal(principalForToolGrant({ runId: 'run-x', projectId: 'p1' } as never, () => null))).toBeNull();
    expect(projectActorFromPrincipal({ kind: 'service', via: 'api-token' })).toBeNull();
    expect(projectActorFromPrincipal({ kind: 'local-implicit' })).toBeNull();
    expect(Object.keys(p)).not.toContain('actor');
    expect(JSON.stringify(p)).not.toContain(KEY_A);
    expect(toWirePrincipal(p)).toEqual({ kind: 'service', via: 'tool-token' });
    const none = principalForToolGrant({ runId: 'run-2', projectId: 'p1' } as never, () => null);
    expect((none as { actor?: RunActor | null }).actor).toBeNull();
  });
});

interface TestRun extends InternalPhysicalRun {
  assistantMessageId: string | null;
}

function harness(options: { requireActor?: boolean } = {}) {
  const run: TestRun = { id: 'run-1', status: 'queued', assistantMessageId: 'a1' };
  const calls: string[] = [];
  const registry: InternalRunRegistry<InternalRunCreateInput, TestRun> = {
    createOrReuse: vi.fn(() => ({ kind: 'created' as const, run })),
    prepareRestart: vi.fn(() => run),
    get: vi.fn(() => null),
    drop: vi.fn(),
    start: vi.fn((startedRun: TestRun, starter: () => Promise<unknown>) => {
      calls.push('runs.start');
      void starter();
      return startedRun;
    }),
    isTerminal: vi.fn(() => false),
  };
  const install = vi.fn(() => { calls.push('install'); });
  const service = createInternalRunCreationService({
    runs: registry,
    claimAssistantMessage: vi.fn(() => ({ ok: true as const })),
    analyticsLifecycle: { install },
    ...(options.requireActor !== undefined ? { requireActor: options.requireActor } : {}),
  });
  return { run, service, registry, install, calls };
}

const analytics = { body: {}, requestAnalyticsContext: null } as never;

describe('internalRunCreation.start(run, analytics, starter, actor)', () => {
  it('sets actor and actorUserId before the starter runs', async () => {
    const { run, service } = harness();
    let seen: { actor: RunActor | null | undefined; actorUserId: string | null | undefined } | null = null;
    service.start(run, analytics, async (r) => { seen = { actor: r.actor, actorUserId: r.actorUserId }; }, actor('user-a', KEY_A));
    await Promise.resolve();
    expect(seen!.actor!.hubUserId).toBe('user-a');
    expect(seen!.actorUserId).toBe('user-a');
    expect(run.actor!.runtimeKey).toBe(KEY_A);
  });

  it('requireActor + null throws RUN_ACTOR_REQUIRED before runs.start and before analyticsLifecycle.install', () => {
    const { run, service, install, registry, calls } = harness({ requireActor: true });
    expect(() => service.start(run, analytics, async () => {}, null)).toThrow(RunActorRequiredError);
    expect(install).not.toHaveBeenCalled();
    expect(registry.start).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    expect(run.actor).toBeUndefined();
  });

  it('null actor without requireActor pins actor null / actorUserId null (single-user unchanged)', () => {
    const { run, service, calls } = harness();
    service.start(run, analytics, async () => {}, null);
    expect(run.actor).toBeNull();
    expect(run.actorUserId).toBeNull();
    expect(calls).toEqual(['install', 'runs.start']);
  });

  it('same-user restart refreshes a rotated runtime key; another user → RUN_ACTOR_MISMATCH; null keeps the pinned actor', () => {
    const { run, service } = harness({ requireActor: true });
    service.start(run, analytics, async () => {}, actor('user-a', KEY_A));
    service.start(run, analytics, async () => {}, actor('user-a', KEY_A2));
    expect(run.actor!.runtimeKey).toBe(KEY_A2);
    expect(run.actorUserId).toBe('user-a');
    expect(() => service.start(run, analytics, async () => {}, actor('user-b', KEY_B))).toThrow(RunActorMismatchError);
    expect(run.actor!.hubUserId).toBe('user-a');
    const relaxed = harness();
    relaxed.service.start(relaxed.run, analytics, async () => {}, actor('user-a', KEY_A));
    relaxed.service.start(relaxed.run, analytics, async () => {}, null);
    expect(relaxed.run.actor!.runtimeKey).toBe(KEY_A);
  });

  it('the 3-arg form no longer typechecks', () => {
    const { run, service } = harness();
    // @ts-expect-error — F11c: actor is a required 4th parameter.
    const call = () => service.start(run, analytics, async () => {});
    expect(typeof call).toBe('function');
  });
});

describe('ChatRunService persistence and projection', () => {
  let logDir: string;
  afterEach(() => { if (logDir) rmSync(logDir, { recursive: true, force: true }); });

  function service(reuseDir?: string) {
    logDir = reuseDir ?? mkdtempSync(path.join(os.tmpdir(), 'od-run-actor-'));
    return createChatRunService({
      createSseResponse: () => ({ send() {}, end() {} }),
      createSseErrorPayload: (code: string, message: string) => ({ error: { code, message } }),
      runsLogDir: logDir,
    } as never) as unknown as {
      create: (meta: Record<string, unknown>) => Record<string, unknown> & { id: string; statePath: string };
      persistState: (run: unknown) => void;
      statusBody: (run: unknown) => Record<string, unknown>;
      prepareRestart: (run: unknown) => unknown;
      finish: (run: unknown, status: string) => unknown;
      get: (id: string) => Record<string, unknown> | null;
      drop: (run: unknown) => void;
    };
  }

  it('durableRunState carries actorUserId only; serialized state never contains the runtime key', () => {
    const runs = service();
    const run = runs.create({ projectId: 'p1', conversationId: 'c1' });
    (run as { actor?: RunActor }).actor = actor('user-a', KEY_A);
    (run as { actorUserId?: string }).actorUserId = 'user-a';
    (run as { credentialSource?: string }).credentialSource = 'hub';
    (run as { credentialOrigin?: Record<string, string> }).credentialOrigin = { ANTHROPIC_API_KEY: 'hub' };
    runs.persistState(run);
    const raw = readFileSync(run.statePath, 'utf8');
    expect(raw).not.toContain(KEY_A);
    const parsed = JSON.parse(raw);
    expect(parsed.actorUserId).toBe('user-a');
    expect(parsed.actor).toBeUndefined();
    expect(parsed.runtimeKey).toBeUndefined();
  });

  it('statusBody has actorUserId, credentialSource, credentialOrigin and nothing else actor-shaped', () => {
    const runs = service();
    const run = runs.create({ projectId: 'p1', conversationId: 'c1' });
    (run as { actor?: RunActor }).actor = actor('user-a', KEY_A);
    (run as { actorUserId?: string }).actorUserId = 'user-a';
    (run as { credentialSource?: string }).credentialSource = 'hub';
    (run as { credentialOrigin?: Record<string, string> }).credentialOrigin = { ANTHROPIC_API_KEY: 'hub' };
    const body = runs.statusBody(run);
    expect(body.actorUserId).toBe('user-a');
    expect(body.credentialSource).toBe('hub');
    expect(body.credentialOrigin).toEqual({ ANTHROPIC_API_KEY: 'hub' });
    expect(body.actor).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain(KEY_A);
    const bare = runs.statusBody(runs.create({ projectId: 'p1', conversationId: 'c2' }));
    expect(bare.actorUserId).toBeNull();
    expect(bare.credentialSource).toBeNull();
    expect(bare.credentialOrigin).toBeNull();
  });

  it('prepareRestart preserves actor and actorUserId', () => {
    const runs = service();
    const run = runs.create({ projectId: 'p1', conversationId: 'c1' });
    const a = actor('user-a', KEY_A);
    (run as { actor?: RunActor }).actor = a;
    (run as { actorUserId?: string }).actorUserId = 'user-a';
    runs.finish(run, 'failed');
    expect(runs.prepareRestart(run)).toBe(run);
    expect((run as { actor?: RunActor }).actor).toBe(a);
    expect((run as { actorUserId?: string }).actorUserId).toBe('user-a');
  });

  it('hydrateDurableRun → actor === null, actorUserId restored', () => {
    const runs = service();
    const run = runs.create({ projectId: 'p1', conversationId: 'c1' });
    (run as { actor?: RunActor }).actor = actor('user-a', KEY_A);
    (run as { actorUserId?: string }).actorUserId = 'user-a';
    runs.finish(run, 'failed');
    runs.persistState(run);
    // A second service over the same log dir has no in-memory record and must
    // hydrate from state.json — the daemon-restart path.
    const hydrated = service(logDir).get(run.id)!;
    expect(hydrated).not.toBeNull();
    expect(hydrated.actor).toBeNull();
    expect(hydrated.actorUserId).toBe('user-a');
  });

  it('an actually hydrated A run refuses B or an absent actor before any start and accepts A with a rotated key', () => {
    const runs = service();
    const original = runs.create({ projectId: 'p1', conversationId: 'c1' });
    original.actor = actor('user-a', KEY_A);
    original.actorUserId = 'user-a';
    runs.finish(original, 'failed');
    runs.persistState(original);
    const restarted = service(logDir);
    const hydrated = restarted.get(original.id)! as unknown as TestRun;
    expect(hydrated.actor).toBeNull();
    const strict = harness({ requireActor: true });
    const child = vi.fn(async () => {});
    const before = readFileSync(original.statePath, 'utf8');
    expect(() => strict.service.start(hydrated, analytics, child, actor('user-b', KEY_B)))
      .toThrow(RunActorMismatchError);
    expect(() => harness().service.start(hydrated, analytics, child, null))
      .toThrow(RunActorMismatchError);
    expect(strict.install).not.toHaveBeenCalled();
    expect(strict.registry.start).not.toHaveBeenCalled();
    expect(child).not.toHaveBeenCalled();
    expect(hydrated.actor).toBeNull();
    expect(hydrated.actorUserId).toBe('user-a');
    expect(readFileSync(original.statePath, 'utf8')).toBe(before);
    strict.service.start(hydrated, analytics, child, actor('user-a', KEY_A2));
    expect(child).toHaveBeenCalledOnce();
    expect(hydrated.actor?.runtimeKey).toBe(KEY_A2);
    expect(hydrated.actorUserId).toBe('user-a');
    expect(readFileSync(original.statePath, 'utf8')).not.toContain(KEY_A2);
  });
});
