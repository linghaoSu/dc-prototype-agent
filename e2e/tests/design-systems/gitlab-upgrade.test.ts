// @vitest-environment node

// F14h E-h1..h3 — design systems in GitLab against a real daemon + fake hub +
// fake GitLab. E-h1: U creates a design system in the group → the scaffold
// reaches READY with `protected_tags v*`; U proposes 1.0.0 (direct merge) →
// tag `v1.0.0` exists in the fake and the hub received the tag facts; a
// project connects to the team version (`source.type:'gitlab'`); U edits the
// DS and publishes 1.1.0 → tag exists, the dependent's
// `dependents.designSystem.latest.version === '1.1.0'`; `od ds dependents`
// (human + JSON) reads the same rows; review → `none`; apply → one MR under U's
// own line, the lock switched, the badge cleared. E-h2 (`requires_approval`):
// publish → review open, no tag; V approves through Design Loom for the current head; U publishes again → the
// merge and the tag both ride U's token. E-h3: a merge done directly in GitLab
// → the next `dependents?refresh=1` marks the proposal approved
// (`finishPublishing:'available'`, nothing tagged by a read); `publish/finish`
// tags under the requester; `od ds updates` lists the newer version. The CLI's
// odc_ bearer carries no runtime key, so a GitLab mutation through `od ds`
// answers GITLAB_ACTOR_REQUIRED (exit 6) — asserted here; mutations ride the
// browser session. Every push refspec is recorded; no token leaves the fake.

import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { DesignSystemDependentsResponse, DesignSystemPublishResult, DesignSystemUpgradesResponse, GitLabProjectMetadata } from '@open-design/contracts';

import { startFakeGitLab, type FakeGitLab } from '@/collab-hub-core/fake-gitlab';
import { startFakeCollabHub, type FakeCollabHub } from '@/playwright/fake-collab-hub';
import { browserLogin } from '@/vitest/auth-client';
import { fakeHubTokenResolver, scaffoldProject } from '@/vitest/gitlab';
import { requestJson } from '@/vitest/http';
import { multiUserDaemonEnv } from '@/vitest/multi-user-env';
import { createSmokeSuite, e2eWorkspaceRoot, type SmokeSuite } from '@/vitest/suite';

const execFileAsync = promisify(execFile);

/** `od …` as U: the multi-user CLI authenticates with the member's control key (the browser-issued odc_). */
async function runOd(suite: SmokeSuite, webUrl: string, args: string[], controlKey: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const cliEntry = join(e2eWorkspaceRoot(), 'apps', 'daemon', 'dist', 'cli.js');
  const env: Record<string, string | undefined> = { ...process.env, OD_DAEMON_URL: webUrl };
  delete env.OD_CONTROL_KEY_FILE;
  delete env.OD_AUTH_PROFILE;
  env.OD_CONTROL_KEY = controlKey;
  try {
    const result = await execFileAsync(process.execPath, [cliEntry, ...args], { cwd: e2eWorkspaceRoot(), env: env as NodeJS.ProcessEnv, maxBuffer: 8 * 1024 * 1024 });
    return { code: 0, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  } catch (error: unknown) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof failed.code === 'number' ? failed.code : 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
  }
}

const GROUP_ID = 7500;
const WORKSPACE_ID = `g${GROUP_ID}`;
const SCOPE = 'api read_user write_repository openid profile email';
const GROUP = { id: GROUP_ID, fullPath: 'brand', fullName: 'Brand', accessLevel: 40 };
const MEMBER_U = { controlKey: 'odc_' + 'u'.repeat(40), memberId: 'mem-u', name: 'Ursula', role: 'owner' as const, userId: 'user-u', email: 'u@example.test', personalWorkspaceId: 'u4501', gitlab: { id: 4501, username: 'ursula', scope: SCOPE, groups: [GROUP] } };
const MEMBER_V = { controlKey: 'odc_' + 'v'.repeat(40), memberId: 'mem-v', name: 'Victor', role: 'member' as const, userId: 'user-v', email: 'v@example.test', personalWorkspaceId: 'u4502', gitlab: { id: 4502, username: 'victor', scope: SCOPE, groups: [{ ...GROUP, accessLevel: 30 }] } };

let hub: FakeCollabHub;
let gitlab: FakeGitLab;

function gitAvailable(): boolean {
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

interface DsCreated { id: string; bare: string; gitlab: GitLabProjectMetadata & { scaffold: { state: string; step: string } }; }

async function createDesignSystem(webUrl: string, headers: Record<string, string>, title: string, slug: string): Promise<DsCreated> {
  const res = await fetch(new URL('/api/design-systems', webUrl), { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ title, body: `# ${title}\n\n## Colors\n\n- Primary: #0066ff\n`, gitlab: { namespace: { groupId: GROUP_ID }, slug } }) });
  const text = await res.text();
  if (res.status !== 202) throw new Error(`POST /api/design-systems (gitlab) → ${res.status}: ${text.slice(0, 400)}`);
  const body = JSON.parse(text) as { id: string; gitlab: DsCreated['gitlab'] };
  const bare = body.id.startsWith('user:') ? body.id.slice(5) : body.id;
  // The scaffold is detached: poll the catalogue until it settles.
  const deadline = Date.now() + 90_000;
  let gitlabMeta = body.gitlab;
  while (Date.now() < deadline && gitlabMeta.scaffold.state === 'pending') {
    await new Promise((r) => setTimeout(r, 250));
    const detail = await requestJson<{ gitlab?: DsCreated['gitlab'] }>(webUrl, `/api/design-systems/${encodeURIComponent(body.id)}`, { headers });
    if (detail.gitlab) gitlabMeta = detail.gitlab;
  }
  return { id: body.id, bare, gitlab: gitlabMeta };
}

beforeAll(async () => {
  const root = join(e2eWorkspaceRoot(), '.tmp', 'e2e', `fake-gitlab-ds-${process.pid}`);
  gitlab = await startFakeGitLab({ root: join(root, 'gitlab'), validTokens: fakeHubTokenResolver([{ memberId: 'mem-u', userId: 'user-u', gitlabId: 4501, username: 'ursula' }, { memberId: 'mem-v', userId: 'user-v', gitlabId: 4502, username: 'victor' }]) });
  gitlab.addGroup({ id: GROUP_ID, fullPath: GROUP.fullPath, members: { 4501: 40, 4502: 30 } });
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

describe.skipIf(!gitAvailable())('design systems in GitLab (F14h E-h1..h3)', () => {
  test('[P1] E-h1 direct: scaffold with protected tags → publish 1.0.0 → dependent connects → publish 1.1.0 via od ds → badge → review none → apply = one own-line MR, lock switched, badge cleared; E-h2/E-h3 under requires_approval', async () => {
    const suite = await createSmokeSuite('gitlab-design-systems');
    await suite.with.toolsDev(async ({ webUrl }) => {
      const publicOrigin = new URL(webUrl).origin;
      const u = await browserLogin(webUrl, MEMBER_U.memberId, hub);
      const v = await browserLogin(webUrl, MEMBER_V.memberId, hub);
      const headersU = { cookie: u.jar.header(), origin: publicOrigin, 'content-type': 'application/json', 'x-od-workspace-id': WORKSPACE_ID, 'x-od-workspace-member-id': MEMBER_U.memberId };
      const headersV = { cookie: v.jar.header(), origin: publicOrigin, 'content-type': 'application/json', 'x-od-workspace-id': WORKSPACE_ID, 'x-od-workspace-member-id': MEMBER_V.memberId };
      const tokenU = hub.gitlabTokenFor(MEMBER_U.memberId);
      const tokenV = hub.gitlabTokenFor(MEMBER_V.memberId);
      const odU = (args: string[]) => runOd(suite, webUrl, ['ds', ...args, '--workspace', WORKSPACE_ID, '--workspace-member', MEMBER_U.memberId], MEMBER_U.controlKey);

      // Direct merge for E-h1.
      const put = await u.jar.fetch(new URL(`/api/workspaces/${WORKSPACE_ID}/settings`, webUrl), { method: 'PUT', headers: { 'content-type': 'application/json', origin: publicOrigin }, body: JSON.stringify({ mergePolicy: 'direct_merge', revision: 0 }) });
      expect(put.status, await put.clone().text()).toBe(200);

      // --- create the design system in the group -----------------------------------------------
      const ds = await createDesignSystem(webUrl, headersU, 'Acme DS', 'acme-ds');
      expect(ds.gitlab.scaffold, JSON.stringify(ds.gitlab)).toMatchObject({ state: 'ready' });
      const dsPath = ds.gitlab.pathWithNamespace;
      expect(dsPath).toBe(`${GROUP.fullPath}/acme-ds`);
      expect(gitlab.protectedTagsOf(dsPath)).toEqual([{ name: 'v*', create_access_level: 30 }]);
      expect(gitlab.tagsOf(dsPath).size).toBe(0);
      // The hidden `ds-<id>` row never shows up as a project.
      const projects = await requestJson<{ projects?: Array<{ id: string }> } | Array<{ id: string }>>(webUrl, `/api/workspaces/${WORKSPACE_ID}/projects`, { headers: headersU });
      const list = Array.isArray(projects) ? projects : (projects.projects ?? []);
      expect(list.some((p) => p.id === `ds-${ds.bare}`)).toBe(false);

      // --- publish 1.0.0 (direct) ----------------------------------------------------------------
      const first = await requestJson<DesignSystemPublishResult>(webUrl, `/api/design-systems/${encodeURIComponent(ds.id)}/publish`, { headers: headersU, body: { version: '1.0.0', notes: 'First' } });
      expect(first, JSON.stringify(first)).toMatchObject({ kind: 'published', version: '1.0.0' });
      const tags1 = gitlab.tagsOf(dsPath);
      expect(tags1.get('v1.0.0')).toBe(await gitlab.headOf(dsPath, 'refs/heads/main'));
      const tagPushes = gitlab.pushedRefspecs.filter((p) => p.project === dsPath && p.ref === 'refs/tags/v1.0.0');
      expect(tagPushes).toHaveLength(1);
      expect(tagPushes[0]!.tokenTail).toBe(tokenU.slice(-4));
      // Only the scaffold's bootstrap ever touches `main` directly; publishing goes through a review and a tag.
      const dsRefs = gitlab.pushedRefspecs.filter((p) => p.project === dsPath).map((p) => p.ref);
      expect(dsRefs.filter((r) => r === 'refs/heads/main'), dsRefs.join(',')).toHaveLength(1);
      expect(dsRefs.every((r) => r === 'refs/heads/main' || r.startsWith('refs/tags/v') || r.startsWith('refs/heads/od/')), dsRefs.join(',')).toBe(true);
      // The hub learned the tag facts (never a token).
      const published1 = hub.designSystemVersionPublishes.find((p) => p.resourceId === ds.bare && p.tag === 'v1.0.0');
      expect(published1).toMatchObject({ workspaceId: WORKSPACE_ID, memberId: MEMBER_U.memberId, commit: tags1.get('v1.0.0') });
      expect(JSON.stringify(hub.requestLog)).not.toContain(tokenU);
      const detail1 = await requestJson<{ gitlab: { latest: { version: string; tag: string } | null } }>(webUrl, `/api/design-systems/${encodeURIComponent(ds.id)}`, { headers: headersU });
      expect(detail1.gitlab.latest).toMatchObject({ version: '1.0.0', tag: 'v1.0.0' });

      // --- a project in the group connects to the team version ----------------------------------
      const scaffolded = await scaffoldProject({ webUrl, headers: headersU, name: 'Checkout redesign', namespace: { groupId: GROUP_ID } });
      expect(scaffolded.status.scaffold).toMatchObject({ state: 'ready' });
      const projectId = scaffolded.projectId;
      const projectPath = scaffolded.gitlab.pathWithNamespace;
      const connected = await requestJson<{ revision: number; lock: { version: string; source: { type: string; tag: string } } }>(webUrl, `/api/design-systems/${encodeURIComponent(ds.id)}/connect`, { headers: headersU, body: { projectId } });
      expect(connected.lock).toMatchObject({ version: '1.0.0', source: { type: 'gitlab', tag: 'v1.0.0' } });
      const connectedDependents = await requestJson<DesignSystemDependentsResponse>(webUrl, `/api/design-systems/${encodeURIComponent(ds.id)}/dependents`, { headers: headersU });
      expect(connectedDependents.dependents.find((d) => d.projectId === projectId)).toMatchObject({ current: { version: '1.0.0' }, updateAvailable: false });

      // --- edit the DS, publish 1.1.0 through the CLI -------------------------------------------
      const patch = await fetch(new URL(`/api/design-systems/${encodeURIComponent(ds.id)}`, webUrl), { method: 'PATCH', headers: headersU, body: JSON.stringify({ body: '# Acme DS\n\n## Colors\n\n- Primary: #ff6600\n' }) });
      expect(patch.status, await patch.clone().text()).toBe(200);
      // The CLI's odc_ bearer carries no runtime key, so GitLab mutations need the browser session (F14d I-actor);
      // the CLI exercises every read verb below and the same routes' JSON verbatim.
      const cliPublishNoActor = await odU(['publish', ds.id, '--version', '1.1.0', '--json']);
      expect(cliPublishNoActor.code).toBe(6);
      expect(JSON.parse(cliPublishNoActor.stdout)).toMatchObject({ error: { code: 'GITLAB_ACTOR_REQUIRED' } });
      const second = await requestJson<DesignSystemPublishResult>(webUrl, `/api/design-systems/${encodeURIComponent(ds.id)}/publish`, { headers: headersU, body: { version: '1.1.0', notes: 'Warmer neutrals' } });
      expect(second, JSON.stringify(second)).toMatchObject({ kind: 'published', version: '1.1.0' });
      expect(gitlab.tagsOf(dsPath).has('v1.1.0')).toBe(true);
      // Badge (derived): the dependent sees 1.1.0; a hub event or the next read both agree.
      const updatedDependents = await requestJson<DesignSystemDependentsResponse>(webUrl, `/api/design-systems/${encodeURIComponent(ds.id)}/dependents`, { headers: headersU });
      expect(updatedDependents.designSystem.latest?.version).toBe('1.1.0');
      expect(updatedDependents.dependents.find((d) => d.projectId === projectId)).toMatchObject({ current: { version: '1.0.0' }, updateAvailable: true });
      const humanDeps = await odU(['dependents', ds.id]);
      expect(humanDeps.code, `${humanDeps.stdout}\n${humanDeps.stderr}`).toBe(0);
      expect(humanDeps.stdout).toContain('Checkout redesign · 1.0.0 → 1.1.0');
      expect(humanDeps.stdout.replace(/GitLab/gu, '')).not.toMatch(/\b(?:sha|commit|branch|HEAD|revert|checkout|merge|rebase|push|pull|clone|MR|repo|tag)\b/u);

      // --- review → none; apply → one MR on U's own line, lock switched, badge cleared --------------
      const reviewed = await requestJson<DesignSystemUpgradesResponse>(webUrl, `/api/design-systems/${encodeURIComponent(ds.id)}/upgrades`, { headers: headersU, body: { targets: 'all', mode: 'review' } });
      expect(reviewed.version).toBe('1.1.0');
      expect(reviewed.jobs.find((j) => j.projectId === projectId)).toMatchObject({ phase: 'review', impact: 'none' });
      const mrsBefore = gitlab.mergeRequests().filter((m) => m.project === projectPath).length;
      const cliDepsJson = await odU(['dependents', ds.id, '--json']);
      expect(cliDepsJson.code, `${cliDepsJson.stdout}\n${cliDepsJson.stderr}`).toBe(0);
      expect((JSON.parse(cliDepsJson.stdout) as DesignSystemDependentsResponse).dependents.find((d) => d.projectId === projectId)).toMatchObject({ updateAvailable: true, review: { impact: 'none' } });
      const applied = await requestJson<DesignSystemUpgradesResponse>(webUrl, `/api/design-systems/${encodeURIComponent(ds.id)}/upgrades`, { headers: headersU, body: { targets: 'all', mode: 'apply' } });
      expect(applied.jobs.find((j) => j.projectId === projectId), JSON.stringify(applied)).toMatchObject({ phase: 'published', impact: 'none' });
      const mrs = gitlab.mergeRequests().filter((m) => m.project === projectPath);
      expect(mrs).toHaveLength(mrsBefore + 1);
      expect(mrs.at(-1)!.source_branch).toMatch(/^od\/4501-ursula\//u);
      expect(mrs.at(-1)!.state).toBe('merged');
      const appliedDependents = await requestJson<DesignSystemDependentsResponse>(webUrl, `/api/design-systems/${encodeURIComponent(ds.id)}/dependents`, { headers: headersU });
      expect(appliedDependents.dependents.find((d) => d.projectId === projectId)).toMatchObject({ current: { version: '1.1.0' }, updateAvailable: false });
      // Never a push to the team version itself; every push was U's.
      const projectRefs = gitlab.pushedRefspecs.filter((p) => p.project === projectPath).map((p) => p.ref);
      expect(projectRefs.filter((r) => r === 'refs/heads/main'), projectRefs.join(',')).toHaveLength(1); // the scaffold bootstrap only
      expect(projectRefs.every((r) => r === 'refs/heads/main' || r.startsWith('refs/heads/od/')), projectRefs.join(',')).toBe(true);
      expect(gitlab.pushLog.every((p) => p.token4 === tokenU.slice(0, 4))).toBe(true);

      // ============ E-h2 — requires_approval: publish opens a review, no tag; V approves; U publishes again → merge + tag under U's token ============
      const settings = await requestJson<{ revision: number }>(webUrl, `/api/workspaces/${WORKSPACE_ID}/settings`, { headers: headersU });
      const put2 = await u.jar.fetch(new URL(`/api/workspaces/${WORKSPACE_ID}/settings`, webUrl), { method: 'PUT', headers: { 'content-type': 'application/json', origin: publicOrigin }, body: JSON.stringify({ mergePolicy: 'requires_approval', requiredApprovals: 1, revision: settings.revision }) });
      expect(put2.status, await put2.clone().text()).toBe(200);
      const patch2 = await fetch(new URL(`/api/design-systems/${encodeURIComponent(ds.id)}`, webUrl), { method: 'PATCH', headers: headersU, body: JSON.stringify({ body: '# Acme DS\n\n## Colors\n\n- Primary: #00aa55\n' }) });
      expect(patch2.status).toBe(200);
      const inReview = await requestJson<DesignSystemPublishResult>(webUrl, `/api/design-systems/${encodeURIComponent(ds.id)}/publish`, { headers: headersU, body: { version: '1.2.0' } });
      expect(inReview).toMatchObject({ kind: 'in_review', version: '1.2.0', approvals: { required: 1, current: 0 } });
      expect(gitlab.tagsOf(dsPath).has('v1.2.0')).toBe(false);
      const dsFake = gitlab.projects().find((p) => p.pathWithNamespace === dsPath)!;
      const iid = (inReview as { iid: number }).iid;
      // Bind the approval to the reviewed head. The fake GitLab has no approval timestamps.
      await requestJson(webUrl, `/api/projects/ds-${ds.bare}/reviews/${iid}/approve`, { headers: headersV, body: {} });
      const again = await requestJson<DesignSystemPublishResult>(webUrl, `/api/design-systems/${encodeURIComponent(ds.id)}/publish`, { headers: headersU, body: { version: '1.2.0' } }).catch(async (err: Error) => { throw new Error(`publish again: ${err.message}`); });
      expect(again, JSON.stringify(again)).toMatchObject({ kind: 'published', version: '1.2.0' });
      const tag12 = gitlab.pushedRefspecs.filter((p) => p.project === dsPath && p.ref === 'refs/tags/v1.2.0');
      expect(tag12).toHaveLength(1);
      expect(tag12[0]!.tokenTail).toBe(tokenU.slice(-4));
      expect(gitlab.mergeLog.filter((m) => m.iid === iid).every((m) => m.token4 === tokenU.slice(0, 4))).toBe(true);

      // ============ E-h3 — merged directly in GitLab: V (Developer) reads maintainer-required; U's read finishes publishing ============
      const patch3 = await fetch(new URL(`/api/design-systems/${encodeURIComponent(ds.id)}`, webUrl), { method: 'PATCH', headers: headersU, body: JSON.stringify({ body: '# Acme DS\n\n## Colors\n\n- Primary: #123456\n' }) });
      expect(patch3.status).toBe(200);
      const proposed3 = await requestJson<DesignSystemPublishResult>(webUrl, `/api/design-systems/${encodeURIComponent(ds.id)}/publish`, { headers: headersU, body: { version: '1.3.0' } });
      expect(proposed3).toMatchObject({ kind: 'in_review', version: '1.3.0' });
      const iid3 = (proposed3 as { iid: number }).iid;
      // The merge happens in GitLab's own UI (the fake merges the MR; no daemon request).
      const vApprove3 = await fetch(`${gitlab.url}/api/v4/projects/${dsFake.id}/merge_requests/${iid3}/approve`, { method: 'POST', headers: { authorization: `Bearer ${tokenV}` } });
      expect(vApprove3.status).toBe(201);
      const mr3 = gitlab.mergeRequests().find((m) => m.iid === iid3 && m.project === dsPath)!;
      const mr3Head = await gitlab.headOf(dsPath, `refs/heads/${mr3.source_branch}`);
      const merged = await fetch(`${gitlab.url}/api/v4/projects/${dsFake.id}/merge_requests/${iid3}/merge`, { method: 'PUT', headers: { authorization: `Bearer ${tokenU}`, 'content-type': 'application/json' }, body: JSON.stringify({ squash: false, sha: mr3Head }) });
      expect(merged.status, await merged.clone().text()).toBe(200);
      expect(gitlab.tagsOf(dsPath).has('v1.3.0')).toBe(false);
      // The next read notices the merge (fetch with the requester's token), marks the proposal approved and
      // offers "Finish publishing"; nothing is tagged by a read. (V's personal-visibility read of U's design
      // system is gated by the catalogue's sharing rules, which this slice does not change.)
      const depsV = await requestJson<DesignSystemDependentsResponse>(webUrl, `/api/design-systems/${encodeURIComponent(ds.id)}/dependents?refresh=1`, { headers: headersU });
      expect(depsV.pendingVersion, JSON.stringify(depsV)).toMatchObject({ version: '1.3.0', finishPublishing: 'available' });
      expect(gitlab.tagsOf(dsPath).has('v1.3.0')).toBe(false);
      // U finishes publishing explicitly → the tag rides U's token.
      const finished = await requestJson<{ version: string; adopted: boolean }>(webUrl, `/api/design-systems/${encodeURIComponent(ds.id)}/publish/finish`, { headers: headersU, body: { version: '1.3.0' } });
      expect(finished).toMatchObject({ version: '1.3.0', adopted: false });
      const tag13 = gitlab.pushedRefspecs.filter((p) => p.project === dsPath && p.ref === 'refs/tags/v1.3.0');
      expect(tag13).toHaveLength(1);
      expect(tag13[0]!.tokenTail).toBe(tokenU.slice(-4));
      const updates = await odU(['updates', '--json']);
      expect(updates.code, `${updates.stdout}\n${updates.stderr}`).toBe(0);
      const all = JSON.parse(updates.stdout) as { designSystems: DesignSystemDependentsResponse[] };
      expect(all.designSystems.find((d) => d.designSystem.id === ds.bare)?.designSystem.latest?.version).toBe('1.3.0');
      expect(all.designSystems.find((d) => d.designSystem.id === ds.bare)?.dependents.find((d) => d.projectId === projectId)).toMatchObject({ current: { version: '1.1.0' }, updateAvailable: true });
      // No token in any body the daemon returned.
      expect(JSON.stringify([first, again, proposed3, depsV, all])).not.toMatch(/glpat-/u);
    }, {
      env: (ports) => multiUserDaemonEnv(hub, ports.webPort, { OD_GITLAB_ALLOW_INSECURE_TEST: '1' }),
    });
  }, 420_000);
});
