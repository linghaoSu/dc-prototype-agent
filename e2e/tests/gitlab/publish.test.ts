// @vitest-environment node

// F14d E-1 (publish) — against a real daemon + fake hub + fake GitLab:
// U (Maintainer) scaffolds in the group whose policy is the default
// `requires_approval/1`, runs the mock codex CLI so the own line is ahead of
// `main`, and publishes → an MR is opened (`in_review {0 of 1}`), zero
// `PUT …/merge`. U self-approving on GitLab does not count (author excluded).
// V (Developer) approves → U publishes again → the daemon counts one approval
// and merges with the sha precondition and U's own token; `main` advances to a
// real merge commit whose first-parent history carries the run id. Every
// GitLab write rides the requester's token; V's `users/V/` tree is never
// created; the fake's `mergeLog` holds exactly one entry.

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { PublishPreflight, PublishResult } from '@open-design/contracts';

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

const GROUP_ID = 7400;
const WORKSPACE_ID = `g${GROUP_ID}`;
const SCOPE = 'api read_user write_repository openid profile email';
const GROUP = { id: GROUP_ID, fullPath: 'publishers', fullName: 'Publishers', accessLevel: 40 };
const MEMBER_U = { controlKey: 'odc_' + 'u'.repeat(40), memberId: 'mem-u', name: 'Ursula', role: 'owner' as const, userId: 'user-u', email: 'u@example.test', personalWorkspaceId: 'u4401', gitlab: { id: 4401, username: 'ursula', scope: SCOPE, groups: [GROUP] } };
const MEMBER_V = { controlKey: 'odc_' + 'v'.repeat(40), memberId: 'mem-v', name: 'Victor', role: 'member' as const, userId: 'user-v', email: 'v@example.test', personalWorkspaceId: 'u4402', gitlab: { id: 4402, username: 'victor', scope: SCOPE, groups: [{ ...GROUP, accessLevel: 30 }] } };

let hub: FakeCollabHub;
let gitlab: FakeGitLab;

function gitAvailable(): boolean {
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

beforeAll(async () => {
  const root = join(e2eWorkspaceRoot(), '.tmp', 'e2e', `fake-gitlab-publish-${process.pid}`);
  gitlab = await startFakeGitLab({ root: join(root, 'gitlab'), validTokens: fakeHubTokenResolver([{ memberId: 'mem-u', userId: 'user-u', gitlabId: 4401, username: 'ursula' }, { memberId: 'mem-v', userId: 'user-v', gitlabId: 4402, username: 'victor' }]) });
  gitlab.addGroup({ id: GROUP_ID, fullPath: GROUP.fullPath, members: { 4401: 40, 4402: 30 } });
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

describe.skipIf(!gitAvailable())('publish to the team version under requires_approval (E-1)', () => {
  test('[P1] U publish → MR, no merge; U self-approve → still none; V approves → U publish → merged with sha precondition under U\'s token; V untouched', async () => {
    const suite = await createSmokeSuite('gitlab-publish');
    const fakeAgents = await createFakeAgentRuntimes({ root: join(suite.scratchDir, 'fake-agents'), runtimeIds: ['codex'] });
    await suite.with.toolsDev(async ({ webUrl }) => {
      const publicOrigin = new URL(webUrl).origin;
      const u = await browserLogin(webUrl, MEMBER_U.memberId, hub);
      const sameOrigin = { origin: publicOrigin, 'content-type': 'application/json' };
      const headersU = { cookie: u.jar.header(), origin: publicOrigin, 'content-type': 'application/json', 'x-od-workspace-id': WORKSPACE_ID, 'x-od-workspace-member-id': MEMBER_U.memberId };
      const putConfig = await u.jar.fetch(new URL('/api/app-config', webUrl), {
        method: 'PUT', headers: sameOrigin,
        body: JSON.stringify({ agentCliEnv: { codex: fakeAgents.codex.env }, onboardingCompleted: true, telemetry: { artifactManifest: true, content: false, metrics: false } }),
      });
      expect(putConfig.status, await putConfig.clone().text()).toBe(200);
      hub.setSecret(MEMBER_U.memberId, 'OPENAI_API_KEY', 'sk-U-gitlab-publish-0001');
      const tokenU4 = hub.gitlabTokenFor(MEMBER_U.memberId).slice(0, 4);
      const tokenV = hub.gitlabTokenFor(MEMBER_V.memberId);

      // --- scaffold in the group, run once so the own line is ahead ------------------------
      const scaffolded = await scaffoldProject({ webUrl, headers: headersU, name: 'Team Site', namespace: { groupId: GROUP_ID } });
      expect(scaffolded.status.scaffold).toMatchObject({ state: 'ready' });
      const projectId = scaffolded.projectId;
      const path = scaffolded.gitlab.pathWithNamespace;
      expect(path).toBe(`${GROUP.fullPath}/team-site`);
      const ownRef = 'refs/heads/od/4401-ursula/main';
      const mainBefore = await gitlab.headOf(path, 'refs/heads/main');
      const fakeProject = gitlab.projects().find((p) => p.pathWithNamespace === path)!;

      const { conversation } = await requestJson<{ conversation: { id: string } }>(webUrl, `/api/projects/${projectId}/conversations`, { headers: headersU, body: { title: 'publish' } });
      const startedAt = Date.now();
      const assistantMessageId = `assistant-${startedAt}-${randomUUID().slice(0, 6)}`;
      const message = 'Generate the deterministic artifact from the plan document';
      await saveMessage(webUrl, projectId, conversation.id, { content: message, createdAt: startedAt, id: `user-${startedAt}`, role: 'user' }, headersU);
      await saveMessage(webUrl, projectId, conversation.id, { agentId: 'codex', agentName: 'Codex', content: '', createdAt: startedAt, events: [], id: assistantMessageId, role: 'assistant', runStatus: 'running', startedAt }, headersU);
      const { runId } = await startRun(webUrl, {
        agentId: 'codex', assistantMessageId, clientRequestId: `req-${startedAt}`, conversationId: conversation.id,
        designSystemId: null, message, model: 'default', projectId, reasoning: 'default', skillId: null,
      }, headersU);
      const run = await waitForRunTerminal(webUrl, runId, { headers: headersU, timeoutMs: 120_000 });
      expect(run.status, JSON.stringify(run)).toBe('succeeded');
      // The post-run push is detached from the run's terminal frame: wait for the chip.
      const pushDeadline = Date.now() + 20_000;
      let sync = await requestJson<{ sync: { state: string; lastPushVersionId: string | null } }>(webUrl, `/api/projects/${projectId}/gitlab/status`, { headers: headersU });
      while (Date.now() < pushDeadline && !(sync.sync.state === 'pushed' && sync.sync.lastPushVersionId !== mainBefore)) {
        await new Promise((r) => setTimeout(r, 250));
        sync = await requestJson(webUrl, `/api/projects/${projectId}/gitlab/status`, { headers: headersU });
      }
      const ownHead = await gitlab.headOf(path, ownRef);
      expect(ownHead).not.toBe(mainBefore);
      expect(sync.sync).toMatchObject({ state: 'pushed', lastPushVersionId: ownHead });

      // --- preflight: ahead 1, no clashes, policy requires_approval/1, no review yet ----------
      const pre = await requestJson<PublishPreflight>(webUrl, `/api/projects/${projectId}/publish/preflight`, { headers: headersU, body: {} });
      expect(pre).toMatchObject({ ownHead, teamHead: mainBefore, aheadOfTeam: 1, behindTeam: 0, clashes: [], policy: { mergePolicy: 'requires_approval', requiredApprovals: 1 }, review: null });
      expect(pre.changes.map((c) => c.path)).toContain('index.html');
      expect(pre.changes.find((c) => c.path === 'index.html')).toMatchObject({ status: 'A', kind: 'page' });
      expect(JSON.stringify(pre)).not.toContain(suite.dataDir);

      // --- publish #1 → MR opened, zero merges -------------------------------------------------
      const first = await requestJson<PublishResult>(webUrl, `/api/projects/${projectId}/publish`, { headers: headersU, body: { title: 'Team site v1', note: 'first cut', expectedOwnHead: ownHead } });
      expect(first).toMatchObject({ kind: 'in_review', approvals: { required: 1, current: 0 } });
      const iid = (first as { iid: number }).iid;
      expect(gitlab.mergeLog).toEqual([]);
      const mr = gitlab.mergeRequests().find((m) => m.iid === iid)!;
      expect(mr).toMatchObject({ source_branch: 'od/4401-ursula/main', target_branch: 'main', title: 'Team site v1', state: 'opened', author: { id: 4401 } });
      expect(mr.description).toContain('first cut');
      expect((first as { webUrl: string }).webUrl).toBe(`${gitlab.url}/${path}/-/merge_requests/${iid}`);
      expect(await gitlab.headOf(path, 'refs/heads/main')).toBe(mainBefore);
      const mrCreate = gitlab.requestLog.find((r) => r.method === 'POST' && r.path === `/api/v4/projects/${fakeProject.id}/merge_requests`);
      expect(mrCreate?.token4).toBe(tokenU4);
      // Status remembers the open review without any network call.
      const requestsBefore = gitlab.requestLog.length;
      const status1 = await requestJson<{ review: { iid: number } | null }>(webUrl, `/api/projects/${projectId}/gitlab/status`, { headers: headersU });
      expect(status1.review).toEqual({ iid });
      expect(gitlab.requestLog.length).toBe(requestsBefore);

      // --- U self-approves on GitLab → publish still in_review (author excluded) ---------------
      const selfApprove = await fetch(`${gitlab.url}/api/v4/projects/${fakeProject.id}/merge_requests/${iid}/approve`, { method: 'POST', headers: { authorization: `Bearer ${hub.gitlabTokenFor(MEMBER_U.memberId)}` } });
      expect(selfApprove.status).toBe(201);
      const second = await requestJson<PublishResult>(webUrl, `/api/projects/${projectId}/publish`, { headers: headersU, body: { expectedOwnHead: ownHead } });
      expect(second).toMatchObject({ kind: 'review_updated', iid, approvals: { required: 1, current: 0 } });
      expect(gitlab.mergeLog).toEqual([]);
      expect(gitlab.mergeRequests().filter((m) => m.project === path)).toHaveLength(1); // no duplicate MR

      // --- V approves (GitLab side) → U publishes → merged ----------------------------------------
      const vApprove = await fetch(`${gitlab.url}/api/v4/projects/${fakeProject.id}/merge_requests/${iid}/approve`, { method: 'POST', headers: { authorization: `Bearer ${tokenV}` } });
      expect(vApprove.status).toBe(201);
      const pre2 = await requestJson<PublishPreflight>(webUrl, `/api/projects/${projectId}/publish/preflight`, { headers: headersU, body: {} });
      expect(pre2.review).toMatchObject({ iid, approvals: 1, required: 1, canMerge: true });
      const third = await requestJson<PublishResult>(webUrl, `/api/projects/${projectId}/publish`, { headers: headersU, body: { expectedOwnHead: ownHead } });
      expect(third).toMatchObject({ kind: 'merged', iid });
      const mergeCommit = (third as { mergeCommit: string }).mergeCommit;
      expect(gitlab.mergeLog).toEqual([{ iid, token4: tokenU4, sha: ownHead }]);
      const mergeReq = gitlab.requestLog.find((r) => r.method === 'PUT' && r.path === `/api/v4/projects/${fakeProject.id}/merge_requests/${iid}/merge`);
      expect(mergeReq?.body).toMatchObject({ sha: ownHead, squash: false });
      const mainAfter = await gitlab.headOf(path, 'refs/heads/main');
      expect(mainAfter).toBe(mergeCommit);
      expect(mainAfter).not.toBe(mainBefore);
      const parents = execFileSync('git', ['rev-list', '--parents', '-1', mainAfter], { cwd: fakeProject.bareDir, encoding: 'utf8' }).trim().split(' ');
      expect(parents.slice(1).sort()).toEqual([mainBefore, ownHead].sort());
      // Squash never: the run's own commit stays reachable and its trailer is intact.
      const firstParentLog = execFileSync('git', ['log', '--first-parent', '--format=%B', mainAfter], { cwd: fakeProject.bareDir, encoding: 'utf8' });
      expect(firstParentLog).toContain(`See merge request !${iid}`);
      expect(execFileSync('git', ['log', '--format=%B', mainAfter], { cwd: fakeProject.bareDir, encoding: 'utf8' })).toContain(`OD-Run-Id: ${runId}`);
      expect(gitlab.mergeRequests().find((m) => m.iid === iid)?.state).toBe('merged');
      // The own line is still there (never deleted) and the daemon's team head advanced.
      expect(await gitlab.headOf(path, ownRef)).toBe(ownHead);
      const pre3 = await requestJson<PublishPreflight>(webUrl, `/api/projects/${projectId}/publish/preflight`, { headers: headersU, body: {} });
      expect(pre3).toMatchObject({ teamHead: mainAfter, aheadOfTeam: 0, review: null });
      const status2 = await requestJson<{ review: { iid: number } | null; defaultBranchHead: string | null }>(webUrl, `/api/projects/${projectId}/gitlab/status`, { headers: headersU });
      expect(status2.review).toBeNull();
      expect(status2.defaultBranchHead).toBe(mainAfter);
      // Nothing to publish now.
      expect(await requestJson<PublishResult>(webUrl, `/api/projects/${projectId}/publish`, { headers: headersU, body: { expectedOwnHead: ownHead } })).toEqual({ kind: 'nothing_to_publish' });

      // --- every daemon-made GitLab write rode U's token; V has no tree -----------------------------
      const writes = gitlab.requestLog.filter((r) => r.token4 !== null && r.token4 !== tokenV.slice(0, 4) && (r.method !== 'GET'));
      expect(writes.every((r) => r.token4 === tokenU4)).toBe(true);
      expect(gitlab.pushLog.every((p) => p.token4 === tokenU4 && p.result === 'ok')).toBe(true);
      expect(existsSync(join(suite.dataDir, 'users', 'user-v'))).toBe(false);
    }, {
      env: (ports) => multiUserDaemonEnv(hub, ports.webPort, { OD_GITLAB_ALLOW_INSECURE_TEST: '1' }),
    });
  }, 300_000);
});
