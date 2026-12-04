// @vitest-environment node

// F10d — per-principal directory/selector isolation against a real tools-dev
// daemon + web runtime and the fake collaboration hub serving one directory per
// control key. Two hub users (A, B) share one team; each also has a personal
// workspace under the hub convention `u<userId>`. Every request goes through
// the web proxy the way a browser would.
//
// This spec also carries the multi-user cases the slice lists for
// collab/workspace-project-isolation.test.ts and collab/headerless-mutation.test.ts
// so those single-user oracles stay unedited (spec §8).

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterAll, beforeAll, describe, expect, test } from 'vitest';

import { startFakeCollabHub, type FakeCollabHub } from '@/playwright/fake-collab-hub';
import { browserLogin } from '@/vitest/auth-client';
import { multiUserDaemonEnv } from '@/vitest/multi-user-env';
import { createSmokeSuite, e2eWorkspaceRoot, type SmokeSuite } from '@/vitest/suite';

const execFileAsync = promisify(execFile);

const TEAM_ID = 'ws-multi-user-dir';
const A = {
  controlKey: 'odc_' + 'a'.repeat(40), memberId: 'mem-a', name: 'Ada', role: 'owner' as const,
  userId: 'user-a', email: 'ada@example.test', personalWorkspaceId: 'uuser-a', personalWorkspaceMemberId: 'pm-a',
};
const B = {
  controlKey: 'odc_' + 'b'.repeat(40), memberId: 'mem-b', name: 'Bob', role: 'member' as const,
  userId: 'user-b', email: 'bob@example.test', personalWorkspaceId: 'uuser-b', personalWorkspaceMemberId: 'pm-b',
};

type Pair = { workspaceId: string; workspaceMemberId: string };
const pairHeaders = (pair: Pair, extra: Record<string, string> = {}) => ({
  'x-od-workspace-id': pair.workspaceId,
  'x-od-workspace-member-id': pair.workspaceMemberId,
  ...extra,
});
const bearer = (key: string) => ({ authorization: `Bearer ${key}` });

async function json(response: Response): Promise<any> {
  const text = await response.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return { raw: text };
  }
}

async function call(webUrl: string, path: string, init: RequestInit & { headers?: Record<string, string> } = {}) {
  const response = await fetch(new URL(path, webUrl), {
    ...init,
    headers: { ...(init.body ? { 'content-type': 'application/json' } : {}), ...(init.headers ?? {}) },
    redirect: 'manual',
  });
  return { status: response.status, headers: response.headers, body: await json(response) };
}

async function runOd(suite: SmokeSuite, webUrl: string, args: string[], env: Record<string, string | undefined>) {
  const cliEntry = join(e2eWorkspaceRoot(), 'apps', 'daemon', 'dist', 'cli.js');
  const childEnv: Record<string, string | undefined> = { ...process.env, OD_DAEMON_URL: webUrl };
  delete childEnv.OD_CONTROL_KEY;
  delete childEnv.OD_CONTROL_KEY_FILE;
  delete childEnv.OD_AUTH_PROFILE;
  for (const [k, v] of Object.entries(env)) if (v !== undefined) childEnv[k] = v;
  try {
    const result = await execFileAsync(process.execPath, [cliEntry, ...args], { cwd: e2eWorkspaceRoot(), env: childEnv as NodeJS.ProcessEnv });
    return { code: 0, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  } catch (error: unknown) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof failed.code === 'number' ? failed.code : 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
  }
}

let hub: FakeCollabHub;

beforeAll(async () => {
  hub = await startFakeCollabHub({
    root: join(e2eWorkspaceRoot(), '.tmp', 'e2e', `fake-hub-multi-user-dir-${process.pid}`),
    workspaceId: TEAM_ID,
    workspaceName: 'Multi-user team',
    clients: [A, B],
    includePersonalWorkspace: true,
    auth: { allowedRedirectOrigins: [] },
  });
});

afterAll(async () => {
  await hub?.close();
});

const directoryCalls = (entries: FakeCollabHub['requestLog']) => entries.filter((e) => e.path === '/api/v1/workspaces');

describe('multi-user per-principal directory isolation (F10d)', () => {
  test('[P0] directory reads carry the presenting key only; selectors, pins, artifacts, and denials are per principal', async () => {
    const suite = await createSmokeSuite('auth-multi-user-directory-isolation');

    await suite.with.toolsDev(async ({ webUrl }) => {
      const publicOrigin = new URL(webUrl).origin;

      // -- startup made no hub directory call ------------------------------------
      expect(directoryCalls(hub.requestLog)).toEqual([]);
      const mark = hub.requestLog.length;

      // -- A (cookie) and B (bearer) read their directories ------------------------
      const a = await browserLogin(webUrl, A.memberId, hub);
      const aKeyTail = hub.keysIssued().at(-1)!.controlKey.slice(-4);
      const dirA = await a.jar.fetch(new URL('/api/workspace/directory', webUrl));
      expect(dirA.status).toBe(200);
      const dirAbody = await json(dirA);
      expect(dirAbody.items.map((i: Pair) => i.workspaceId).sort()).toEqual([TEAM_ID, A.personalWorkspaceId].sort());
      expect(dirAbody.activeWorkspaceId).toBe(A.personalWorkspaceId);

      const dirB = await call(webUrl, '/api/workspace/directory', { headers: bearer(B.controlKey) });
      expect(dirB.status).toBe(200);
      expect(dirB.body.items.map((i: Pair) => i.workspaceId).sort()).toEqual([TEAM_ID, B.personalWorkspaceId].sort());

      for (const entry of directoryCalls(hub.requestsSince(mark))) {
        expect(entry.authorizationKeyTail).not.toBeNull();
        if (entry.memberId === A.memberId) expect(entry.authorizationKeyTail).toBe(aKeyTail);
        if (entry.memberId === B.memberId) expect(entry.authorizationKeyTail).toBe(B.controlKey.slice(-4));
      }
      expect(directoryCalls(hub.requestsSince(mark)).some((e) => e.memberId === A.memberId)).toBe(true);
      expect(directoryCalls(hub.requestsSince(mark)).some((e) => e.memberId === B.memberId)).toBe(true);

      // -- headerless create binds to the personal workspace (I-D) -----------------
      const projectA = randomUUID();
      const created = await a.jar.fetch(new URL('/api/projects', webUrl), {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: publicOrigin },
        body: JSON.stringify({ id: projectA, name: 'A personal', metadata: { kind: 'prototype' } }),
      });
      expect(created.status).toBe(200);
      const scopeA = await json(await a.jar.fetch(new URL(`/api/projects/${projectA}/workspace-scope`, webUrl)));
      expect(scopeA.scope).toMatchObject({ workspaceId: A.personalWorkspaceId });

      // -- B with A's pair, B with a team pair it does not hold, B headerless -------
      const teamPairA = { workspaceId: TEAM_ID, workspaceMemberId: A.memberId };
      const teamPairB = { workspaceId: TEAM_ID, workspaceMemberId: B.memberId };
      const personalPairA = { workspaceId: A.personalWorkspaceId, workspaceMemberId: A.personalWorkspaceMemberId };
      const renameAsB = (headers: Record<string, string>) => call(webUrl, `/api/projects/${projectA}`, {
        method: 'PATCH', headers: { ...bearer(B.controlKey), ...headers }, body: JSON.stringify({ name: 'stolen' }),
      });
      const withAPair = await renameAsB(pairHeaders(personalPairA));
      expect(withAPair.status).toBe(403);
      expect(withAPair.body.error.code).toBe('WORKSPACE_ACCESS_DENIED');
      const withATeamPair = await renameAsB(pairHeaders(teamPairA));
      expect(withATeamPair.status).toBe(403);
      expect(withATeamPair.body.error.code).toBe('WORKSPACE_ACCESS_DENIED');
      const headerless = await renameAsB({});
      expect(headerless.status).toBe(403);
      expect(headerless.body.error.code).toBe('WORKSPACE_PROJECT_PERMISSION_DENIED');
      // B's own team pair is accepted by the selector (the project is A's, so
      // the project gate still denies — but with the project code, not the
      // selector code).
      const ownTeamPair = await renameAsB(pairHeaders(teamPairB));
      expect(ownTeamPair.status).toBe(403);
      expect(ownTeamPair.body.error.code).toBe('WORKSPACE_PROJECT_PERMISSION_DENIED');
      const ownTeamRead = await call(webUrl, '/api/workspace/context', { headers: { ...bearer(B.controlKey), ...pairHeaders(teamPairB) } });
      expect(ownTeamRead.status).toBe(200);
      expect(ownTeamRead.body.context).toMatchObject({ workspaceId: TEAM_ID, workspaceMemberId: B.memberId, workspaceType: 'team' });
      // Query pair as a navigation scope: foreign → 403.
      const queryForeign = await call(webUrl, `/api/projects/${projectA}/events?workspaceId=${TEAM_ID}&workspaceMemberId=${A.memberId}`, { headers: bearer(B.controlKey) });
      expect(queryForeign.status).toBe(403);
      // Still A's project, untouched.
      const stillA = await json(await a.jar.fetch(new URL(`/api/projects/${projectA}`, webUrl)));
      expect(stillA.name ?? stillA.project?.name).toBe('A personal');
      const readAsB = await call(webUrl, `/api/projects/${projectA}`, { headers: bearer(B.controlKey) });
      expect([403, 404]).toContain(readAsB.status);

      // -- the legacy unbound list is empty for everyone ---------------------------
      expect((await call(webUrl, '/api/projects', { headers: bearer(B.controlKey) })).body).toEqual({ projects: [] });

      // -- headerless duplicate as B binds to uB; A cannot duplicate B's ------------
      const projectB = randomUUID();
      expect((await call(webUrl, '/api/projects', {
        method: 'POST', headers: bearer(B.controlKey),
        body: JSON.stringify({ id: projectB, name: 'B personal', metadata: { kind: 'prototype' } }),
      })).status).toBe(200);
      const dup = await call(webUrl, `/api/projects/${projectB}/duplicate`, {
        method: 'POST', headers: bearer(B.controlKey), body: JSON.stringify({ name: 'B duplicate' }),
      });
      expect(dup.status).toBe(200);
      const dupId = dup.body.project?.id ?? dup.body.id;
      expect(typeof dupId).toBe('string');
      const dupScope = await call(webUrl, `/api/projects/${dupId}/workspace-scope`, { headers: bearer(B.controlKey) });
      expect(dupScope.body.scope).toMatchObject({ workspaceId: B.personalWorkspaceId });
      const aDupB = await a.jar.fetch(new URL(`/api/projects/${projectB}/duplicate`, webUrl), {
        method: 'POST', headers: { 'content-type': 'application/json', origin: publicOrigin }, body: JSON.stringify({ name: 'A steals' }),
      });
      expect([403, 404]).toContain(aDupB.status);

      // -- client-asserted workspace type is overwritten from the directory ---------
      const spoofed = await call(webUrl, '/api/workspace/context', {
        headers: { ...bearer(B.controlKey), ...pairHeaders({ workspaceId: B.personalWorkspaceId, workspaceMemberId: B.personalWorkspaceMemberId }, { 'x-od-workspace-type': 'team', 'x-od-workspace-role': 'owner' }) },
      });
      expect(spoofed.status).toBe(200);
      expect(spoofed.body.context.workspaceType).toBe('personal');

      // -- active pin is per principal; refreshAfterMutation uses A's key only -------
      const beforePin = hub.requestLog.length;
      const bTailsBefore = directoryCalls(hub.requestLog).filter((e) => e.memberId === B.memberId).length;
      const pin = await a.jar.fetch(new URL('/api/workspace/active', webUrl), {
        method: 'PUT', headers: { 'content-type': 'application/json', origin: publicOrigin },
        body: JSON.stringify(teamPairA),
      });
      expect(pin.status).toBe(200);
      const follow = await json(await a.jar.fetch(new URL('/api/workspace/directory', webUrl)));
      expect(follow.activeWorkspaceId).toBe(TEAM_ID);
      for (const entry of directoryCalls(hub.requestsSince(beforePin))) {
        expect(entry.authorizationKeyTail).toBe(aKeyTail);
      }
      expect(directoryCalls(hub.requestLog).filter((e) => e.memberId === B.memberId).length).toBe(bTailsBefore);
      const bDir = await call(webUrl, '/api/workspace/directory', { headers: bearer(B.controlKey) });
      expect(bDir.body.activeWorkspaceId).toBe(B.personalWorkspaceId);

      // -- PUT /api/workspace/context is refused ----------------------------------
      const putContext = await call(webUrl, '/api/workspace/context', {
        method: 'PUT', headers: bearer(B.controlKey), body: JSON.stringify({ workspaceId: TEAM_ID }),
      });
      expect(putContext.status).toBe(403);
      expect(putContext.body.error.code).toBe('NOT_AVAILABLE_IN_MULTI_USER');

      // -- /artifacts is per tenant; /frames is anonymous --------------------------
      const saved = await a.jar.fetch(new URL('/api/artifacts/save', webUrl), {
        method: 'POST', headers: { 'content-type': 'application/json', origin: publicOrigin },
        body: JSON.stringify({ title: 'deck', html: '<!doctype html><h1>A</h1>' }),
      });
      expect(saved.status).toBe(200);
      const { url: artifactUrl } = await json(saved);
      expect(artifactUrl).toMatch(new RegExp(`^/artifacts/users/${A.userId}/`));
      expect((await a.jar.fetch(new URL(artifactUrl, webUrl))).status).toBe(200);
      expect((await call(webUrl, artifactUrl, { headers: bearer(B.controlKey) })).status).toBe(404);
      expect((await call(webUrl, artifactUrl)).status).toBe(401);
      expect((await call(webUrl, '/frames/iphone-15-pro.html')).status).not.toBe(401);

      // -- B removed from the team: B's team pair is denied, A's is not -------------
      hub.removeMember(B.memberId);
      // A mutation re-verifies against a FRESH directory read on B's partition,
      // so the removal is visible immediately even while B's display lease is warm.
      const bTeamMutation = await call(webUrl, `/api/projects/${projectB}`, {
        method: 'PATCH', headers: { ...bearer(B.controlKey), ...pairHeaders(teamPairB) }, body: JSON.stringify({ name: 'after removal' }),
      });
      expect(bTeamMutation.status).toBe(403);
      // The lease-backed selector path converges once B's 15 s display lease
      // expires (the hub emits no directory event for a removal on this fake).
      const deadline = Date.now() + 25_000;
      let bTeamStatus = 200;
      while (Date.now() < deadline) {
        bTeamStatus = (await call(webUrl, '/api/workspace/context', { headers: { ...bearer(B.controlKey), ...pairHeaders(teamPairB) } })).status;
        if (bTeamStatus === 403) break;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      expect(bTeamStatus).toBe(403);
      const aTeam = await a.jar.fetch(new URL('/api/workspace/context', webUrl), { headers: pairHeaders(teamPairA) });
      expect(aTeam.status).toBe(200);

      // -- `od project create` with B's bearer binds to uB --------------------------
      const cliCreate = await runOd(suite, webUrl, ['project', 'create', 'CLI B', '--json'], { OD_CONTROL_KEY: B.controlKey });
      expect(cliCreate.code, cliCreate.stderr).toBe(0);
      const cliProject = JSON.parse(cliCreate.stdout);
      const cliId = cliProject.project?.id ?? cliProject.id;
      expect(typeof cliId).toBe('string');
      const cliScope = await call(webUrl, `/api/projects/${cliId}/workspace-scope`, { headers: bearer(B.controlKey) });
      expect(cliScope.body.scope).toMatchObject({ workspaceId: B.personalWorkspaceId });

      // -- no directory call ever went out without a key -----------------------------
      for (const entry of directoryCalls(hub.requestLog)) expect(entry.authorizationKeyTail).not.toBeNull();

      await suite.report.json('multi-user-directory/hub-request-log.json', hub.requestLog);
    }, {
      env: (ports) => multiUserDaemonEnv(hub, ports.webPort),
    });
  }, 300_000);
});
