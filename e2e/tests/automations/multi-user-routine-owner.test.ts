// @vitest-environment node

// F13b — routine (Automation) owner binding on a multi-user daemon, against a
// real tools-dev daemon + web runtime, the fake collaboration hub, browser
// logins for two members, and the `claude` mock CLI with
// OD_MOCKS_ENV_DUMP_DIR so each scheduled fire proves WHOSE key it spent.
//
// Scheduled slots are driven by the test-only `OD_ROUTINES_TEST_FIRE_INTERVAL_MS`
// knob (honoured only when NODE_ENV=test / VITEST=true or the repository
// mocks/bin overlay is on the daemon PATH — this suite prepends it), so E1/E3/E4 observe REAL
// scheduler fires: owner actor, `owner_signed_out` skips, and the
// RUNTIME_KEY_REJECTED self-heal.

import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, test } from 'vitest';

import { startFakeCollabHub, type FakeCollabHub } from '@/playwright/fake-collab-hub';
import { browserLogin } from '@/vitest/auth-client';
import { createSmokeSuite, e2eWorkspaceRoot } from '@/vitest/suite';

const WORKSPACE_ID = 'ws-routine-owner';
const MEMBER_A = { controlKey: 'odc_' + 'c'.repeat(40), memberId: 'mem-a', name: 'Ada', role: 'owner' as const, userId: 'user-a', email: 'ada@example.test' };
const MEMBER_B = { controlKey: 'odc_' + 'd'.repeat(40), memberId: 'mem-b', name: 'Bob', role: 'member' as const, userId: 'user-b', email: 'bob@example.test' };
const ENC_KEY = '33'.repeat(32);
const SK_A = 'sk-A-hub-value-owner-0001';
const SK_B = 'sk-B-hub-value-owner-0002';
// A tool-free succeeded claude trace (mocks/manifest.json).
const TRACE_OK = '35671ee2';
const FIRE_MS = 2_000;

type EnvDump = { agent: string; pid: number; env: Record<string, string>; argv: string[] };

async function json(response: Response): Promise<any> {
  const text = await response.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return { raw: text };
  }
}

/** Env dumps of RUN children only (detection probes carry no --input-format). */
async function readDumps(dir: string): Promise<EnvDump[]> {
  let names: string[] = [];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const all = await Promise.all(names.filter((n) => n.endsWith('.json')).sort().map(async (n) => JSON.parse(await readFile(join(dir, n), 'utf8')) as EnvDump));
  return all.filter((d) => d.agent === 'claude' && d.argv.includes('--input-format'));
}

async function resetDumps(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
}

async function waitFor<T>(label: string, probe: () => Promise<T | null | undefined | false>, timeoutMs = 30_000, stepMs = 250): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    last = await probe();
    if (last) return last as T;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`timed out waiting for ${label}`);
}

let hub: FakeCollabHub;

beforeAll(async () => {
  hub = await startFakeCollabHub({
    root: join(e2eWorkspaceRoot(), '.tmp', 'e2e', `fake-hub-routine-owner-${process.pid}`),
    workspaceId: WORKSPACE_ID,
    workspaceName: 'Routine owner workspace',
    clients: [MEMBER_A, MEMBER_B],
    includePersonalWorkspace: true,
    auth: { allowedRedirectOrigins: [] },
  });
});

afterAll(async () => {
  await hub?.close();
});

function daemonEnv(webPort: number, dumpDir: string, extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  const webOrigin = `http://127.0.0.1:${webPort}`;
  hub.allowRedirectOrigin(webOrigin);
  return {
    OD_MULTI_USER: '1',
    OD_HUB_URL: hub.url,
    OD_PUBLIC_ORIGIN: webOrigin,
    OD_ALLOWED_ORIGINS: webOrigin,
    OD_SESSION_ENC_KEY: ENC_KEY,
    OD_MULTI_USER_ALLOW_SHARED_PROCESS: '1',
    OD_PRINCIPAL_CACHE_MS: '1000',
    OD_ROUTINES_TEST_FIRE_INTERVAL_MS: String(FIRE_MS),
    PATH: `${join(e2eWorkspaceRoot(), 'mocks', 'bin')}:${process.env.PATH ?? ''}`,
    OD_MOCKS_TRACE: TRACE_OK,
    OD_MOCKS_NO_DELAY: '1',
    OD_MOCKS_ENV_DUMP_DIR: dumpDir,
    ANTHROPIC_API_KEY: undefined,
    ANTHROPIC_AUTH_TOKEN: undefined,
    OPENAI_API_KEY: undefined,
    CODEX_API_KEY: undefined,
    OD_WORKSPACE_CONTEXT_SOURCE: undefined,
    OD_API_TOKEN: undefined,
    OD_DISABLE_API_AUTH: undefined,
    ...extra,
  };
}

const routineBody = (name: string) => ({
  name,
  prompt: `Routine ${name}: summarize.`,
  schedule: { kind: 'daily', time: '23:59', timezone: 'UTC' },
  target: { mode: 'create_each_run' },
  agentId: 'claude',
  enabled: true,
});

describe('multi-user routine owner binding (F13b)', () => {
  test('[E1-E4] owner actor per fire, owner-only mutation + claim, sign-out skip, key-rejected self-heal', async () => {
    const suite = await createSmokeSuite('automations-multi-user-routine-owner');
    const dumpDir = join(suite.scratchDir, 'env-dumps');
    await mkdir(dumpDir, { recursive: true });

    await suite.with.toolsDev(async ({ webUrl, logs }) => {
      const publicOrigin = new URL(webUrl).origin;
      const a = await browserLogin(webUrl, MEMBER_A.memberId, hub);
      const b = await browserLogin(webUrl, MEMBER_B.memberId, hub);
      const sameOrigin = { origin: publicOrigin, 'content-type': 'application/json' };
      hub.setSecret(MEMBER_A.memberId, 'ANTHROPIC_API_KEY', SK_A);
      hub.setSecret(MEMBER_B.memberId, 'ANTHROPIC_API_KEY', SK_B);

      const putConfig = await a.jar.fetch(new URL('/api/app-config', webUrl), {
        method: 'PUT',
        headers: sameOrigin,
        body: JSON.stringify({ onboardingCompleted: true, telemetry: { artifactManifest: true, content: false, metrics: false } }),
      });
      expect(putConfig.status, await putConfig.clone().text()).toBe(200);

      // --- E1: A creates → owner A, present; the first scheduled fire spends SK_A only.
      const created = await a.jar.fetch(new URL('/api/routines', webUrl), { method: 'POST', headers: sameOrigin, body: JSON.stringify(routineBody('A digest')) });
      expect(created.status, await created.clone().text()).toBe(201);
      const routine = (await json(created)).routine as { id: string; owner: { hubUserId: string }; ownerState: string };
      expect(routine.owner.hubUserId).toBe(MEMBER_A.userId);
      expect(routine.ownerState).toBe('present');
      const routineUrl = new URL(`/api/routines/${routine.id}`, webUrl);

      const firstRun = await waitFor('first scheduled run to finish', async () => {
        const body = await json(await a.jar.fetch(new URL(`/api/routines/${routine.id}/runs`, webUrl)));
        const done = (body?.runs ?? []).find((r: any) => r.trigger === 'scheduled' && (r.status === 'succeeded' || r.status === 'failed'));
        return done ?? null;
      }, 60_000);
      expect(firstRun.status, JSON.stringify(firstRun)).toBe('succeeded');
      expect(firstRun.actorUserId).toBe(MEMBER_A.userId);
      const dumps1 = await readDumps(dumpDir);
      expect(dumps1.length).toBeGreaterThanOrEqual(1);
      expect(dumps1.every((d) => d.env.ANTHROPIC_API_KEY === SK_A)).toBe(true);
      expect(JSON.stringify(dumps1)).not.toContain(SK_B);
      const revealsA = hub.revealsFor(MEMBER_A.memberId);
      expect(revealsA.length).toBeGreaterThanOrEqual(1);
      expect(revealsA.every((r) => r.purpose?.kind === 'routine')).toBe(true);
      // Skip state is clean after a healthy fire.
      expect((await json(await a.jar.fetch(routineUrl))).routine.lastSkip).toBeNull();

      // --- E2: B may read but not run/edit; B claims → owner B; next fire spends SK_B.
      const readB = await b.jar.fetch(routineUrl);
      expect(readB.status).toBe(200);
      const runB = await b.jar.fetch(new URL(`/api/routines/${routine.id}/run`, webUrl), { method: 'POST', headers: sameOrigin });
      expect(runB.status).toBe(403);
      expect((await json(runB)).error.code).toBe('ROUTINE_NOT_OWNER');
      const patchB = await b.jar.fetch(routineUrl, { method: 'PATCH', headers: sameOrigin, body: JSON.stringify({ name: 'B edit' }) });
      expect(patchB.status).toBe(403);
      expect((await json(patchB)).error.code).toBe('ROUTINE_NOT_OWNER');
      const ownerBody = await a.jar.fetch(routineUrl, { method: 'PATCH', headers: sameOrigin, body: JSON.stringify({ owner: { hubUserId: MEMBER_B.userId } }) });
      expect(ownerBody.status).toBe(400);

      await resetDumps(dumpDir);
      const claimB = await b.jar.fetch(new URL(`/api/routines/${routine.id}/claim`, webUrl), { method: 'POST', headers: sameOrigin, body: '{}' });
      expect(claimB.status, await claimB.clone().text()).toBe(200);
      const claimed = await json(claimB);
      expect(claimed.routine.owner.hubUserId).toBe(MEMBER_B.userId);
      expect(claimed.routine.ownerState).toBe('present');
      expect(claimed.warnings).toBeUndefined();
      const dumpsB = await waitFor('a fire with SK_B', async () => {
        const dumps = await readDumps(dumpDir);
        return dumps.some((d) => d.env.ANTHROPIC_API_KEY === SK_B) ? dumps : null;
      }, 60_000);
      // A slot that was already in flight when B claimed may still have spent
      // SK_A (D-6: live runs are not killed); every fire from the first SK_B
      // one on must be B's.
      const firstB = dumpsB.findIndex((d) => d.env.ANTHROPIC_API_KEY === SK_B);
      expect(dumpsB.slice(firstB).every((d) => d.env.ANTHROPIC_API_KEY === SK_B)).toBe(true);
      await new Promise((r) => setTimeout(r, FIRE_MS + 500));
      const dumpsB2 = await readDumps(dumpDir);
      expect(dumpsB2.slice(firstB).every((d) => d.env.ANTHROPIC_API_KEY === SK_B)).toBe(true);
      const runsAfterClaim = (await json(await b.jar.fetch(new URL(`/api/routines/${routine.id}/runs`, webUrl)))).runs as any[];
      expect(runsAfterClaim.some((r: any) => r.actorUserId === MEMBER_B.userId)).toBe(true);
      // A is now a stranger: 403.
      const runA = await a.jar.fetch(new URL(`/api/routines/${routine.id}/run`, webUrl), { method: 'POST', headers: sameOrigin });
      expect(runA.status).toBe(403);

      // --- E3: B logs out → signed_out immediately; the next slot skips, no new run row; log line present.
      // Pause via B before logout is NOT done — the routine must keep firing to prove the skip.
      const logout = await b.jar.fetch(new URL('/api/auth/logout', webUrl), { method: 'POST', headers: { origin: publicOrigin } });
      expect(logout.status).toBe(200);
      const afterLogout = await json(await a.jar.fetch(routineUrl));
      expect(afterLogout.routine.ownerState).toBe('signed_out');
      const skipped = await waitFor('owner_signed_out skip', async () => {
        const body = await json(await a.jar.fetch(routineUrl));
        return body.routine.lastSkip?.reason === 'owner_signed_out' ? body.routine : null;
      }, 30_000);
      expect(typeof skipped.lastSkip.slotAt).toBe('number');
      // Deterministic "no new run rows" check: a slot that fired in the window
      // between our last read and the logout may legitimately have inserted a
      // run, so a count sampled BEFORE the logout races the FIRE_MS cadence.
      // Instead, sample once the gate is provably skipping (the first skip is
      // persisted), then wait until a SECOND skip is recorded — a whole slot
      // later — and require the run list to be unchanged across that slot.
      const listRuns = async () => (await json(await a.jar.fetch(new URL(`/api/routines/${routine.id}/runs`, webUrl)))).runs as any[];
      const runsAtFirstSkip = await listRuns();
      const secondSkip = await waitFor('a second owner_signed_out skip', async () => {
        const body = await json(await a.jar.fetch(routineUrl));
        const skip = body.routine.lastSkip;
        return skip?.reason === 'owner_signed_out' && skip.slotAt > skipped.lastSkip.slotAt ? skip : null;
      }, 30_000);
      expect(secondSkip.slotAt).toBeGreaterThan(skipped.lastSkip.slotAt);
      const runsAtSecondSkip = await listRuns();
      expect(runsAtSecondSkip.map((r: any) => r.id).sort()).toEqual(runsAtFirstSkip.map((r: any) => r.id).sort());
      // And no run at all started at or after the first skip was recorded.
      expect(runsAtSecondSkip.filter((r: any) => r.startedAt >= skipped.lastSkip.at)).toEqual([]);
      const daemonLog = Object.values(await logs()).flatMap((entry) => entry.lines).join('\n');
      expect(daemonLog).toContain('routine_skipped_owner_signed_out');
      expect(daemonLog).not.toContain(SK_B);
      // B logs back in → the next slot runs and clears the skip.
      const b2 = await browserLogin(webUrl, MEMBER_B.memberId, hub);
      await waitFor('skip cleared after re-login', async () => {
        const body = await json(await b2.jar.fetch(routineUrl));
        return body.routine.lastSkip === null && body.routine.ownerState === 'present' ? body : null;
      }, 30_000);

      // --- E4: hub revokes B's runtime key while the local session is live →
      // one failed RUNTIME_KEY_REJECTED slot, then a clean owner_signed_out skip (self-heal).
      const issued = hub.keysIssued().filter((k) => k.memberId === MEMBER_B.memberId);
      for (const k of issued) hub.revokeKey(k.runtimeKey);
      const rejected = await waitFor('RUNTIME_KEY_REJECTED run', async () => {
        const body = await json(await a.jar.fetch(new URL(`/api/routines/${routine.id}/runs`, webUrl)));
        return (body?.runs ?? []).find((r: any) => r.errorCode === 'RUNTIME_KEY_REJECTED') ?? null;
      }, 60_000);
      expect(rejected.status).toBe('failed');
      const healed = await waitFor('self-heal skip', async () => {
        const body = await json(await a.jar.fetch(routineUrl));
        return body.routine.lastSkip?.reason === 'owner_signed_out' && body.routine.ownerState === 'signed_out' ? body.routine : null;
      }, 30_000);
      expect(healed.owner.hubUserId).toBe(MEMBER_B.userId);
      const logAfterHeal = Object.values(await logs()).flatMap((entry) => entry.lines).join('\n');
      expect(logAfterHeal).toContain('routine_owner_key_rejected');

      await suite.report.json('multi-user-routine-owner/hub-request-log.json', hub.requestLog);
    }, {
      env: (ports) => daemonEnv(ports.webPort, dumpDir),
    });
  }, 420_000);

  test('[E5] legacy row: absent → no_owner skip → 409 on run → claim runs; local daemon: not_applicable, claim 409', async () => {
    // The data dir must survive the first (successful) tools-dev cycle —
    // `finalize` wipes scratch on success — so it lives under the report root.
    const sharedRoot = join(e2eWorkspaceRoot(), '.tmp', 'e2e', `routine-owner-legacy-${process.pid}-${Date.now()}`);
    const suite = await createSmokeSuite('automations-routine-owner-legacy-local', { dataDir: join(sharedRoot, 'data') });
    const dumpDir = join(sharedRoot, 'env-dumps');
    await mkdir(dumpDir, { recursive: true });
    let legacyId = '';

    // Phase 1 — a single-user daemon on the SAME data dir creates the routine
    // (owner NULL) and proves local mode is untouched.
    await suite.with.toolsDev(async ({ webUrl }) => {
      const created = await fetch(new URL('/api/routines', webUrl), {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(routineBody('Legacy')),
      });
      expect(created.status, await created.clone().text()).toBe(201);
      const routine = (await json(created)).routine;
      legacyId = routine.id;
      expect(routine.owner).toBeNull();
      expect(routine.ownerState).toBe('not_applicable');
      expect(routine.lastSkip).toBeNull();
      const claim = await fetch(new URL(`/api/routines/${legacyId}/claim`, webUrl), { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      expect(claim.status).toBe(409);
      expect((await json(claim)).error.code).toBe('NOT_AVAILABLE_IN_LOCAL_MODE');
      // Local run accepted (no owner gate).
      const run = await fetch(new URL(`/api/routines/${legacyId}/run`, webUrl), { method: 'POST' });
      expect(run.status, await run.clone().text()).toBe(202);
    }, {
      env: () => ({
        PATH: `${join(e2eWorkspaceRoot(), 'mocks', 'bin')}:${process.env.PATH ?? ''}`,
        OD_MOCKS_TRACE: TRACE_OK,
        OD_MOCKS_NO_DELAY: '1',
        OD_MOCKS_ENV_DUMP_DIR: dumpDir,
        ANTHROPIC_API_KEY: 'sk-local-0001',
      }),
    });

    // Phase 2 — the same data dir under OD_MULTI_USER: the row is legacy.
    await suite.with.toolsDev(async ({ webUrl }) => {
      const publicOrigin = new URL(webUrl).origin;
      const a = await browserLogin(webUrl, MEMBER_A.memberId, hub);
      const sameOrigin = { origin: publicOrigin, 'content-type': 'application/json' };
      hub.setSecret(MEMBER_A.memberId, 'ANTHROPIC_API_KEY', SK_A);
      const routineUrl = new URL(`/api/routines/${legacyId}`, webUrl);

      const readRes = await a.jar.fetch(routineUrl);
      const read = await json(readRes);
      expect(readRes.status, JSON.stringify(read)).toBe(200);
      expect(read.routine.owner).toBeNull();
      expect(read.routine.ownerState).toBe('absent');

      const run = await a.jar.fetch(new URL(`/api/routines/${legacyId}/run`, webUrl), { method: 'POST', headers: sameOrigin });
      expect(run.status).toBe(409);
      expect((await json(run)).error.code).toBe('ROUTINE_NO_OWNER');
      const patch = await a.jar.fetch(routineUrl, { method: 'PATCH', headers: sameOrigin, body: JSON.stringify({ name: 'x' }) });
      expect(patch.status).toBe(409);

      // The enabled legacy row's scheduled slot is a no_owner skip, not a run.
      const runsBefore = ((await json(await a.jar.fetch(new URL(`/api/routines/${legacyId}/runs`, webUrl)))).runs as any[]).filter((r) => r.trigger === 'scheduled').length;
      const skipped = await waitFor('no_owner skip', async () => {
        const body = await json(await a.jar.fetch(routineUrl));
        return body.routine.lastSkip?.reason === 'no_owner' ? body.routine : null;
      }, 30_000);
      expect(skipped.ownerState).toBe('absent');
      const runsAfter = ((await json(await a.jar.fetch(new URL(`/api/routines/${legacyId}/runs`, webUrl)))).runs as any[]).filter((r) => r.trigger === 'scheduled').length;
      expect(runsAfter).toBe(runsBefore);

      // Claim → owner A, skip cleared, and the next slot runs with A's key.
      const claim = await a.jar.fetch(new URL(`/api/routines/${legacyId}/claim`, webUrl), { method: 'POST', headers: sameOrigin, body: '{}' });
      expect(claim.status, await claim.clone().text()).toBe(200);
      const claimed = await json(claim);
      expect(claimed.routine.owner.hubUserId).toBe(MEMBER_A.userId);
      expect(claimed.routine.ownerState).toBe('present');
      expect(claimed.routine.lastSkip).toBeNull();
      const ran = await waitFor('legacy routine runs after claim', async () => {
        const body = await json(await a.jar.fetch(new URL(`/api/routines/${legacyId}/runs`, webUrl)));
        return (body?.runs ?? []).find((r: any) => r.trigger === 'scheduled' && r.status === 'succeeded') ?? null;
      }, 60_000);
      expect(ran.actorUserId).toBe(MEMBER_A.userId);
    }, {
      env: (ports) => daemonEnv(ports.webPort, dumpDir),
    });
    await rm(sharedRoot, { recursive: true, force: true });
  }, 420_000);
});
