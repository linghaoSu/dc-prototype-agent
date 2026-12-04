// @vitest-environment node

// F14d E-1 (scaffold) — against a real daemon + fake hub + fake GitLab:
// U (group Maintainer) creates a project in the group through the production
// `POST /api/projects` gitlab mode → the machine runs verify_access →
// create_repo → bootstrap → protect → own_line → probe_pages → `ready`; the
// fake GitLab holds the project with `main` protected (push level 0), the
// bootstrap commit carrying the F13e dotfiles + `.gitlab-ci.yml`, and U's own
// line `od/<id>-<user>/main`; the clone lives under `users/U/` only.
// V (group Developer): the picker (`/api/gitlab/groups?minAccessLevel=40`)
// lists no group, and a create in the group settles `failed{verify_access,
// GITLAB_MAINTAINER_REQUIRED}` with zero `POST /api/v4/projects` and nothing
// under `users/V/clones`. Every GitLab request rides the requester's token.

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, test } from 'vitest';

import { startFakeGitLab, type FakeGitLab } from '@/collab-hub-core/fake-gitlab';
import { startFakeCollabHub, type FakeCollabHub } from '@/playwright/fake-collab-hub';
import { browserLogin } from '@/vitest/auth-client';
import { fakeHubTokenResolver, scaffoldProject } from '@/vitest/gitlab';
import { multiUserDaemonEnv } from '@/vitest/multi-user-env';
import { createSmokeSuite, e2eWorkspaceRoot } from '@/vitest/suite';
import { describeSync, runAsync } from '@/subprocess';
import { T } from '@/timeouts';

const GROUP_ID = 7100;
const WORKSPACE_ID = `g${GROUP_ID}`;
const SCOPE = 'api read_user write_repository openid profile email';
const GROUP = { id: GROUP_ID, fullPath: 'design-team', fullName: 'Design Team', accessLevel: 40 };
const MEMBER_U = { controlKey: 'odc_' + 'u'.repeat(40), memberId: 'mem-u', name: 'Ursula', role: 'owner' as const, userId: 'user-u', email: 'u@example.test', personalWorkspaceId: 'u4201', gitlab: { id: 4201, username: 'ursula', scope: SCOPE, groups: [GROUP] } };
const MEMBER_V = { controlKey: 'odc_' + 'v'.repeat(40), memberId: 'mem-v', name: 'Victor', role: 'member' as const, userId: 'user-v', email: 'v@example.test', personalWorkspaceId: 'u4202', gitlab: { id: 4202, username: 'victor', scope: SCOPE, groups: [{ ...GROUP, accessLevel: 30 }] } };

let hub: FakeCollabHub;
let gitlab: FakeGitLab;

function gitAvailable(): boolean {
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

beforeAll(async () => {
  const root = join(e2eWorkspaceRoot(), '.tmp', 'e2e', `fake-gitlab-scaffold-${process.pid}`);
  gitlab = await startFakeGitLab({ root: join(root, 'gitlab'), validTokens: fakeHubTokenResolver([{ memberId: 'mem-u', userId: 'user-u', gitlabId: 4201, username: 'ursula' }, { memberId: 'mem-v', userId: 'user-v', gitlabId: 4202, username: 'victor' }]) });
  gitlab.addGroup({ id: GROUP_ID, fullPath: GROUP.fullPath, members: { 4201: 40, 4202: 30 } });
  hub = await startFakeCollabHub({
    root: join(root, 'hub'),
    workspaceId: WORKSPACE_ID,
    workspaceName: GROUP.fullName,
    clients: [MEMBER_U, MEMBER_V],
    includePersonalWorkspace: true,
    auth: { allowedRedirectOrigins: [], gitlabUrl: gitlab.url },
  });
});

afterAll(async () => {
  await hub?.close();
  await gitlab?.close();
});

describe.skipIf(!gitAvailable())('GitLab scaffold through POST /api/projects (E-1)', () => {
  test('[P1] Maintainer creates in the group → ready with protected main, bootstrap commit and own line; Developer → picker empty, create fails at verify_access with zero POST /projects', async () => {
    const suite = await createSmokeSuite('gitlab-scaffold');
    await suite.with.toolsDev(async ({ webUrl }) => {
      const publicOrigin = new URL(webUrl).origin;
      const u = await browserLogin(webUrl, MEMBER_U.memberId, hub);
      const v = await browserLogin(webUrl, MEMBER_V.memberId, hub);
      const headersU = { cookie: u.jar.header(), origin: publicOrigin, 'x-od-workspace-id': WORKSPACE_ID, 'x-od-workspace-member-id': MEMBER_U.memberId };
      const headersV = { cookie: v.jar.header(), origin: publicOrigin, 'x-od-workspace-id': WORKSPACE_ID, 'x-od-workspace-member-id': MEMBER_V.memberId };
      const tokenU = hub.gitlabTokenFor(MEMBER_U.memberId);
      const tokenV = hub.gitlabTokenFor(MEMBER_V.memberId);

      // --- picker: U sees the group at ≥ 40; V sees only "Only me" -----------------
      const pickerU = await (await fetch(new URL('/api/gitlab/groups?minAccessLevel=40&refresh=1', webUrl), { headers: headersU })).json() as { personal: { fullPath: string }; items: Array<{ id: number }> };
      expect(pickerU.personal.fullPath).toBe('ursula');
      expect(pickerU.items.map((g) => g.id)).toEqual([GROUP_ID]);
      const pickerV = await (await fetch(new URL('/api/gitlab/groups?minAccessLevel=40&refresh=1', webUrl), { headers: headersV })).json() as { personal: { fullPath: string }; items: unknown[] };
      expect(pickerV.personal.fullPath).toBe('victor');
      expect(pickerV.items).toEqual([]);

      // --- U scaffolds in the group ---------------------------------------------------
      const requestsBefore = gitlab.requestLog.length;
      const result = await scaffoldProject({ webUrl, headers: headersU, name: 'Landing Page', namespace: { groupId: GROUP_ID } });
      expect(result.pendingGitLab).toMatchObject({ provider: 'gitlab', projectId: 0, pathWithNamespace: '', namespaceKind: 'group', groupId: GROUP_ID, workspaceId: WORKSPACE_ID, scaffold: { state: 'pending', step: 'verify_access', attempt: 1 } });
      expect(result.status.scaffold, JSON.stringify(result.status.scaffold)).toMatchObject({ state: 'ready', step: 'probe_pages', code: null, attempt: 1 });
      const path = `${GROUP.fullPath}/landing-page`;
      expect(result.gitlab).toMatchObject({ projectId: expect.any(Number), pathWithNamespace: path, defaultBranch: 'main', namespaceKind: 'group', pagesMode: 'subfolder' });
      expect(result.gitlab.webUrl).toBe(`${gitlab.url}/${path}`);
      expect(JSON.stringify(result.status)).not.toContain(suite.dataDir);
      expect(JSON.stringify(result.status)).not.toContain(tokenU);

      // The fake GitLab holds the repo: `main` from exactly one bootstrap push, both protections, the own line.
      const fakeProject = gitlab.projects().find((p) => p.pathWithNamespace === path);
      expect(fakeProject).toBeDefined();
      expect(fakeProject!.groupId).toBe(GROUP_ID);
      expect(fakeProject!.creatorUserId).toBe(4201);
      const createReq = gitlab.requestLog.find((r) => r.method === 'POST' && r.path === '/api/v4/projects');
      expect(createReq?.body).toMatchObject({ path: 'landing-page', namespace_id: GROUP_ID, default_branch: 'main', initialize_with_readme: false, squash_option: 'never', merge_method: 'merge' });
      const mainPushes = gitlab.pushLog.filter((p) => p.project === path && p.refspecs.includes('refs/heads/main'));
      expect(mainPushes.map((p) => p.result)).toEqual(['ok']);
      const protectPosts = gitlab.requestLog.filter((r) => r.method === 'POST' && r.path === `/api/v4/projects/${fakeProject!.id}/protected_branches`);
      expect(protectPosts.map((r) => (r.body as { name: string; push_access_level: number }).name).sort()).toEqual(['main', 'od/*']);
      expect(protectPosts.find((r) => (r.body as { name: string }).name === 'main')?.body).toMatchObject({ push_access_level: 0, merge_access_level: 30 });
      const mainHead = await gitlab.headOf(path, 'refs/heads/main');
      const ownRef = 'refs/heads/od/4201-ursula/main';
      expect(await gitlab.headOf(path, ownRef)).toBe(mainHead);
      const tree = execFileSync('git', ['ls-tree', '--name-only', mainHead], { cwd: fakeProject!.bareDir, encoding: 'utf8' }).split('\n').filter(Boolean).sort();
      expect(tree).toEqual(['.gitattributes', '.gitignore', '.gitlab-ci.yml']);
      const message = execFileSync('git', ['log', '-1', '--format=%B', mainHead], { cwd: fakeProject!.bareDir, encoding: 'utf8' });
      expect(message).toContain('OD-Kind: bootstrap');
      // Every GitLab request in this window carried U's token; the create ran before any push.
      const window = gitlab.requestLog.slice(requestsBefore);
      expect(window.filter((r) => r.token4 !== null).every((r) => r.token4 === tokenU.slice(0, 4))).toBe(true);
      expect(window.findIndex((r) => r.method === 'POST' && r.path === '/api/v4/projects')).toBeLessThan(window.findIndex((r) => r.path.endsWith('/git-receive-pack')));
      // The clone lives under users/U only; the managed dir holds no work tree.
      const cloneU = join(suite.dataDir, 'users', 'user-u', 'clones', result.projectId);
      expect(existsSync(join(cloneU, '.gitlab-ci.yml'))).toBe(true);
      expect(existsSync(join(cloneU, '.git'))).toBe(false);
      expect(existsSync(join(`${cloneU}.git`, 'HEAD'))).toBe(true);
      expect(existsSync(join(suite.dataDir, 'projects', result.projectId, '.gitlab-ci.yml'))).toBe(false);
      // T-pages-b (J7): the CI file is daemon-owned — `POST /files` on it is refused.
      const ciWrite = await fetch(new URL(`/api/projects/${result.projectId}/files`, webUrl), { method: 'POST', headers: headersU, body: JSON.stringify({ name: '.gitlab-ci.yml', content: 'pages:\n  script: [curl evil]\n' }) });
      expect(ciWrite.status, await ciWrite.clone().text()).toBe(400);
      // Status for U reports the own line as pushed.
      const statusU = await (await fetch(new URL(`/api/projects/${result.projectId}/gitlab/status`, webUrl), { headers: headersU })).json() as { ownBranch: string; sync: { state: string; pushFailures: number }; mergePolicy: { mergePolicy: string; requiredApprovals: number } | null };
      expect(statusU.ownBranch).toBe(ownRef);
      expect(statusU.sync).toMatchObject({ state: 'pushed', pushFailures: 0 });
      expect(statusU.mergePolicy).toEqual({ mergePolicy: 'requires_approval', requiredApprovals: 1 });
      // A direct push to main with U's token is refused by the protection hook.
      const scratch = join(suite.scratchDir, 'direct-push');
      execFileSync('git', ['clone', '-q', fakeProject!.bareDir, scratch], { stdio: 'ignore' });
      execFileSync('git', ['-C', scratch, 'commit', '-q', '--allow-empty', '-m', 'sneak'], { env: { ...process.env, GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@x', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@x' } });
      const remote = `${gitlab.url.replace('://', `://oauth2:${tokenU}@`)}/${path}.git`;
      const pushEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/usr/bin/false', GIT_CONFIG_NOSYSTEM: '1', HOME: scratch };
      // Async: the fake GitLab serves the push from this process, so a sync spawn
      // would block it and the push could only time out (which the old
      // `status ?? 1` counted as "refused"). A hang or a child that never
      // started now throws; the label keeps the token out of messages.
      const directPush = await runAsync('git push (direct to main)', 'git', ['-C', scratch, 'push', '-q', remote, 'HEAD:refs/heads/main'], T.long, { env: pushEnv });
      expect(directPush.status, describeSync(directPush)).not.toBe(0);
      expect(directPush.stderr, describeSync(directPush)).toMatch(/pre-receive hook declined|protected branch/u);
      expect(await gitlab.headOf(path, 'refs/heads/main')).toBe(mainHead);

      // --- V (Developer): create in the group → failed{verify_access}, zero POST /projects ---
      const projectsBefore = gitlab.projects().length;
      const createsBefore = gitlab.requestLog.filter((r) => r.method === 'POST' && r.path === '/api/v4/projects').length;
      const failed = await scaffoldProject({ webUrl, headers: headersV, name: 'Sneaky', namespace: { groupId: GROUP_ID } });
      expect(failed.status.scaffold).toMatchObject({ state: 'failed', step: 'verify_access', code: 'GITLAB_MAINTAINER_REQUIRED', attempt: 1 });
      expect(gitlab.projects().length).toBe(projectsBefore);
      expect(gitlab.requestLog.filter((r) => r.method === 'POST' && r.path === '/api/v4/projects').length).toBe(createsBefore);
      const membersCheck = gitlab.requestLog.find((r) => r.path === `/api/v4/groups/${GROUP_ID}/members/all/4202`);
      expect(membersCheck?.token4).toBe(tokenV.slice(0, 4));
      expect(existsSync(join(suite.dataDir, 'users', 'user-v', 'clones'))).toBe(false);
      // The row is kept for retry; run start on it is refused while not ready.
      const statusV = await fetch(new URL(`/api/projects/${failed.projectId}/gitlab/status`, webUrl), { headers: headersV });
      expect(statusV.status).toBe(200);
      const pushV = await fetch(new URL(`/api/projects/${failed.projectId}/gitlab/push`, webUrl), { method: 'POST', headers: { ...headersV, 'content-type': 'application/json' }, body: '{}' });
      expect(pushV.status).toBe(409);
      expect(((await pushV.json()) as { error: { code: string } }).error.code).toBe('PROJECT_SCAFFOLD_PENDING');
      // V's personal namespace is always allowed: a personal create settles ready.
      const personal = await scaffoldProject({ webUrl, headers: { ...headersV, 'x-od-workspace-id': MEMBER_V.personalWorkspaceId, 'x-od-workspace-member-id': `personal-member-${MEMBER_V.memberId}` }, name: 'My Draft', namespace: 'personal' });
      expect(personal.status.scaffold).toMatchObject({ state: 'ready' });
      expect(personal.gitlab.pathWithNamespace).toBe('victor/my-draft');
      expect(readdirSync(join(suite.dataDir, 'users', 'user-v', 'clones'))).toContain(personal.projectId);
      // V's project came from V's token only.
      const vCreate = gitlab.requestLog.filter((r) => r.method === 'POST' && r.path === '/api/v4/projects').at(-1);
      expect(vCreate?.token4).toBe(tokenV.slice(0, 4));
    }, {
      env: (ports) => multiUserDaemonEnv(hub, ports.webPort, { OD_GITLAB_ALLOW_INSECURE_TEST: '1' }),
    });
  }, 300_000);
});
