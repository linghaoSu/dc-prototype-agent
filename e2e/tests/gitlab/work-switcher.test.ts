// @vitest-environment node

// F14e E-work / E-sweep — against a real daemon + fake hub + fake GitLab, two
// members A (Ursula, Maintainer) and B (Victor, Developer):
//   • A runs (mock CLI) → B's `/work` shows A's line after B's own fetch;
//   • B views A's line read-only: `GET /history/<A head>/raw/<page>` bytes equal
//     A's own `/raw/<page>`; B's `POST /files` while viewing lands on B's line;
//     B's `POST /gitlab/push { ref: A's }` → 403 GITLAB_BRANCH_NOT_OWNED;
//   • A heartbeats `mode:'editing'` on A's line → B's `/work` shows the presence;
//     B `copy-page` from A's line → `needsAcknowledgement`, then success on B's
//     own line; A's line sha is unchanged throughout;
//   • B's comment made on A's line is invisible on B's own line;
//   • E-sweep: A stops heartbeating; after the hub TTL (`advancePresenceClock`)
//     B's `/work` presence for A's line is empty; no route errored meanwhile.

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { CopyPagesResult, PreviewComment, ProjectHistoryResponse, ProjectWorkResponse } from '@open-design/contracts';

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
const GROUP = { id: GROUP_ID, fullPath: 'switchers', fullName: 'Switchers', accessLevel: 40 };
const MEMBER_U = { controlKey: 'odc_' + 'u'.repeat(40), memberId: 'mem-u', name: 'Ursula', role: 'owner' as const, userId: 'user-u', email: 'u@example.test', personalWorkspaceId: 'u4501', gitlab: { id: 4501, username: 'ursula', scope: SCOPE, groups: [GROUP] } };
const MEMBER_V = { controlKey: 'odc_' + 'v'.repeat(40), memberId: 'mem-v', name: 'Victor', role: 'member' as const, userId: 'user-v', email: 'v@example.test', personalWorkspaceId: 'u4502', gitlab: { id: 4502, username: 'victor', scope: SCOPE, groups: [{ ...GROUP, accessLevel: 30 }] } };
const A_LINE = 'od/4501-ursula/main';
const B_LINE = 'od/4502-victor/main';
const PRESENCE_TTL_MS = 3_000;

let hub: FakeCollabHub;
let gitlab: FakeGitLab;

function gitAvailable(): boolean {
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

beforeAll(async () => {
  const root = join(e2eWorkspaceRoot(), '.tmp', 'e2e', `fake-gitlab-work-${process.pid}`);
  gitlab = await startFakeGitLab({ root: join(root, 'gitlab'), validTokens: fakeHubTokenResolver([{ memberId: 'mem-u', userId: 'user-u', gitlabId: 4501, username: 'ursula' }, { memberId: 'mem-v', userId: 'user-v', gitlabId: 4502, username: 'victor' }]) });
  gitlab.addGroup({ id: GROUP_ID, fullPath: GROUP.fullPath, members: { 4501: 40, 4502: 30 } });
  hub = await startFakeCollabHub({
    root: join(root, 'hub'),
    workspaceId: WORKSPACE_ID,
    workspaceName: GROUP.fullName,
    clients: [MEMBER_U, MEMBER_V],
    includePersonalWorkspace: true,
    presenceTtlMs: PRESENCE_TTL_MS,
    auth: { allowedRedirectOrigins: [], gitlabUrl: gitlab.url },
  });
});

afterAll(async () => {
  await hub?.close();
  await gitlab?.close();
});

describe.skipIf(!gitAvailable())('work switcher, presence and comments by line (E-work, E-sweep)', () => {
  test('[P1] B sees A\'s line, views it read-only, cannot write to it, copies a page after acknowledging A\'s presence, comments stay on A\'s line, presence expires on the TTL', async () => {
    const suite = await createSmokeSuite('gitlab-work-switcher');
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
      hub.setSecret(MEMBER_U.memberId, 'OPENAI_API_KEY', 'sk-U-gitlab-work-0001');

      // --- A scaffolds and runs once (own line ahead of the team) ------------------------------
      const scaffolded = await scaffoldProject({ webUrl, headers: headersU, name: 'Team Site', namespace: { groupId: GROUP_ID } });
      expect(scaffolded.status.scaffold).toMatchObject({ state: 'ready' });
      const projectId = scaffolded.projectId;
      const path = scaffolded.gitlab.pathWithNamespace;
      const mainHead = await gitlab.headOf(path, 'refs/heads/main');
      const { conversation } = await requestJson<{ conversation: { id: string } }>(webUrl, `/api/projects/${projectId}/conversations`, { headers: headersU, body: { title: 'work' } });
      const startedAt = Date.now();
      const assistantMessageId = `assistant-${startedAt}-${randomUUID().slice(0, 6)}`;
      const message = 'Generate the deterministic artifact from the plan document';
      await saveMessage(webUrl, projectId, conversation.id, { content: message, createdAt: startedAt, id: `user-${startedAt}`, role: 'user' }, headersU);
      await saveMessage(webUrl, projectId, conversation.id, { agentId: 'codex', agentName: 'Codex', content: '', createdAt: startedAt, events: [], id: assistantMessageId, role: 'assistant', runStatus: 'running', startedAt }, headersU);
      const { runId } = await startRun(webUrl, { agentId: 'codex', assistantMessageId, clientRequestId: `req-${startedAt}`, conversationId: conversation.id, designSystemId: null, message, model: 'default', projectId, reasoning: 'default', skillId: null }, headersU);
      const run = await waitForRunTerminal(webUrl, runId, { headers: headersU, timeoutMs: 120_000 });
      expect(run.status, JSON.stringify(run)).toBe('succeeded');
      const pushDeadline = Date.now() + 20_000;
      let aHead = await gitlab.headOf(path, 'refs/heads/main');
      while (Date.now() < pushDeadline) {
        try { aHead = await gitlab.headOf(path, `refs/heads/${A_LINE}`); if (aHead !== mainHead) break; } catch { /* not pushed yet */ }
        await new Promise((r) => setTimeout(r, 250));
      }
      expect(aHead).not.toBe(mainHead);

      // A shares the project with the team (the GitLab group already admits B; the daemon's own gate must too).
      const share = await u.jar.fetch(new URL(`/api/workspaces/${WORKSPACE_ID}/projects/${projectId}/move`, webUrl), { method: 'POST', headers: headersU, body: JSON.stringify({ visibility: 'team' }) });
      expect(share.status, await share.clone().text()).toBe(200);

      // --- B opens the project (own clone + first fetch) and reads /work ----------------------------
      const fetchV = await requestJson<{ fetched: boolean }>(webUrl, `/api/projects/${projectId}/gitlab/fetch`, { headers: headersV, body: { force: true } });
      expect(fetchV.fetched).toBe(true);
      const workV = await requestJson<ProjectWorkResponse>(webUrl, `/api/projects/${projectId}/work`, { headers: headersV });
      expect(workV.team.head?.versionId).toBe(mainHead);
      const aLine = workV.teammates.find((l) => l.ref === A_LINE);
      expect(aLine, JSON.stringify(workV)).toBeTruthy();
      expect(aLine).toMatchObject({ kind: 'teammate', aheadOfTeam: 1, behindTeam: 0, mergedInto: null });
      expect(aLine!.head?.versionId).toBe(aHead);
      expect(aLine!.owner?.displayName).toBe('ursula');
      expect(JSON.stringify(workV)).not.toContain(suite.dataDir);
      expect(JSON.stringify(workV)).not.toMatch(/glpat-/u);

      // --- B views A's line read-only: history?ref= and raw bytes from B's own clone -------------------
      const theirs = await requestJson<ProjectHistoryResponse>(webUrl, `/api/projects/${projectId}/history?ref=${encodeURIComponent(A_LINE)}`, { headers: headersV });
      expect(theirs.available && theirs.readOnly).toBe(true);
      expect(theirs.versions[0]!.versionId).toBe(aHead);
      const page = theirs.versions[0]!.files.pages[0] ?? 'index.html';
      const rawB = await v.jar.fetch(new URL(`/api/projects/${projectId}/history/${aHead}/raw/${page}`, webUrl), { headers: headersV });
      expect(rawB.status).toBe(200);
      const rawBBytes = await rawB.text();
      const rawA = await u.jar.fetch(new URL(`/api/projects/${projectId}/raw/${page}`, webUrl), { headers: headersU });
      expect(rawA.status).toBe(200);
      expect(rawBBytes).toBe(await rawA.text());

      // --- §5.2: B's ref-less write while "viewing" A lands on B's line; a ref-bearing write → 403 ----
      const viewing = { ...headersV, 'x-od-viewing-ref': A_LINE };
      const write = await v.jar.fetch(new URL(`/api/projects/${projectId}/files`, webUrl), { method: 'POST', headers: viewing, body: JSON.stringify({ name: 'note-from-b.html', content: '<h1>b</h1>' }) });
      expect([200, 201], await write.clone().text()).toContain(write.status);
      const pushA = await v.jar.fetch(new URL(`/api/projects/${projectId}/gitlab/push`, webUrl), { method: 'POST', headers: viewing, body: JSON.stringify({ ref: A_LINE }) });
      expect(pushA.status).toBe(403);
      expect(((await pushA.json()) as { error: { code: string } }).error.code).toBe('GITLAB_BRANCH_NOT_OWNED');
      expect(await gitlab.headOf(path, `refs/heads/${A_LINE}`)).toBe(aHead);

      // --- presence: A heartbeats editing on A's line → B's /work shows it ---------------------------
      const hbA = await u.jar.fetch(new URL(`/api/projects/${projectId}/presence/heartbeat`, webUrl), { method: 'POST', headers: headersU, body: JSON.stringify({ memberId: MEMBER_U.memberId, name: 'Ursula', clientId: 'tab-a', sequence: 1, ref: A_LINE, mode: 'editing' }) });
      expect(hbA.status, await hbA.clone().text()).toBe(200);
      const hbB = await v.jar.fetch(new URL(`/api/projects/${projectId}/presence/heartbeat`, webUrl), { method: 'POST', headers: headersV, body: JSON.stringify({ memberId: MEMBER_V.memberId, name: 'Victor', clientId: 'tab-b', sequence: 1, ref: A_LINE, mode: 'viewing' }) });
      expect(hbB.status).toBe(200);
      const roster = (await hbB.json()) as { present: Array<{ memberId: string; ref?: string | null; mode?: string }> };
      expect(roster.present.find((m) => m.memberId === MEMBER_U.memberId)).toMatchObject({ ref: A_LINE, mode: 'editing' });
      const presenceDeadline = Date.now() + 10_000;
      let workV2 = await requestJson<ProjectWorkResponse>(webUrl, `/api/projects/${projectId}/work`, { headers: headersV });
      while (Date.now() < presenceDeadline && !workV2.teammates.find((l) => l.ref === A_LINE)?.presence.some((p) => p.memberId === MEMBER_U.memberId && p.mode === 'editing')) {
        await new Promise((r) => setTimeout(r, 250));
        workV2 = await requestJson(webUrl, `/api/projects/${projectId}/work`, { headers: headersV });
      }
      expect(workV2.teammates.find((l) => l.ref === A_LINE)!.presence).toEqual(expect.arrayContaining([expect.objectContaining({ memberId: MEMBER_U.memberId, mode: 'editing' })]));

      // --- copy-page: soft lock then success on B's own line; A's line unchanged --------------------------
      // `WORK_LINE_BUSY` is the F14d "try again in a moment" answer while B's own push (after the file write above) drains.
      const copyPage = async (body: Record<string, unknown>): Promise<CopyPagesResult> => {
        const deadline = Date.now() + 20_000;
        for (;;) {
          const res = await v.jar.fetch(new URL(`/api/projects/${projectId}/work/copy-page`, webUrl), { method: 'POST', headers: headersV, body: JSON.stringify(body) });
          const text = await res.text();
          if (res.ok) return JSON.parse(text) as CopyPagesResult;
          if (res.status === 409 && text.includes('WORK_LINE_BUSY') && Date.now() < deadline) { await new Promise((r) => setTimeout(r, 250)); continue; }
          throw new Error(`copy-page → ${res.status}: ${text.slice(0, 300)}`);
        }
      };
      const bBefore = await gitlab.headOf(path, `refs/heads/${B_LINE}`).catch(() => null);
      const ask = await copyPage({ fromRef: A_LINE, paths: [page] });
      expect(ask).toMatchObject({ needsAcknowledgement: true });
      expect((ask as { presence: Array<{ memberId: string }> }).presence.map((p) => p.memberId)).toContain(MEMBER_U.memberId);
      const copied = await copyPage({ fromRef: A_LINE, paths: [page], acknowledgePresence: true });
      expect(copied).toMatchObject({ copied: [page] });
      const copiedVersion = (copied as { version: { versionId: string; kind: string; restoredFrom?: { versionId: string } } }).version;
      expect(copiedVersion.kind).toBe('revert');
      expect(copiedVersion.restoredFrom?.versionId).toBe(aHead);
      const bPushDeadline = Date.now() + 20_000;
      let bHead: string | null = null;
      while (Date.now() < bPushDeadline) {
        try { bHead = await gitlab.headOf(path, `refs/heads/${B_LINE}`); if (bHead === copiedVersion.versionId) break; } catch { /* not yet */ }
        await new Promise((r) => setTimeout(r, 250));
      }
      expect(bHead).toBe(copiedVersion.versionId);
      expect(bHead).not.toBe(bBefore);
      expect(await gitlab.headOf(path, `refs/heads/${A_LINE}`)).toBe(aHead);
      const rawCopied = await v.jar.fetch(new URL(`/api/projects/${projectId}/raw/${page}`, webUrl), { headers: headersV });
      expect(await rawCopied.text()).toBe(rawBBytes);

      // --- comments by line: B's comment on A's line is invisible on B's own line ---------------------
      const { conversation: convV } = await requestJson<{ conversation: { id: string } }>(webUrl, `/api/projects/${projectId}/conversations`, { headers: headersV, body: { title: 'review' } });
      const target = { filePath: page, elementId: 'hero', selector: '[data-od-id="hero"]', label: 'h1', text: 'Hero', htmlHint: '<h1>', position: { x: 0, y: 0, width: 0, height: 0 } };
      const made = await requestJson<{ comment: PreviewComment }>(webUrl, `/api/projects/${projectId}/conversations/${convV.id}/comments`, { headers: headersV, body: { target, note: 'on A', ref: A_LINE } });
      expect(made.comment.ref).toBe(A_LINE);
      const onA = await requestJson<{ comments: PreviewComment[] }>(webUrl, `/api/projects/${projectId}/conversations/${convV.id}/comments?ref=${encodeURIComponent(A_LINE)}`, { headers: headersV });
      expect(onA.comments.map((c) => c.id)).toContain(made.comment.id);
      const onB = await requestJson<{ comments: PreviewComment[] }>(webUrl, `/api/projects/${projectId}/conversations/${convV.id}/comments?ref=${encodeURIComponent(B_LINE)}`, { headers: headersV });
      expect(onB.comments.map((c) => c.id)).not.toContain(made.comment.id);
      const mine = await requestJson<{ comments: PreviewComment[] }>(webUrl, `/api/projects/${projectId}/conversations/${convV.id}/comments`, { headers: headersV });
      expect(mine.comments.map((c) => c.id)).not.toContain(made.comment.id);

      // --- E-sweep: A stops heartbeating; after the TTL B's roster for A's line is empty ------------------
      // The hub's clock is aged without sleeping; the daemon's own mirror (same TTL, shortened for the test) ages for real.
      hub.advancePresenceClock(PRESENCE_TTL_MS + 1_000);
      await new Promise((r) => setTimeout(r, PRESENCE_TTL_MS + 500));
      const hbB2 = await v.jar.fetch(new URL(`/api/projects/${projectId}/presence/heartbeat`, webUrl), { method: 'POST', headers: headersV, body: JSON.stringify({ memberId: MEMBER_V.memberId, name: 'Victor', clientId: 'tab-b', sequence: 2, ref: B_LINE, mode: 'viewing' }) });
      expect(hbB2.status).toBe(200);
      const swept = (await hbB2.json()) as { present: Array<{ memberId: string }> };
      expect(swept.present.map((m) => m.memberId)).not.toContain(MEMBER_U.memberId);
      const sweepDeadline = Date.now() + 10_000;
      let workV3 = await requestJson<ProjectWorkResponse>(webUrl, `/api/projects/${projectId}/work`, { headers: headersV });
      while (Date.now() < sweepDeadline && workV3.teammates.find((l) => l.ref === A_LINE)?.presence.some((p) => p.memberId === MEMBER_U.memberId)) {
        await new Promise((r) => setTimeout(r, 250));
        workV3 = await requestJson(webUrl, `/api/projects/${projectId}/work`, { headers: headersV });
      }
      expect(workV3.teammates.find((l) => l.ref === A_LINE)!.presence.some((p) => p.memberId === MEMBER_U.memberId)).toBe(false);
      expect(await gitlab.headOf(path, `refs/heads/${A_LINE}`)).toBe(aHead);
    }, {
      env: (ports) => multiUserDaemonEnv(hub, ports.webPort, { OD_GITLAB_ALLOW_INSECURE_TEST: '1', OD_PRESENCE_TTL_MS: String(PRESENCE_TTL_MS) }),
    });
  }, 300_000);
});
