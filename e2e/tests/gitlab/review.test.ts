// @vitest-environment node

// F14f E-rv-a/b — review, approve and publish inside Design Loom against a real
// daemon + fake hub + fake GitLab. B (Developer) runs once and publishes under
// `requires_approval/1` → `in_review`. A (Maintainer) lists it, GETs the DTO
// (merge base, compare handles, canApprove), approves and publishes through
// the review route: the fake's `main` becomes a merge commit whose second
// parent is B's head, `mergeLog` holds one entry under A's token, B's `/work`
// shows `mergedInto`. Inboxes: A got "sent for review", B got "approved" and
// "published". E-rv-b: B approving their own review is 403
// `REVIEW_SELF_APPROVAL` before any GitLab call; B's DTO says
// `canApprove:false, approvals.author:true`.

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { ProjectReview, ProjectReviewList, ProjectWorkResponse, PublishResult } from '@open-design/contracts';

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

const GROUP_ID = 7600;
const WORKSPACE_ID = `g${GROUP_ID}`;
const SCOPE = 'api read_user write_repository openid profile email';
const GROUP = { id: GROUP_ID, fullPath: 'reviewers', fullName: 'Reviewers', accessLevel: 40 };
const MEMBER_A = { controlKey: 'odc_' + 'a'.repeat(40), memberId: 'mem-a', name: 'Ada', role: 'owner' as const, userId: 'user-a', email: 'a@example.test', personalWorkspaceId: 'u4601', gitlab: { id: 4601, username: 'ada', scope: SCOPE, groups: [GROUP] } };
const MEMBER_B = { controlKey: 'odc_' + 'b'.repeat(40), memberId: 'mem-b', name: 'Bob', role: 'member' as const, userId: 'user-b', email: 'b@example.test', personalWorkspaceId: 'u4602', gitlab: { id: 4602, username: 'bob', scope: SCOPE, groups: [{ ...GROUP, accessLevel: 30 }] } };
const B_LINE = 'od/4602-bob/main';
const GIT_WORDS = /\b(?:sha|commit|branch|HEAD|revert|checkout|merge|rebase|push|pull|clone|MR|repo)\b/u;

let hub: FakeCollabHub;
let gitlab: FakeGitLab;

function gitAvailable(): boolean {
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

beforeAll(async () => {
  const root = join(e2eWorkspaceRoot(), '.tmp', 'e2e', `fake-gitlab-review-${process.pid}`);
  gitlab = await startFakeGitLab({ root: join(root, 'gitlab'), validTokens: fakeHubTokenResolver([{ memberId: 'mem-a', userId: 'user-a', gitlabId: 4601, username: 'ada' }, { memberId: 'mem-b', userId: 'user-b', gitlabId: 4602, username: 'bob' }]) });
  gitlab.addGroup({ id: GROUP_ID, fullPath: GROUP.fullPath, members: { 4601: 40, 4602: 30 } });
  hub = await startFakeCollabHub({
    root: join(root, 'hub'),
    workspaceId: WORKSPACE_ID,
    workspaceName: GROUP.fullName,
    clients: [MEMBER_A, MEMBER_B],
    includePersonalWorkspace: true,
    auth: { allowedRedirectOrigins: [], gitlabUrl: gitlab.url },
  });
});

afterAll(async () => {
  await hub?.close();
  await gitlab?.close();
});

describe.skipIf(!gitAvailable())('review, approve and publish inside Design Loom (E-rv)', () => {
  test('[P1] E-rv-a/b: B sends for review; B self-approve → 403; A lists, approves, publishes through the review; main = merge of B\'s head; inboxes filled', async () => {
    const suite = await createSmokeSuite('gitlab-review');
    const fakeAgents = await createFakeAgentRuntimes({ root: join(suite.scratchDir, 'fake-agents'), runtimeIds: ['codex'] });
    await suite.with.toolsDev(async ({ webUrl }) => {
      const publicOrigin = new URL(webUrl).origin;
      const a = await browserLogin(webUrl, MEMBER_A.memberId, hub);
      const b = await browserLogin(webUrl, MEMBER_B.memberId, hub);
      const sameOrigin = { origin: publicOrigin, 'content-type': 'application/json' };
      const headersA = { cookie: a.jar.header(), origin: publicOrigin, 'content-type': 'application/json', 'x-od-workspace-id': WORKSPACE_ID, 'x-od-workspace-member-id': MEMBER_A.memberId };
      const headersB = { cookie: b.jar.header(), origin: publicOrigin, 'content-type': 'application/json', 'x-od-workspace-id': WORKSPACE_ID, 'x-od-workspace-member-id': MEMBER_B.memberId };
      const putConfig = await a.jar.fetch(new URL('/api/app-config', webUrl), {
        method: 'PUT', headers: sameOrigin,
        body: JSON.stringify({ agentCliEnv: { codex: fakeAgents.codex.env }, onboardingCompleted: true, telemetry: { artifactManifest: true, content: false, metrics: false } }),
      });
      expect(putConfig.status, await putConfig.clone().text()).toBe(200);
      hub.setSecret(MEMBER_B.memberId, 'OPENAI_API_KEY', 'sk-B-gitlab-review-0001');
      const tokenA4 = hub.gitlabTokenFor(MEMBER_A.memberId).slice(0, 4);
      const tokenB4 = hub.gitlabTokenFor(MEMBER_B.memberId).slice(0, 4);

      // --- A scaffolds in the group and shares; B opens, runs once, sends for review ------------
      const scaffolded = await scaffoldProject({ webUrl, headers: headersA, name: 'Team Site', namespace: { groupId: GROUP_ID } });
      expect(scaffolded.status.scaffold).toMatchObject({ state: 'ready' });
      const projectId = scaffolded.projectId;
      const path = scaffolded.gitlab.pathWithNamespace;
      const mainBefore = await gitlab.headOf(path, 'refs/heads/main');
      const fakeProject = gitlab.projects().find((p) => p.pathWithNamespace === path)!;
      const share = await a.jar.fetch(new URL(`/api/workspaces/${WORKSPACE_ID}/projects/${projectId}/move`, webUrl), { method: 'POST', headers: headersA, body: JSON.stringify({ visibility: 'team' }) });
      expect(share.status, await share.clone().text()).toBe(200);
      expect((await requestJson<{ fetched: boolean }>(webUrl, `/api/projects/${projectId}/gitlab/fetch`, { headers: headersB, body: { force: true } })).fetched).toBe(true);

      const { conversation } = await requestJson<{ conversation: { id: string } }>(webUrl, `/api/projects/${projectId}/conversations`, { headers: headersB, body: { title: 'review' } });
      const startedAt = Date.now();
      const assistantMessageId = `assistant-${startedAt}-${randomUUID().slice(0, 6)}`;
      const message = 'Generate the deterministic artifact from the plan document';
      await saveMessage(webUrl, projectId, conversation.id, { content: message, createdAt: startedAt, id: `user-${startedAt}`, role: 'user' }, headersB);
      await saveMessage(webUrl, projectId, conversation.id, { agentId: 'codex', agentName: 'Codex', content: '', createdAt: startedAt, events: [], id: assistantMessageId, role: 'assistant', runStatus: 'running', startedAt }, headersB);
      const { runId } = await startRun(webUrl, { agentId: 'codex', assistantMessageId, clientRequestId: `req-${startedAt}`, conversationId: conversation.id, designSystemId: null, message, model: 'default', projectId, reasoning: 'default', skillId: null }, headersB);
      const run = await waitForRunTerminal(webUrl, runId, { headers: headersB, timeoutMs: 120_000 });
      expect(run.status, JSON.stringify(run)).toBe('succeeded');
      const pushDeadline = Date.now() + 20_000;
      let bHead = mainBefore;
      while (Date.now() < pushDeadline) {
        try { bHead = await gitlab.headOf(path, `refs/heads/${B_LINE}`); if (bHead !== mainBefore) break; } catch { /* not pushed yet */ }
        await new Promise((r) => setTimeout(r, 250));
      }
      expect(bHead).not.toBe(mainBefore);

      const sent = await requestJson<PublishResult>(webUrl, `/api/projects/${projectId}/publish`, { headers: headersB, body: { title: 'Team site v1', note: 'first cut', expectedOwnHead: bHead } });
      expect(sent).toMatchObject({ kind: 'in_review', approvals: { required: 1, current: 0 } });
      const iid = (sent as { iid: number }).iid;
      expect(gitlab.mergeLog).toEqual([]);

      // --- A's inbox: "sent for review" (hub message-center through the daemon proxy) --------------------
      const inboxA = await requestJson<{ messages: Array<{ typeName: string; messageKey: string | null; ctaUrl: string | null; payload?: Record<string, unknown> }> }>(webUrl, '/api/message-center/messages?filter=all&limit=50', { headers: headersA });
      const openedRow = inboxA.messages.find((m) => m.messageKey === `review:${projectId}:${iid}:opened`);
      expect(openedRow, JSON.stringify(inboxA)).toBeTruthy();
      expect(openedRow).toMatchObject({ typeName: 'review', ctaUrl: `/projects/${projectId}/review/${iid}`, payload: { kind: 'opened', iid, projectId } });
      expect(hub.messagesFor(MEMBER_B.memberId).filter((m) => m.messageKey?.endsWith(':opened'))).toHaveLength(0);

      // --- E-rv-b: B approving their own review → 403 before any GitLab call; B's DTO knows it is the author ---
      const approvalsBefore = gitlab.requestLog.filter((r) => r.method === 'POST' && r.path.endsWith(`/merge_requests/${iid}/approve`)).length;
      const selfApprove = await b.jar.fetch(new URL(`/api/projects/${projectId}/reviews/${iid}/approve`, webUrl), { method: 'POST', headers: headersB, body: '{}' });
      expect(selfApprove.status).toBe(403);
      expect(await selfApprove.json()).toMatchObject({ error: { code: 'REVIEW_SELF_APPROVAL' } });
      expect(gitlab.requestLog.filter((r) => r.method === 'POST' && r.path.endsWith(`/merge_requests/${iid}/approve`)).length).toBe(approvalsBefore);
      const dtoB = await requestJson<ProjectReview>(webUrl, `/api/projects/${projectId}/reviews/${iid}`, { headers: headersB });
      expect(dtoB).toMatchObject({ iid, state: 'opened', canApprove: false, canMerge: false, approvals: { author: true, self: false, count: 0, required: 1 }, mergeBlockedBy: 'approvals' });

      // --- E-rv-a: A lists, reads the DTO, approves, publishes ----------------------------------------
      const list = await requestJson<ProjectReviewList>(webUrl, `/api/projects/${projectId}/reviews`, { headers: headersA });
      expect(list.reviews.map((r) => r.iid)).toEqual([iid]);
      expect(list.reviews[0]).toMatchObject({ state: 'opened', title: 'Team site v1', author: { gitlabId: 4602 }, line: { title: expect.stringMatching(/'s work$/u) } });
      const dtoA = await requestJson<ProjectReview>(webUrl, `/api/projects/${projectId}/reviews/${iid}`, { headers: headersA });
      expect(dtoA).toMatchObject({ iid, state: 'opened', mergeBase: mainBefore, lineHead: bHead, teamHead: mainBefore, canApprove: true, canUnapprove: false, canMerge: false, mergeBlockedBy: 'approvals', conflicts: { blocked: false, paths: [] }, approvals: { required: 1, count: 0, self: false, author: false } });
      expect(dtoA.changes.length).toBeGreaterThan(0);
      for (const c of dtoA.changes) {
        if (c.status === 'A') expect(c.compare).toEqual({ from: null, to: bHead });
        else if (c.status === 'D') expect(c.compare).toEqual({ from: mainBefore, to: null });
        else expect(c.compare).toEqual({ from: mainBefore, to: bHead });
      }
      const serialized = JSON.stringify(dtoA);
      expect(serialized).not.toContain(suite.dataDir);
      expect(serialized).not.toMatch(/glpat-/u);
      expect(serialized).not.toContain(B_LINE);

      const approved = await requestJson<ProjectReview>(webUrl, `/api/projects/${projectId}/reviews/${iid}/approve`, { headers: headersA, body: {} });
      expect(approved).toMatchObject({ canApprove: false, canUnapprove: true, canMerge: true, mergeBlockedBy: null, approvals: { count: 1, self: true, approvedBy: [{ gitlabId: 4601 }] } });
      const approveReq = gitlab.requestLog.filter((r) => r.method === 'POST' && r.path === `/api/v4/projects/${fakeProject.id}/merge_requests/${iid}/approve`);
      expect(approveReq.map((r) => r.token4)).toEqual([tokenA4]);

      const merged = await requestJson<ProjectReview>(webUrl, `/api/projects/${projectId}/reviews/${iid}/merge`, { headers: headersA, body: { expectedLineHead: bHead } });
      expect(merged).toMatchObject({ state: 'merged', canMerge: false, canApprove: false, mergeBlockedBy: 'merged' });
      expect(gitlab.mergeLog).toEqual([{ iid, token4: tokenA4, sha: bHead }]);
      const mainAfter = await gitlab.headOf(path, 'refs/heads/main');
      expect(mainAfter).not.toBe(mainBefore);
      const parents = execFileSync('git', ['rev-list', '--parents', '-1', mainAfter], { cwd: fakeProject.bareDir, encoding: 'utf8' }).trim().split(' ');
      expect(parents.slice(1)).toEqual([mainBefore, bHead]);
      expect(merged.teamHead).toBe(mainAfter);

      // --- B's /work sees the publication (after B's own clone fetches); B's inbox has approved + published ----
      expect((await requestJson<{ fetched: boolean }>(webUrl, `/api/projects/${projectId}/gitlab/fetch`, { headers: headersB, body: { force: true } })).fetched).toBe(true);
      const workB = await requestJson<ProjectWorkResponse>(webUrl, `/api/projects/${projectId}/work`, { headers: headersB });
      const mineB = workB.mine.find((l) => l.ref === B_LINE);
      expect(mineB, JSON.stringify(workB)).toBeTruthy();
      expect(mineB!.mergedInto?.versionId).toBe(mainAfter);
      expect(mineB!.publish).toBeNull();
      const inboxB = await requestJson<{ messages: Array<{ messageKey: string | null; payload?: Record<string, unknown> }> }>(webUrl, '/api/message-center/messages?filter=all&limit=50', { headers: headersB });
      const keysB = inboxB.messages.map((m) => m.messageKey);
      const approvedKey = keysB.find((k) => k?.startsWith(`review:${projectId}:${iid}:approved:`));
      expect(approvedKey, JSON.stringify(keysB)).toBeTruthy();
      expect(keysB).toContain(`review:${projectId}:${iid}:merged`);
      expect(keysB).not.toContain(`review:${projectId}:${iid}:opened`);
      expect(inboxB.messages.find((m) => m.messageKey === approvedKey)?.payload).toMatchObject({ kind: 'approved', actorName: expect.any(String), iid });
      // A's inbox never got approved/published (A was the actor).
      const inboxA2 = await requestJson<{ messages: Array<{ messageKey: string | null }> }>(webUrl, '/api/message-center/messages?filter=all&limit=50', { headers: headersA });
      expect(inboxA2.messages.map((m) => m.messageKey).some((k) => k?.startsWith(`review:${projectId}:${iid}:approved`))).toBe(false);

      // Every GitLab write rode the requester's token; the human-facing strings avoid git words.
      for (const r of gitlab.requestLog.filter((x) => x.method !== 'GET' && x.token4 !== null)) expect([tokenA4, tokenB4]).toContain(r.token4);
      for (const row of [...hub.messagesFor(MEMBER_A.memberId), ...hub.messagesFor(MEMBER_B.memberId)]) {
        expect(`${row.title} ${row.body}`.replace(/GitLab/gu, '')).not.toMatch(GIT_WORDS);
      }
    }, {
      env: (ports) => multiUserDaemonEnv(hub, ports.webPort, { OD_GITLAB_ALLOW_INSECURE_TEST: '1' }),
    });
  }, 300_000);
});
