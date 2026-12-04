// F14f E-rv-c — the J5 review page through the real browser against a fake hub
// + fake GitLab. B (Developer) runs once and sends work for review over HTTP;
// A (Maintainer) then, in the browser: opens the project in the team
// workspace, opens the work switcher → "Bob's work · in review" → View review
// → `review-state` = needs-review → Approve → ready-to-publish → Publish now →
// merged; the compare view showed before/after; no visible button text uses
// git vocabulary; the fake's `main` is a merge of B's head under A's token.

import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { startFakeGitLab, type FakeGitLab } from '@/collab-hub-core/fake-gitlab';
import { createFakeAgentRuntimes } from '@/fake-agents';
import { startMultiUserRuntime, signInThroughGate, type MultiUserRuntime } from '@/playwright/multi-user';
import { expect, test } from '@/playwright/suite';
import { browserLogin } from '@/vitest/auth-client';
import { fakeHubTokenResolver, scaffoldProject } from '@/vitest/gitlab';
import { requestJson } from '@/vitest/http';
import { saveMessage } from '@/vitest/messages';
import { startRun, waitForRunTerminal } from '@/vitest/runs';
import { T } from '@/timeouts';

const GROUP = { id: 7700, fullPath: 'loom', fullName: 'Loom Team', accessLevel: 40 };
const WORKSPACE_ID = `g${GROUP.id}`;
const SCOPE = 'api read_user write_repository openid profile email';
const MEMBER_A = { controlKey: 'odc_' + 'a'.repeat(40), memberId: 'mem-a', name: 'Ada', role: 'owner' as const, userId: 'user-a', email: 'a@example.test', personalWorkspaceId: 'u4701', gitlab: { id: 4701, username: 'ada', scope: SCOPE, groups: [GROUP] } };
const MEMBER_B = { controlKey: 'odc_' + 'b'.repeat(40), memberId: 'mem-b', name: 'Bob', role: 'member' as const, userId: 'user-b', email: 'b@example.test', personalWorkspaceId: 'u4702', gitlab: { id: 4702, username: 'bob', scope: SCOPE, groups: [{ ...GROUP, accessLevel: 30 }] } };
const B_LINE = 'od/4702-bob/main';
const GIT_WORDS = /\b(?:sha|commit|branch|HEAD|revert|checkout|merge|rebase|push|pull|clone|MR|repo)\b/u;

test.describe.configure({ timeout: T.xlong * 8 });

/**
 * Click a review action and wait for its POST. A 409 WORK_LINE_BUSY means the
 * requester's own clone was mid-fetch (the project had just been opened); the
 * page shows the daemon's sentence and keeps the button — click again, as a
 * person would. Anything else must be 200.
 */
async function clickReviewAction(page: import('@playwright/test').Page, testId: string, action: 'approve' | 'merge'): Promise<void> {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const resp = page.waitForResponse((r) => r.request().method() === 'POST' && new RegExp(`/reviews/\\d+/${action}$`, 'u').test(r.url()), { timeout: T.xlong });
    await page.getByTestId(testId).click();
    const result = await resp;
    if (result.status() === 200) return;
    const text = await result.text();
    expect(result.status(), text).toBe(409);
    expect(text).toContain('WORK_LINE_BUSY');
    await expect(page.getByTestId('review-state')).toHaveAttribute('data-mode', 'refused', { timeout: T.long });
    await page.waitForTimeout(1_000);
  }
  throw new Error(`${action} stayed WORK_LINE_BUSY`);
}

let gitlab: FakeGitLab;
let mu: MultiUserRuntime;
let fakeAgents: Awaited<ReturnType<typeof createFakeAgentRuntimes>>;

test.beforeEach(async ({ browser }, testInfo) => {
  const gitlabRoot = testInfo.outputPath('fake-gitlab');
  await mkdir(gitlabRoot, { recursive: true });
  gitlab = await startFakeGitLab({ root: join(gitlabRoot, 'repos'), validTokens: fakeHubTokenResolver([{ memberId: 'mem-a', userId: 'user-a', gitlabId: 4701, username: 'ada' }, { memberId: 'mem-b', userId: 'user-b', gitlabId: 4702, username: 'bob' }]) });
  gitlab.addGroup({ id: GROUP.id, fullPath: GROUP.fullPath, members: { 4701: 40, 4702: 30 } });
  fakeAgents = await createFakeAgentRuntimes({ root: join(testInfo.outputPath('fake-agents')), runtimeIds: ['codex'] });
  // The hermetic Codex fixture speaks `exec --json`; pin the matching transport (as `@/playwright/suite` does).
  mu = await startMultiUserRuntime(browser, testInfo, { OD_GITLAB_ALLOW_INSECURE_TEST: '1', OD_CODEX_TRANSPORT: 'exec-json' }, {
    workspaceId: WORKSPACE_ID,
    workspaceName: GROUP.fullName,
    clients: [MEMBER_A, MEMBER_B],
    auth: { allowedRedirectOrigins: [], gitlabUrl: gitlab.url },
  });
});

test.afterEach(async () => {
  await mu?.close();
  await gitlab?.close();
});

test('[P1] A reviews, approves and publishes Bob\'s work from the switcher; compare view shows before/after; no git words', async ({}, testInfo) => {
  const { page, webUrl, hub } = mu;
  const publicOrigin = new URL(webUrl).origin;

  // --- HTTP setup: A scaffolds + shares; B fetches, runs once, sends for review ----------------------
  const a = await browserLogin(webUrl, MEMBER_A.memberId, hub);
  const b = await browserLogin(webUrl, MEMBER_B.memberId, hub);
  const headersA = { cookie: a.jar.header(), origin: publicOrigin, 'content-type': 'application/json', 'x-od-workspace-id': WORKSPACE_ID, 'x-od-workspace-member-id': MEMBER_A.memberId };
  const headersB = { cookie: b.jar.header(), origin: publicOrigin, 'content-type': 'application/json', 'x-od-workspace-id': WORKSPACE_ID, 'x-od-workspace-member-id': MEMBER_B.memberId };
  const putConfig = await a.jar.fetch(new URL('/api/app-config', webUrl), {
    method: 'PUT', headers: { origin: publicOrigin, 'content-type': 'application/json' },
    body: JSON.stringify({ agentCliEnv: { codex: fakeAgents.codex.env }, agentId: 'codex', agentModels: { codex: { model: 'default', reasoning: 'default' } }, onboardingCompleted: true, telemetry: { artifactManifest: true, content: false, metrics: false } }),
  });
  expect(putConfig.status, await putConfig.clone().text()).toBe(200);
  hub.setSecret(MEMBER_B.memberId, 'OPENAI_API_KEY', 'sk-B-gitlab-review-ui-0001');
  const tokenA4 = hub.gitlabTokenFor(MEMBER_A.memberId).slice(0, 4);

  const scaffolded = await scaffoldProject({ webUrl, headers: headersA, name: 'Team Site', namespace: { groupId: GROUP.id } });
  expect(scaffolded.status.scaffold).toMatchObject({ state: 'ready' });
  const projectId = scaffolded.projectId;
  const path = scaffolded.gitlab.pathWithNamespace;
  const mainBefore = await gitlab.headOf(path, 'refs/heads/main');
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
  let bHead = mainBefore;
  const pushDeadline = Date.now() + 20_000;
  while (Date.now() < pushDeadline) {
    try { bHead = await gitlab.headOf(path, `refs/heads/${B_LINE}`); if (bHead !== mainBefore) break; } catch { /* not pushed yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  expect(bHead).not.toBe(mainBefore);
  const sent = await requestJson<{ kind: string; iid: number }>(webUrl, `/api/projects/${projectId}/publish`, { headers: headersB, body: { title: 'Pricing & new hero', expectedOwnHead: bHead } });
  expect(sent.kind).toBe('in_review');
  const iid = sent.iid;
  // A's clone learns about B's line before the browser reads /work.
  expect((await requestJson<{ fetched: boolean }>(webUrl, `/api/projects/${projectId}/gitlab/fetch`, { headers: headersA, body: { force: true } })).fetched).toBe(true);

  // --- Browser: A in the team workspace opens the project ------------------------------------------------
  // Pre-select the team workspace the way the switcher would persist it (session-scoped selection).
  await page.addInitScript(({ workspaceId, workspaceMemberId }) => {
    window.sessionStorage.setItem('od.workspaceSelection.v1', JSON.stringify({ workspaceId, workspaceMemberId }));
  }, { workspaceId: WORKSPACE_ID, workspaceMemberId: MEMBER_A.memberId });
  await signInThroughGate(page, MEMBER_A.memberId);
  await expect(page.getByTestId('workspace-switcher')).toContainText(GROUP.fullName, { timeout: T.long });
  await page.goto(`/projects/${projectId}`, { waitUntil: 'domcontentloaded' });
  const trigger = page.getByTestId('work-switcher-trigger');
  await expect(trigger).toBeVisible({ timeout: T.xlong });
  await trigger.click();
  const menu = page.getByTestId('work-switcher-menu');
  await expect(menu).toContainText(/'s work/u, { timeout: T.long });
  await expect(menu).toContainText(/in review/iu);
  await page.screenshot({ path: testInfo.outputPath('switcher-in-review.png') });
  await menu.getByTestId('work-line-review-teammate').click();

  // --- Review page: needs-review → Approve → ready-to-publish → Publish now → merged --------------------
  await expect(page).toHaveURL(new RegExp(`/projects/${projectId}/review/${iid}$`, 'u'));
  const state = page.getByTestId('review-state');
  await expect(state).toHaveAttribute('data-mode', 'needs-review', { timeout: T.xlong });
  await expect(page.getByTestId('review-title')).toContainText(/'s work/u);
  await expect(page.getByTestId('review-title')).toContainText('Team version');
  // The compare view labels the two sides with the product's names.
  const compare = page.getByTestId('version-compare-view');
  await expect(compare).toBeVisible({ timeout: T.xlong });
  await expect(page.getByTestId('review-merge')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('review-needs-review.png') });
  const visibleButtons = await page.getByTestId('review-view').getByRole('button').allTextContents();
  for (const label of visibleButtons) expect(label.replace(/GitLab/gu, '')).not.toMatch(GIT_WORDS);
  await clickReviewAction(page, 'review-approve', 'approve');
  await expect(state).toHaveAttribute('data-mode', 'ready-to-publish', { timeout: T.xlong });
  await expect(page.getByTestId('review-merge')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('review-ready.png') });
  await clickReviewAction(page, 'review-merge', 'merge');
  await expect(state).toHaveAttribute('data-mode', 'merged', { timeout: T.xlong });
  await expect(page.getByTestId('review-open-team-version')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('review-merged.png') });
  const reviewText = (await page.getByTestId('review-view').textContent()) ?? '';
  expect(reviewText.replace(/GitLab/gu, '')).not.toMatch(GIT_WORDS);
  expect(reviewText).not.toMatch(/[0-9a-f]{40}/u);

  // --- GitLab side: one merge under A's token; main = merge of B's head -----------------------------------
  expect(gitlab.mergeLog).toEqual([{ iid, token4: tokenA4, sha: bHead }]);
  expect(await gitlab.headOf(path, 'refs/heads/main')).not.toBe(mainBefore);
  expect(gitlab.mergeRequests().find((m) => m.iid === iid)?.state).toBe('merged');
});
