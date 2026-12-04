// @vitest-environment node

// F14g E-2 (resolve, two users) — against a real daemon + fake hub + fake GitLab:
// U and V both run the mock CLI on `index.html` + `about.html`; V publishes (U
// approves V's review, then V merges). U's preflight → `clashes:['index.html',
// 'about.html']`. U opens a resolution session, picks theirs for `about.html`,
// combines `index.html` with the agent (a real Run whose cwd is the scratch
// tree; the mock writes the page from both requests), reads the three-pane raw
// URLs (mine/theirs/combined) before accepting, then accepts → the own line has
// ONE two-parent version, no marker anywhere, the work tree follows, fake
// `main` is still V's merge, staging refs are gone, and `WorkLine.resolving`
// disappears. U then publishes and `main`'s first-parent history carries the
// resolution version. V's tree is never touched by U's session.

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { ProjectWorkResponse, PublishPreflight, PublishResult, ResolutionSession, ResolveAcceptResult, ResolveCombineResponse } from '@open-design/contracts';

import { startFakeGitLab, type FakeGitLab } from '@/collab-hub-core/fake-gitlab';
import { createFakeAgentRuntimes } from '@/fake-agents';
import { startFakeCollabHub, type FakeCollabHub } from '@/playwright/fake-collab-hub';
import { browserLogin } from '@/vitest/auth-client';
import { fakeHubTokenResolver, scaffoldProject } from '@/vitest/gitlab';
import { requestJson } from '@/vitest/http';
import { saveMessage } from '@/vitest/messages';
import { multiUserDaemonEnv } from '@/vitest/multi-user-env';
import { startRun, waitForRunTerminal } from '@/vitest/runs';
import { createSmokeSuite, e2eWorkspaceRoot } from '@/vitest/suite';

const GROUP_ID = 7500;
const WORKSPACE_ID = `g${GROUP_ID}`;
const SCOPE = 'api read_user write_repository openid profile email';
const GROUP = { id: GROUP_ID, fullPath: 'resolvers', fullName: 'Resolvers', accessLevel: 40 };
const MEMBER_U = { controlKey: 'odc_' + 'u'.repeat(40), memberId: 'mem-u', name: 'Ursula', role: 'owner' as const, userId: 'user-u', email: 'u@example.test', personalWorkspaceId: 'u4501', gitlab: { id: 4501, username: 'ursula', scope: SCOPE, groups: [GROUP] } };
const MEMBER_V = { controlKey: 'odc_' + 'v'.repeat(40), memberId: 'mem-v', name: 'Victor', role: 'member' as const, userId: 'user-v', email: 'v@example.test', personalWorkspaceId: 'u4502', gitlab: { id: 4502, username: 'victor', scope: SCOPE, groups: [{ ...GROUP, accessLevel: 30 }] } };
const U_LINE = 'refs/heads/od/4501-ursula/main';
const V_LINE = 'refs/heads/od/4502-victor/main';
const MARKER_RE = /^(?:<{7}|={7}|>{7}|\|{7})(?: |$)/mu;

let hub: FakeCollabHub;
let gitlab: FakeGitLab;

function gitAvailable(): boolean {
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

beforeAll(async () => {
  const root = join(e2eWorkspaceRoot(), '.tmp', 'e2e', `fake-gitlab-resolve-${process.pid}`);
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

describe.skipIf(!gitAvailable())('resolve clashes between two users (E-2)', () => {
  test('[P1] U and V clash on two files; U picks theirs for about, combines index.html with the agent, checks three panes, accepts → one two-parent version on the own line, no marker, main untouched; U publishes', async () => {
    const suite = await createSmokeSuite('gitlab-resolve');
    const fakeAgents = await createFakeAgentRuntimes({ root: join(suite.scratchDir, 'fake-agents'), runtimeIds: ['codex'] });
    await suite.with.toolsDev(async ({ webUrl }) => {
      const publicOrigin = new URL(webUrl).origin;
      const u = await browserLogin(webUrl, MEMBER_U.memberId, hub);
      const v = await browserLogin(webUrl, MEMBER_V.memberId, hub);
      const sameOrigin = { origin: publicOrigin, 'content-type': 'application/json' };
      const headersU = { cookie: u.jar.header(), origin: publicOrigin, 'content-type': 'application/json', 'x-od-workspace-id': WORKSPACE_ID, 'x-od-workspace-member-id': MEMBER_U.memberId };
      const headersV = { cookie: v.jar.header(), origin: publicOrigin, 'content-type': 'application/json', 'x-od-workspace-id': WORKSPACE_ID, 'x-od-workspace-member-id': MEMBER_V.memberId };
      const putConfig = await u.jar.fetch(new URL('/api/app-config', webUrl), {
        method: 'PUT', headers: sameOrigin,
        body: JSON.stringify({ agentCliEnv: { codex: fakeAgents.codex.env }, onboardingCompleted: true, telemetry: { artifactManifest: true, content: false, metrics: false } }),
      });
      expect(putConfig.status, await putConfig.clone().text()).toBe(200);
      hub.setSecret(MEMBER_U.memberId, 'OPENAI_API_KEY', 'sk-U-gitlab-resolve-0001');
      hub.setSecret(MEMBER_V.memberId, 'OPENAI_API_KEY', 'sk-V-gitlab-resolve-0001');
      const tokenU = hub.gitlabTokenFor(MEMBER_U.memberId);

      const scaffolded = await scaffoldProject({ webUrl, headers: headersU, name: 'Team Site', namespace: { groupId: GROUP_ID } });
      expect(scaffolded.status.scaffold).toMatchObject({ state: 'ready' });
      const projectId = scaffolded.projectId;
      const path = scaffolded.gitlab.pathWithNamespace;
      const fakeProject = gitlab.projects().find((p) => p.pathWithNamespace === path)!;
      const bootstrap = await gitlab.headOf(path, 'refs/heads/main');

      /** One mock run for `headers`' user; waits for its own-line push to land on the fake. */
      const runFor = async (headers: Record<string, string>, line: string, prompt: string): Promise<{ runId: string; head: string }> => {
        const { conversation } = await requestJson<{ conversation: { id: string } }>(webUrl, `/api/projects/${projectId}/conversations`, { headers, body: { title: prompt.slice(0, 20) } });
        const startedAt = Date.now();
        const assistantMessageId = `assistant-${startedAt}-${randomUUID().slice(0, 6)}`;
        await saveMessage(webUrl, projectId, conversation.id, { content: prompt, createdAt: startedAt, id: `user-${startedAt}-${randomUUID().slice(0, 4)}`, role: 'user' }, headers);
        await saveMessage(webUrl, projectId, conversation.id, { agentId: 'codex', agentName: 'Codex', content: '', createdAt: startedAt, events: [], id: assistantMessageId, role: 'assistant', runStatus: 'running', startedAt }, headers);
        const { runId } = await startRun(webUrl, { agentId: 'codex', assistantMessageId, clientRequestId: `req-${startedAt}-${randomUUID().slice(0, 4)}`, conversationId: conversation.id, designSystemId: null, message: prompt, model: 'default', projectId, reasoning: 'default', skillId: null }, headers);
        const run = await waitForRunTerminal(webUrl, runId, { headers, timeoutMs: 120_000 });
        expect(run.status, JSON.stringify(run)).toBe('succeeded');
        const before = await gitlab.headOf(path, line).catch(() => bootstrap);
        const deadline = Date.now() + 20_000;
        let head = before;
        while (Date.now() < deadline) {
          try { head = await gitlab.headOf(path, line); if (head !== before && head !== bootstrap) break; } catch { /* not pushed yet */ }
          await new Promise((r) => setTimeout(r, 250));
        }
        expect(head).not.toBe(bootstrap);
        return { runId, head };
      };

      // --- both users change the same two files; V lands first (U approves V's review, V publishes) --------
      const runU = await runFor(headersU, U_LINE, 'Write page index.html saying Ursula hero');
      // U shares the project with the team (the GitLab group already admits V; the daemon's own gate must too).
      const share = await u.jar.fetch(new URL(`/api/workspaces/${WORKSPACE_ID}/projects/${projectId}/move`, webUrl), { method: 'POST', headers: headersU, body: JSON.stringify({ visibility: 'team' }) });
      expect(share.status, await share.clone().text()).toBe(200);
      await requestJson<{ fetched: boolean }>(webUrl, `/api/projects/${projectId}/gitlab/fetch`, { headers: headersV, body: { force: true } });
      const runV = await runFor(headersV, V_LINE, 'Write page index.html saying Victor pricing');
      const preV = await requestJson<PublishPreflight>(webUrl, `/api/projects/${projectId}/publish/preflight`, { headers: headersV, body: {} });
      expect(preV.clashes).toEqual([]); // V is ahead of the bootstrap only
      const inReview = await requestJson<PublishResult>(webUrl, `/api/projects/${projectId}/publish`, { headers: headersV, body: { title: 'Victor pricing', expectedOwnHead: runV.head } });
      expect(inReview.kind).toBe('in_review');
      const iidV = (inReview as { iid: number }).iid;
      expect((await fetch(`${gitlab.url}/api/v4/projects/${fakeProject.id}/merge_requests/${iidV}/approve`, { method: 'POST', headers: { authorization: `Bearer ${tokenU}` } })).status).toBe(201);
      const mergedV = await requestJson<PublishResult>(webUrl, `/api/projects/${projectId}/publish`, { headers: headersV, body: { expectedOwnHead: runV.head } });
      expect(mergedV.kind).toBe('merged');
      const mainAfterV = await gitlab.headOf(path, 'refs/heads/main');
      expect(mainAfterV).toBe((mergedV as { mergeCommit: string }).mergeCommit);
      const vTreeBefore = readFileSync(join(suite.dataDir, 'users', 'user-v', 'clones', projectId, 'index.html'), 'utf8');

      // --- U preflights: behind + ahead, both files clash; publish refuses and names the session once opened ------
      const preU = await requestJson<PublishPreflight>(webUrl, `/api/projects/${projectId}/publish/preflight`, { headers: headersU, body: {} });
      expect(preU).toMatchObject({ ownHead: runU.head, teamHead: mainAfterV, behindTeam: 2 });
      expect(preU.clashes.sort()).toEqual(['about.html', 'index.html']);
      const refused = await u.jar.fetch(new URL(`/api/projects/${projectId}/publish`, webUrl), { method: 'POST', headers: headersU, body: JSON.stringify({ expectedOwnHead: runU.head }) });
      expect(refused.status).toBe(409);
      expect(((await refused.json()) as { error: { code: string } }).error.code).toBe('PUBLISH_HAS_CLASHES');

      // --- open → picks default to mine; WorkLine.resolving shows; PUBLISH_HAS_CLASHES now carries sessionId ------
      const s0 = await requestJson<ResolutionSession>(webUrl, `/api/projects/${projectId}/resolve`, { headers: headersU, body: {} });
      expect(s0).toMatchObject({ ownHead: runU.head, teamHead: mainAfterV, state: 'ready', pending: 0 });
      expect(s0.clashes.map((c) => c.path).sort()).toEqual(['about.html', 'index.html']);
      const idx = s0.clashes.find((c) => c.path === 'index.html')!;
      expect(idx).toMatchObject({ kind: 'both-added', fileKind: 'page', binary: false, large: false });
      expect(idx.prompts.mine).toMatchObject({ runId: runU.runId });
      expect(idx.prompts.theirs).toMatchObject({ runId: runV.runId });
      expect(JSON.stringify(s0)).not.toContain(suite.dataDir);
      const work = await requestJson<ProjectWorkResponse>(webUrl, `/api/projects/${projectId}/work`, { headers: headersU });
      expect(work.mine.find((l) => l.isCurrent)?.resolving).toEqual({ sessionId: s0.id, clashes: 2, state: 'ready' });
      const refused2 = await u.jar.fetch(new URL(`/api/projects/${projectId}/publish`, webUrl), { method: 'POST', headers: headersU, body: JSON.stringify({ expectedOwnHead: runU.head }) });
      expect(((await refused2.json()) as { error: { details: { sessionId: string } } }).error.details.sessionId).toBe(s0.id);

      // --- pick theirs for about.html; combine index.html with the agent (a real Run in the scratch tree) ----------
      const s1 = await u.jar.fetch(new URL(`/api/projects/${projectId}/resolve/picks`, webUrl), { method: 'PUT', headers: headersU, body: JSON.stringify({ path: 'about.html', choice: 'theirs' }) }).then((r) => r.json()) as ResolutionSession;
      expect(s1.picks['about.html']).toEqual({ choice: 'theirs' });
      expect(s1.staging).not.toBe(s0.staging);
      const combined = await requestJson<ResolveCombineResponse>(webUrl, `/api/projects/${projectId}/resolve/combine`, { headers: headersU, body: { path: 'index.html' } });
      expect(combined.session.state).toBe('combining');
      expect(combined.session.picks['index.html']).toMatchObject({ choice: 'combining', runId: combined.runId, conversationId: combined.conversationId });
      const combineRun = await waitForRunTerminal(webUrl, combined.runId, { headers: headersU, timeoutMs: 120_000 });
      expect(combineRun.status, JSON.stringify(combineRun)).toBe('succeeded');
      // The combine run never moved the own line (its bytes enter history only through accept).
      expect(await gitlab.headOf(path, U_LINE)).toBe(runU.head);
      const harvestDeadline = Date.now() + 20_000;
      let s2 = await requestJson<ResolutionSession>(webUrl, `/api/projects/${projectId}/resolve`, { headers: headersU });
      while (Date.now() < harvestDeadline && s2.picks['index.html']!.choice === 'combining') {
        await new Promise((r) => setTimeout(r, 250));
        s2 = await requestJson(webUrl, `/api/projects/${projectId}/resolve`, { headers: headersU });
      }
      expect(s2.picks['index.html'], JSON.stringify({ pick: s2.picks['index.html'], extra: s2.extraWrites })).toMatchObject({ choice: 'combined', runId: combined.runId });
      expect(s2.state).toBe('ready');
      // The three panes render through the immutable raw route before anything is accepted.
      const raw = async (sha: string) => { const r = await u.jar.fetch(new URL(`/api/projects/${projectId}/history/${sha}/raw/index.html`, webUrl), { headers: headersU }); expect(r.status, sha).toBe(200); return r.text(); };
      expect(await raw(s2.ownHead)).toContain('Ursula hero');
      expect(await raw(s2.teamHead)).toContain('Victor pricing');
      const combinedHtml = await raw(s2.staging!);
      expect(combinedHtml).toContain('Victor pricing + Ursula hero');
      expect(MARKER_RE.test(combinedHtml)).toBe(false);

      // --- accept → one two-parent resolution version on U's line, pushed; main untouched; work tree follows -------
      const accepted = await requestJson<ResolveAcceptResult>(webUrl, `/api/projects/${projectId}/resolve/accept`, { headers: headersU, body: { expectedOwnHead: s2.ownHead, expectedTeamHead: s2.teamHead } });
      expect(accepted.pushed).toBe(true);
      expect(accepted.materialized.sort()).toEqual(['about.html', 'index.html']);
      const resolved = accepted.version.versionId;
      expect(await gitlab.headOf(path, U_LINE)).toBe(resolved);
      expect(await gitlab.headOf(path, 'refs/heads/main')).toBe(mainAfterV);
      const parents = execFileSync('git', ['rev-list', '--parents', '-1', resolved], { cwd: fakeProject.bareDir, encoding: 'utf8' }).trim().split(' ');
      expect(parents.slice(1)).toEqual([s2.ownHead, s2.teamHead]);
      const msg = execFileSync('git', ['log', '-1', '--format=%B', resolved], { cwd: fakeProject.bareDir, encoding: 'utf8' });
      expect(msg).toContain('OD-Kind: resolve');
      expect(msg).toContain(`OD-Resolve-Session: ${s0.id}`);
      expect(msg).toContain(`OD-Resolve-Pick: index.html=combined:${combined.runId}`);
      expect(msg).toContain('OD-Resolve-Pick: about.html=theirs');
      expect(msg).toContain('OD-Resolve-Pending: 0');
      for (const file of ['index.html', 'about.html']) {
        const blob = execFileSync('git', ['show', `${resolved}:${file}`], { cwd: fakeProject.bareDir, encoding: 'utf8' });
        expect(MARKER_RE.test(blob), file).toBe(false);
      }
      expect(execFileSync('git', ['show', `${resolved}:about.html`], { cwd: fakeProject.bareDir, encoding: 'utf8' })).toContain('Victor pricing');
      const uRoot = join(suite.dataDir, 'users', 'user-u', 'clones', projectId);
      expect(readFileSync(join(uRoot, 'index.html'), 'utf8')).toContain('Victor pricing + Ursula hero');
      expect(readFileSync(join(uRoot, 'about.html'), 'utf8')).toContain('Victor pricing');
      // Staging refs gone; the session is over; V's tree untouched by any of it.
      const uGitDir = `${uRoot}.git`;
      expect(execFileSync('git', ['for-each-ref', 'refs/od-staging/'], { cwd: uRoot, env: { ...process.env, GIT_DIR: uGitDir }, encoding: 'utf8' }).trim()).toBe('');
      const gone = await u.jar.fetch(new URL(`/api/projects/${projectId}/resolve`, webUrl), { headers: headersU });
      expect(gone.status).toBe(404);
      const work2 = await requestJson<ProjectWorkResponse>(webUrl, `/api/projects/${projectId}/work`, { headers: headersU });
      expect(work2.mine.find((l) => l.isCurrent)?.resolving ?? null).toBeNull();
      expect(readFileSync(join(suite.dataDir, 'users', 'user-v', 'clones', projectId, 'index.html'), 'utf8')).toBe(vTreeBefore);

      // --- U publishes: preflight is clean (team head is a parent), V approves, main's first-parent history carries the resolution
      const preU2 = await requestJson<PublishPreflight>(webUrl, `/api/projects/${projectId}/publish/preflight`, { headers: headersU, body: {} });
      expect(preU2).toMatchObject({ ownHead: resolved, behindTeam: 0, clashes: [] });
      const reviewU = await requestJson<PublishResult>(webUrl, `/api/projects/${projectId}/publish`, { headers: headersU, body: { title: 'Ursula hero', expectedOwnHead: resolved } });
      expect(reviewU.kind).toBe('in_review');
      const iidU = (reviewU as { iid: number }).iid;
      expect((await fetch(`${gitlab.url}/api/v4/projects/${fakeProject.id}/merge_requests/${iidU}/approve`, { method: 'POST', headers: { authorization: `Bearer ${hub.gitlabTokenFor(MEMBER_V.memberId)}` } })).status).toBe(201);
      const mergedU = await requestJson<PublishResult>(webUrl, `/api/projects/${projectId}/publish`, { headers: headersU, body: { expectedOwnHead: resolved } });
      expect(mergedU.kind).toBe('merged');
      const mainFinal = await gitlab.headOf(path, 'refs/heads/main');
      const history = execFileSync('git', ['log', '--format=%H %s', mainFinal], { cwd: fakeProject.bareDir, encoding: 'utf8' });
      expect(history).toContain(resolved);
      expect(execFileSync('git', ['show', `${mainFinal}:index.html`], { cwd: fakeProject.bareDir, encoding: 'utf8' })).toContain('Victor pricing + Ursula hero');
    }, {
      env: (ports) => multiUserDaemonEnv(hub, ports.webPort, { OD_GITLAB_ALLOW_INSECURE_TEST: '1' }),
    });
  }, 420_000);
});
