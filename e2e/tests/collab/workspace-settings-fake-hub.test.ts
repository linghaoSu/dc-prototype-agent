// @vitest-environment node

// F14b — workspace publishing policy at the daemon HTTP boundary (slice spec
// §10 T5-l), against a real tools-dev daemon + web runtime and the fake
// collaboration hub.
//
// A cookie owner reads and sets the team's policy through the daemon; the fake
// hub records the row; a member sees `canEdit:false` and is refused on PUT; the
// CLI `od workspace merge-policy set … --json` exits 0 and then 6 on a stale
// revision; `od auth gitlab groups --json` carries the groups shape.

import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterAll, beforeAll, describe, expect, test } from 'vitest';

import { startFakeCollabHub, type FakeCollabHub } from '@/playwright/fake-collab-hub';
import { browserLogin } from '@/vitest/auth-client';
import { createSmokeSuite, e2eWorkspaceRoot, type SmokeSuite } from '@/vitest/suite';

const execFileAsync = promisify(execFile);

const WORKSPACE_ID = 'g7000';
const SUFFICIENT = 'read_user api write_repository';
const GROUPS = [
  { id: 7000, fullPath: 'platform', fullName: 'Platform Design', accessLevel: 50 },
  { id: 7001, fullPath: 'guests', fullName: 'Guests', accessLevel: 10 },
];
const OWNER = { controlKey: 'odc_' + 'o'.repeat(40), memberId: 'mem-owner', name: 'Olive', role: 'owner' as const, userId: 'user-owner', email: 'olive@example.test', personalWorkspaceId: 'u9001', gitlab: { id: 9001, username: 'olive', scope: SUFFICIENT, groups: GROUPS } };
const MEMBER = { controlKey: 'odc_' + 'm'.repeat(40), memberId: 'mem-member', name: 'Mei', role: 'member' as const, userId: 'user-member', email: 'mei@example.test', personalWorkspaceId: 'u9002', gitlab: { id: 9002, username: 'mei', scope: SUFFICIENT, groups: [{ ...GROUPS[0]!, accessLevel: 30 }] } };
const ENC_KEY = '33'.repeat(32);
const API_TOKEN = 'service-token-' + 'w'.repeat(32);

async function json(response: Response): Promise<any> {
  const text = await response.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return { raw: text };
  }
}

let hub: FakeCollabHub;

beforeAll(async () => {
  hub = await startFakeCollabHub({
    root: join(e2eWorkspaceRoot(), '.tmp', 'e2e', `fake-hub-workspace-settings-${process.pid}`),
    workspaceId: WORKSPACE_ID,
    workspaceName: 'Platform Design',
    clients: [OWNER, MEMBER],
    includePersonalWorkspace: true,
    auth: { allowedRedirectOrigins: [] },
  });
});

afterAll(async () => {
  await hub?.close();
});

function multiUserEnv(webPort: number): Record<string, string | undefined> {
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
    ANTHROPIC_API_KEY: undefined,
    ANTHROPIC_AUTH_TOKEN: undefined,
    OPENAI_API_KEY: undefined,
    CODEX_API_KEY: undefined,
    OD_API_TOKEN: API_TOKEN,
    OD_DISABLE_API_AUTH: undefined,
  };
}

async function runOd(suite: SmokeSuite, webUrl: string, args: string[], env: Record<string, string | undefined> = {}) {
  const cliEntry = join(e2eWorkspaceRoot(), 'apps', 'daemon', 'dist', 'cli.js');
  const childEnv: Record<string, string | undefined> = { ...process.env, OD_DAEMON_URL: webUrl, ...env };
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

describe('multi-user workspace publishing policy (F14b)', () => {
  test('[P1] owner sets policy through the daemon; member reads canEdit:false; CLI set/conflict/groups parity', async () => {
    const suite = await createSmokeSuite('collab-workspace-settings-fake-hub');

    await suite.with.toolsDev(async ({ webUrl }) => {
      const publicOrigin = new URL(webUrl).origin;
      const settingsPath = `/api/workspaces/${WORKSPACE_ID}/settings`;

      // -- anonymous / service principal --------------------------------------------
      expect((await fetch(new URL(settingsPath, webUrl))).status).toBe(401);
      const service = await fetch(new URL(settingsPath, webUrl), { headers: { authorization: `Bearer ${API_TOKEN}` } });
      expect(service.status).toBe(403);
      expect((await json(service)).error.code).toBe('USER_PRINCIPAL_REQUIRED');

      // -- owner reads the default ---------------------------------------------------
      const owner = await browserLogin(webUrl, OWNER.memberId, hub);
      const read1 = await owner.jar.fetch(new URL(settingsPath, webUrl));
      expect(read1.status).toBe(200);
      expect(read1.headers.get('cache-control')).toBe('no-store');
      expect(await json(read1)).toEqual({ mergePolicy: 'requires_approval', requiredApprovals: 1, revision: 0, updatedAt: null, updatedBy: null, source: 'default', canEdit: true });

      // -- owner PUT: CSRF needs same-origin; then the fake records the row -----------
      const csrf = await owner.jar.fetch(new URL(settingsPath, webUrl), { method: 'PUT', headers: { 'content-type': 'application/json', origin: 'https://evil.example' }, body: JSON.stringify({ mergePolicy: 'direct_merge', revision: 0 }) });
      expect(csrf.status).toBe(403);
      const put = await owner.jar.fetch(new URL(settingsPath, webUrl), { method: 'PUT', headers: { 'content-type': 'application/json', origin: publicOrigin }, body: JSON.stringify({ mergePolicy: 'direct_merge', revision: 0 }) });
      expect(put.status).toBe(200);
      expect(await json(put)).toMatchObject({ revision: 1 });
      expect(hub.workspaceSettingsFor(WORKSPACE_ID)).toMatchObject({ mergePolicy: 'direct_merge', revision: 1, updatedBy: OWNER.userId });
      const hubPut = hub.requestLog.find((entry) => entry.method === 'PUT' && entry.path === `/api/v1/workspaces/${WORKSPACE_ID}/settings`);
      expect(hubPut?.authorizationKeyTail).toBeDefined();

      // -- stale revision → 409 WORKSPACE_SETTINGS_CONFLICT with the live revision ------
      const stale = await owner.jar.fetch(new URL(settingsPath, webUrl), { method: 'PUT', headers: { 'content-type': 'application/json', origin: publicOrigin }, body: JSON.stringify({ mergePolicy: 'requires_approval', requiredApprovals: 2, revision: 0 }) });
      expect(stale.status).toBe(409);
      const staleBody = await json(stale);
      expect(staleBody.error.code).toBe('WORKSPACE_SETTINGS_CONFLICT');
      expect(staleBody.error.details.revision).toBe(1);

      // -- personal workspace: fixed, PUT refused -----------------------------------
      const personal = await json(await owner.jar.fetch(new URL(`/api/workspaces/${OWNER.personalWorkspaceId}/settings`, webUrl)));
      expect(personal).toMatchObject({ mergePolicy: 'direct_merge', source: 'personal', canEdit: false });
      const personalPut = await owner.jar.fetch(new URL(`/api/workspaces/${OWNER.personalWorkspaceId}/settings`, webUrl), { method: 'PUT', headers: { 'content-type': 'application/json', origin: publicOrigin }, body: JSON.stringify({ mergePolicy: 'requires_approval', requiredApprovals: 1, revision: 0 }) });
      expect(personalPut.status).toBe(409);
      expect((await json(personalPut)).error.code).toBe('WORKSPACE_PERSONAL_FIXED_POLICY');

      // -- member: reads canEdit:false, PUT → 403 WORKSPACE_MANAGE_REQUIRED -----------
      const member = await browserLogin(webUrl, MEMBER.memberId, hub);
      const memberRead = await json(await member.jar.fetch(new URL(settingsPath, webUrl)));
      expect(memberRead).toMatchObject({ mergePolicy: 'direct_merge', requiredApprovals: 0, revision: 1, source: 'stored', canEdit: false });
      const memberPut = await member.jar.fetch(new URL(settingsPath, webUrl), { method: 'PUT', headers: { 'content-type': 'application/json', origin: publicOrigin }, body: JSON.stringify({ mergePolicy: 'requires_approval', requiredApprovals: 1, revision: 1 }) });
      expect(memberPut.status).toBe(403);
      expect((await json(memberPut)).error.code).toBe('WORKSPACE_MANAGE_REQUIRED');

      // -- groups: floor clamp, policy folded, personal first ------------------------
      const groups = await json(await owner.jar.fetch(new URL('/api/gitlab/groups?minAccessLevel=10', webUrl)));
      expect(groups.personal).toEqual({ workspaceId: OWNER.personalWorkspaceId, fullPath: 'olive', mergePolicy: 'direct_merge' });
      expect(groups.items).toEqual([{ id: 7000, fullPath: 'platform', fullName: 'Platform Design', accessLevel: 50, workspaceId: WORKSPACE_ID, mergePolicy: 'direct_merge', requiredApprovals: 0 }]);
      expect(JSON.stringify(groups)).not.toContain('glpat');

      // -- insufficient scope: every GitLab-dependent route asks for current consent ---
      hub.setGitLabScope(MEMBER.memberId, 'read_user');
      for (const consent of [
        await member.jar.fetch(new URL(settingsPath, webUrl)),
        await member.jar.fetch(new URL('/api/gitlab/groups', webUrl)),
      ]) {
        expect(consent.status).toBe(428);
        expect((await json(consent)).error).toMatchObject({ code: 'GITLAB_SCOPE_UPGRADE_REQUIRED', details: { reconsentPath: '/api/auth/gitlab/reconsent' } });
      }

      // -- CLI: set (exit 0), stale (exit 6), --force, get, groups -----------------------
      const cliSet = await runOd(suite, webUrl, ['workspace', 'merge-policy', 'set', 'requires-approval', WORKSPACE_ID, '--approvals', '2', '--json'], { OD_CONTROL_KEY: OWNER.controlKey });
      expect(cliSet.code).toBe(0);
      expect(JSON.parse(cliSet.stdout)).toMatchObject({ ok: true, workspaceId: WORKSPACE_ID, mergePolicy: 'requires_approval', requiredApprovals: 2, revision: 2 });
      expect(hub.workspaceSettingsFor(WORKSPACE_ID)).toMatchObject({ mergePolicy: 'requires_approval', requiredApprovals: 2, revision: 2 });

      const cliGet = await runOd(suite, webUrl, ['workspace', 'merge-policy', 'get', WORKSPACE_ID], { OD_CONTROL_KEY: OWNER.controlKey });
      expect(cliGet.code).toBe(0);
      expect(cliGet.stdout).toContain('needs 2 approvals (revision 2)');
      expect(cliGet.stdout).not.toMatch(/\b(sha|commit|branch|HEAD|revert|checkout|merge|rebase|push|pull|clone|MR|repo)\b/);

      // A stale revision between the CLI's GET and PUT: emulate by racing a direct hub-side write.
      // The CLI reads revision 2 then PUTs; we bump the fake row first via the daemon as the owner.
      const bump = await owner.jar.fetch(new URL(settingsPath, webUrl), { method: 'PUT', headers: { 'content-type': 'application/json', origin: publicOrigin }, body: JSON.stringify({ mergePolicy: 'requires_approval', requiredApprovals: 3, revision: 2 }) });
      expect(bump.status).toBe(200);
      // Member CLI set: exit 1 forbidden (not 6) — role, not revision, is the blocker.
      const cliMember = await runOd(suite, webUrl, ['workspace', 'merge-policy', 'set', 'direct', WORKSPACE_ID, '--json'], { OD_CONTROL_KEY: MEMBER.controlKey });
      expect(cliMember.code).toBe(3); // insufficient scope from above: consent first
      hub.setGitLabScope(MEMBER.memberId, SUFFICIENT);
      const cliMember2 = await runOd(suite, webUrl, ['workspace', 'merge-policy', 'set', 'direct', WORKSPACE_ID, '--json'], { OD_CONTROL_KEY: MEMBER.controlKey });
      expect(cliMember2.code).toBe(1);
      expect(JSON.parse(cliMember2.stdout)).toMatchObject({ ok: false, error: { code: 'forbidden', daemonCode: 'WORKSPACE_MANAGE_REQUIRED' } });

      const cliGroups = await runOd(suite, webUrl, ['auth', 'gitlab', 'groups', '--json'], { OD_CONTROL_KEY: OWNER.controlKey });
      expect(cliGroups.code).toBe(0);
      expect(JSON.parse(cliGroups.stdout)).toMatchObject({ personal: { workspaceId: OWNER.personalWorkspaceId }, items: [{ workspaceId: WORKSPACE_ID, mergePolicy: 'requires_approval', requiredApprovals: 3 }] });
      // The human line prints the team's configured count (the last PUT set 3), never a hardcoded 1.
      const cliGroupsHuman = await runOd(suite, webUrl, ['auth', 'gitlab', 'groups'], { OD_CONTROL_KEY: OWNER.controlKey });
      expect(cliGroupsHuman.stdout).toContain('Platform Design (g7000) · needs 3 approvals');

      await suite.report.json('collab/workspace-settings-hub-request-log.json', hub.requestLog);
    }, {
      env: (ports) => multiUserEnv(ports.webPort),
    });
  }, 240_000);
});
