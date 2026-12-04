// F14d E-2 — the New project "Where" picker on a multi-user daemon, driven
// through the real browser against a real native Hub + external fake GitLab:
//   1. U (Maintainer of one group, Developer of another) sees "Only me" plus
//      exactly the ≥ 40 team with its publishing policy in plain words;
//   2. a member whose GitLab grant has insufficient scope sees "Only me" and the
//      Connect hint (F14a consent path) instead of any team;
//   3. creating in the team renders the pending strip (step copy) and, once
//      the scaffold is ready, the project opens with the History panel headed
//      "Your work" — the team's own line, never "main".

import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ProjectHistoryResponse } from '@open-design/contracts';

import { startFakeGitLab, type FakeGitLab } from '@/collab-hub-core/fake-gitlab';
import { signInThroughNativeGitLab, startNativeGitLabRuntime } from '@/playwright/native-gitlab-runtime';
import { openNewProjectModal } from '@/playwright/rail';
import { clusterTest as test, expect } from '@/playwright/suite';
import { T } from '@/timeouts';

const GROUP_A = { id: 7500, fullPath: 'atlas', fullName: 'Atlas Team', accessLevel: 40 };
const GROUP_B = { id: 7501, fullPath: 'borealis', fullName: 'Borealis', accessLevel: 30 };
const WORKSPACE_ID = `g${GROUP_A.id}`;
const SUFFICIENT = 'api read_user write_repository openid profile email';
const INSUFFICIENT = 'read_user';
const MEMBER_U = { controlKey: 'odc_' + 'u'.repeat(40), memberId: 'mem-u', name: 'Ursula', role: 'owner' as const, userId: 'user-u', email: 'u@example.test', personalWorkspaceId: 'u4501', gitlab: { id: 4501, username: 'ursula', scope: SUFFICIENT, groups: [GROUP_A, GROUP_B] } };
const MEMBER_L = { controlKey: 'odc_' + 'l'.repeat(40), memberId: 'mem-l', name: 'Limited Lou', role: 'member' as const, userId: 'user-l', email: 'l@example.test', personalWorkspaceId: 'u4502', gitlab: { id: 4502, username: 'lou', scope: INSUFFICIENT, groups: [GROUP_A] } };

test.describe.configure({ timeout: T.xlong * 8 });

let gitlab: FakeGitLab;
let mu: Awaited<ReturnType<typeof startNativeGitLabRuntime>>;
let browserUserId: number | null = MEMBER_U.gitlab.id;
let pauseRepositoryCreation: (() => Promise<void>) | null = null;

test.beforeEach(async ({ browser }, testInfo) => {
  pauseRepositoryCreation = null;
  browserUserId = MEMBER_U.gitlab.id;
  const gitlabRoot = testInfo.outputPath('fake-gitlab');
  await mkdir(gitlabRoot, { recursive: true });
  gitlab = await startFakeGitLab({ root: join(gitlabRoot, 'repos'), validTokens: () => null, oauth: { users: [MEMBER_U, MEMBER_L].map((member) => ({ memberId: member.memberId, userId: member.gitlab.id, username: member.gitlab.username, name: member.name, email: member.email, scope: member.gitlab.scope })), browserUser: () => browserUserId }, beforeRequest: ({ method, path }) => method === 'POST' && path === '/api/v4/projects' ? pauseRepositoryCreation?.() : undefined });
  gitlab.addGroup({ id: GROUP_A.id, fullPath: GROUP_A.fullPath, fullName: GROUP_A.fullName, members: { 4501: 40, 4502: 40 } });
  gitlab.addGroup({ id: GROUP_B.id, fullPath: GROUP_B.fullPath, fullName: GROUP_B.fullName, members: { 4501: 30 } });
  mu = await startNativeGitLabRuntime(browser, testInfo, gitlab.url);
});

test.afterEach(async () => {
  const closed = await Promise.allSettled([mu?.close(), gitlab?.close()]);
  const failed = closed.find((result) => result.status === 'rejected');
  if (failed?.status === 'rejected') throw failed.reason;
});

test('[P1] picker lists only ≥ 40 teams with policy copy; insufficient scope shows the Connect hint; team create → pending strip → ready with "Your work"', async ({}, testInfo) => {
  const { page } = mu;
  await signInThroughNativeGitLab(page, testInfo, MEMBER_U.gitlab.id);

  // --- 1. U: "Only me" + Atlas (Maintainer); Borealis (Developer) absent --------------------
  await openNewProjectModal(page);
  await page.getByTestId('new-project-tab-prototype').click();
  const picker = page.getByTestId('gitlab-namespace-picker');
  await expect(picker).toHaveAttribute('data-state', 'ready', { timeout: T.long });
  const select = page.getByTestId('gitlab-namespace-select');
  const options = await select.locator('option').allTextContents();
  expect(options[0]).toMatch(/Only me/iu);
  expect(options[0]).toMatch(/publishes directly/iu);
  const teamOptions = await select.locator('option[data-testid="gitlab-namespace-group"]').allTextContents();
  expect(teamOptions).toHaveLength(1);
  expect(teamOptions[0]).toContain(GROUP_A.fullName);
  expect(teamOptions[0]).toMatch(/needs 1 approval/iu); // default group policy requires_approval/1
  expect(teamOptions.join('\n')).not.toContain(GROUP_B.fullName);
  // The picker asked the daemon for Maintainer-level teams with a fresh hub read.
  expect(gitlab.requestLog.some((r) => r.method === 'GET' && r.path === '/api/v4/groups')).toBe(true);

  // --- 3. create in Atlas → pending strip → ready → "Your work" -------------------------------
  await select.selectOption(`group:${GROUP_A.id}`);
  await page.getByTestId('new-project-name').fill('Atlas Landing');
  await page.getByTestId('create-project').click();
  const pending = page.getByTestId('project-creation-pending-view');
  await expect(pending).toBeVisible({ timeout: T.long });
  // The strip names a real step and never says GitLab/branch/sha.
  const strip = page.getByTestId('scaffold-pending');
  if (await strip.isVisible({ timeout: 2_000 }).catch(() => false)) {
    const stripText = (await strip.textContent()) ?? '';
    expect(stripText).not.toMatch(/gitlab|branch|commit|sha/iu);
  }
  await page.getByTestId('project-history-entry').click({ timeout: T.xlong });
  await expect(page.getByTestId('history-own-work-header')).toContainText('Your work', { timeout: T.xlong });
  await expect(page.getByTestId('history-own-work-header')).not.toContainText(/main|branch/iu);
  await expect(page.getByTestId('history-publish-to-team')).toBeVisible();
  // The fake holds the project in the group with `main` protected and U's own line.
  const project = gitlab.projects().find((p) => p.pathWithNamespace === `${GROUP_A.fullPath}/atlas-landing`);
  expect(project?.groupId).toBe(GROUP_A.id);
  expect(await gitlab.headOf(project!.pathWithNamespace, 'refs/heads/od/4501-ursula/main')).toBe(await gitlab.headOf(project!.pathWithNamespace, 'refs/heads/main'));

  // --- 2. insufficient scope: "Only me" + Connect hint, no teams ------------------------------------
  const insufficientContext = await page.context().browser()!.newContext({ baseURL: mu.webUrl });
  try {
    const insufficientPage = await insufficientContext.newPage();
    await insufficientPage.addInitScript(() => {
      const key = 'open-design:config';
      if (!window.localStorage.getItem(key)) {
        window.localStorage.setItem(key, JSON.stringify({ mode: 'daemon', agentId: 'claude', onboardingCompleted: true, apiKey: '', model: 'default', apiProtocol: 'anthropic', baseUrl: 'https://api.anthropic.com', agentCliEnv: {}, apiProtocolConfigs: {}, mediaProviders: {} }));
      }
    });
    browserUserId = MEMBER_L.gitlab.id;
    await signInThroughNativeGitLab(insufficientPage, testInfo, MEMBER_L.gitlab.id);
    await test.step('insufficient scope: open new project modal', () => openNewProjectModal(insufficientPage));
    await insufficientPage.getByTestId('new-project-tab-prototype').click({ timeout: T.long });
    const insufficientPicker = insufficientPage.getByTestId('gitlab-namespace-picker');
    await expect(insufficientPicker).toHaveAttribute('data-state', 'scope', { timeout: T.long });
    await expect(insufficientPage.getByTestId('gitlab-namespace-scope')).toContainText(/connect/iu);
    expect(await insufficientPage.getByTestId('gitlab-namespace-select').locator('option[data-testid="gitlab-namespace-group"]').count()).toBe(0);
    // Connect starts the F14a consent flow: the daemon mints an authorization URL at the hub.
    const consentReq = insufficientPage.waitForRequest((r) => r.method() === 'POST' && /\/api\/auth\/gitlab\/reconsent/u.test(r.url()), { timeout: T.long });
    await insufficientPage.getByTestId('gitlab-namespace-scope').getByRole('button').click({ timeout: T.long });
    await consentReq;
  } finally {
    await insufficientContext.close();
  }
});

test('[P1] create "Only me" (personal namespace) → pending → ready renders the project with History · Your work', async ({}, testInfo) => {
  const { page } = mu;
  await signInThroughNativeGitLab(page, testInfo, MEMBER_U.gitlab.id);
  await openNewProjectModal(page);
  await page.getByTestId('new-project-tab-prototype').click();
  const picker = page.getByTestId('gitlab-namespace-picker');
  // Wait for the teams list: "Only me" is the personal GitLab namespace only once it answered.
  await expect(picker).toHaveAttribute('data-state', 'ready', { timeout: T.long });
  await page.getByTestId('gitlab-namespace-select').selectOption('personal');
  await page.getByTestId('new-project-name').fill('Checkout redesign');
  const createReq = page.waitForRequest((r) => r.method() === 'POST' && /\/api\/projects$/u.test(r.url()), { timeout: T.long });
  await page.getByTestId('create-project').click();
  const body = (await createReq).postDataJSON() as { gitlab?: { namespace?: unknown } };
  expect(body.gitlab).toEqual({ namespace: 'personal' });
  await expect(page.getByTestId('project-creation-pending-view')).toBeVisible({ timeout: T.long });
  await page.screenshot({ path: testInfo.outputPath('scaffold-pending-personal.png') });
  // Diagnostic: if the scaffold fails, surface its code instead of a bare timeout.
  await expect.poll(async () => {
    const id = new URL(page.url()).pathname.split('/projects/')[1]?.split('/')[0];
    if (!id) return 'no-project-route';
    const status = await page.evaluate(async (pid) => {
      const r = await fetch(`/api/projects/${pid}/gitlab/status`);
      const j = await r.json();
      return JSON.stringify(j.scaffold ?? j.error ?? null);
    }, id);
    const parsed = JSON.parse(status) as { state?: string; step?: string; code?: string } | null;
    return parsed?.state === 'failed' ? `failed:${parsed.step}:${parsed.code}` : parsed?.state ?? status;
  }, { timeout: T.xlong }).toBe('ready');
  await expect(page.getByTestId('project-creation-pending-view')).toHaveCount(0, { timeout: T.xlong });
  // The repo exists under U's personal namespace with the daemon's bootstrap on main and both protections.
  const project = gitlab.projects().find((p) => p.pathWithNamespace === `${MEMBER_U.gitlab.username}/checkout-redesign`);
  expect(project).toBeTruthy();
  expect(await gitlab.headOf(project!.pathWithNamespace, 'refs/heads/od/4501-ursula/main')).toBe(await gitlab.headOf(project!.pathWithNamespace, 'refs/heads/main'));
  // History header speaks of "Your work" (the own line) and offers Publish to team; no git vocabulary.
  await page.getByTestId('project-history-entry').click({ timeout: T.xlong });
  await expect(page.getByTestId('history-own-work-header')).toContainText('Your work', { timeout: T.xlong });
  await expect(page.getByTestId('history-own-work-header')).not.toContainText(/main|branch/iu);
  await expect(page.getByTestId('history-publish-to-team')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('history-your-work-personal.png') });
});

// Existing project → new remote repository is a distinct cross-layer handoff.
// Files/history/connect/status all remain the real daemon APIs. Only the external
// GitLab creation step pauses so the real progress frame can be observed.
test('[P1] existing project creates a clearly named GitLab repository with its files and history intact', async ({}, testInfo) => {
  const { page } = mu;
  await page.addInitScript(() => {
    window.localStorage.setItem('open-design:locale', 'zh-CN');
    window.localStorage.setItem('open-design:locale-source', 'manual');
  });
  await signInThroughNativeGitLab(page, testInfo, MEMBER_U.gitlab.id);
  const projectId = `gitlab-connect-ui-${Date.now()}`;
  const directoryResponse = await page.request.get('/api/workspace/directory');
  expect(directoryResponse.ok(), await directoryResponse.text()).toBe(true);
  const directory = await directoryResponse.json() as { items: Array<{ workspaceId: string; workspaceMemberId: string }> };
  const original = directory.items.find((item) => item.workspaceId === MEMBER_U.personalWorkspaceId);
  const destinationWorkspace = directory.items.find((item) => item.workspaceId === WORKSPACE_ID);
  expect(original).toBeTruthy();
  expect(destinationWorkspace).toBeTruthy();
  const headers = { origin: new URL(mu.webUrl).origin, 'x-od-workspace-id': original!.workspaceId, 'x-od-workspace-member-id': original!.workspaceMemberId };
  const destinationHeaders = { ...headers, 'x-od-workspace-id': destinationWorkspace!.workspaceId, 'x-od-workspace-member-id': destinationWorkspace!.workspaceMemberId };
  const create = await page.request.post('/api/projects', { headers, data: { id: projectId, name: '已有项目原型', skillId: null, designSystemId: null, metadata: { kind: 'prototype' } } });
  expect(create.status(), await create.text()).toBe(200);
  for (const [index, title] of ['初始页面', '当前页面'].entries()) {
    const saved = await page.request.post(`/api/projects/${projectId}/files`, { headers, data: { name: 'index.html', content: `<!doctype html><html><body><h1>${title}</h1></body></html>` } });
    expect(saved.ok(), await saved.text()).toBe(true);
    // Manual saves enter the real history debounce; each version must settle
    // before the next edit so this witness has two distinct ancestors to keep.
    await expect.poll(async () => {
      const response = await page.request.get(`/api/projects/${projectId}/history`, { headers });
      if (!response.ok()) return -1;
      const history = await response.json() as { versions: unknown[] };
      return history.versions.length;
    }, { timeout: T.long }).toBeGreaterThanOrEqual(index + 1);
  }
  const before = await page.request.get(`/api/projects/${projectId}/history`, { headers });
  expect(before.ok(), await before.text()).toBe(true);
  const prior = await before.json() as ProjectHistoryResponse;
  expect(prior.available).toBe(true);
  expect(prior.versions.length).toBeGreaterThanOrEqual(2);
  for (const version of prior.versions) expect(version.versionId).toMatch(/^[a-f0-9]{40}$/u);
  await writeFile(testInfo.outputPath('repository-history-before.json'), JSON.stringify(prior, null, 2));
  await page.goto(`/projects/${projectId}`);
  // Project open selects its first saved file asynchronously. Wait for that
  // real preview, then use the design-files tab where the project menu lives.
  await expect(page.frameLocator('[data-testid="artifact-preview-frame"][data-od-active="true"]').getByRole('heading', { name: '当前页面' })).toBeVisible({ timeout: T.long });
  await page.getByRole('tab', { name: '设计文件', exact: true }).click({ timeout: T.long });
  await page.locator('.df-project-menu-trigger').click({ timeout: T.long });
  await page.getByRole('menuitem', { name: '创建 GitLab 仓库…' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('创建 GitLab 仓库');
  await expect(dialog).toContainText('请从项目菜单选择「关联已有 GitLab 仓库」。检查会阻断文件冲突、不兼容的配置和未迁移的旧共享历史。');
  await expect(page.getByTestId('repository-namespace-picker')).toHaveAttribute('data-state', 'ready', { timeout: T.long });
  const destination = page.getByTestId('repository-namespace-select');
  expect(await destination.locator('option').allTextContents()).toEqual(['选择 GitLab 目标空间', '个人空间 · ursula', '团队空间 · atlas']);
  await expect(dialog).not.toContainText(/仅自己|直接发布|移动到团队/u);
  // A non-ASCII project title requires a deliberate valid repository name.
  await expect(page.getByTestId('connect-cta')).toBeDisabled();
  await page.getByTestId('repository-name').fill('existing-prototype');
  await expect(page.getByTestId('repository-path')).toHaveText('ursula/existing-prototype');
  await expect(dialog).toContainText('个人仓库初始为私有');
  await page.screenshot({ path: testInfo.outputPath('repository-personal-dialog.png') });
  await destination.selectOption(`group:${GROUP_A.id}`);
  await expect(page.getByTestId('repository-path')).toHaveText('atlas/existing-prototype');
  await expect(dialog).toContainText('仓库沿用该 Group 的访问规则');
  const dialogGeometry = await dialog.evaluate((element) => {
    const card = element.getBoundingClientRect();
    return Array.from(element.querySelectorAll<HTMLElement>('input, select, [data-testid="repository-path"]')).map((field) => {
      const box = field.getBoundingClientRect();
      return { name: field.getAttribute('data-testid') ?? field.id, left: box.left, right: box.right, cardLeft: card.left, cardRight: card.right };
    });
  });
  for (const field of dialogGeometry) {
    expect(field.left, field.name).toBeGreaterThanOrEqual(field.cardLeft);
    expect(field.right, field.name).toBeLessThanOrEqual(field.cardRight);
  }
  await writeFile(testInfo.outputPath('repository-dialog-geometry.json'), JSON.stringify(dialogGeometry, null, 2));
  await page.screenshot({ path: testInfo.outputPath('repository-group-dialog.png') });
  const desktopViewport = page.viewportSize()!;
  await page.setViewportSize({ width: 430, height: 760 });
  await page.getByTestId('connect-cta').scrollIntoViewIfNeeded();
  await page.getByTestId('connect-cta').click({ trial: true });
  await page.screenshot({ path: testInfo.outputPath('repository-group-dialog-narrow.png') });
  await page.setViewportSize(desktopViewport);
  let release!: () => void;
  const blocked = new Promise<void>((done) => { release = done; });
  pauseRepositoryCreation = () => blocked;
  try {
    const request = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith(`/api/projects/${projectId}/gitlab/connect`), { timeout: T.long });
    const response = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith(`/api/projects/${projectId}/gitlab/connect`), { timeout: T.long });
    await page.getByTestId('connect-cta').click();
    const sent = await request;
    expect(sent.postDataJSON()).toEqual({ namespace: { groupId: GROUP_A.id }, slug: 'existing-prototype' });
    expect(sent.headers()['x-od-workspace-id']).toBe(original!.workspaceId);
    expect(sent.headers()['x-od-workspace-member-id']).toBe(original!.workspaceMemberId);
    const accepted = await response;
    expect(accepted.status(), await accepted.text()).toBe(202);
    const acceptedBody = await accepted.json() as { project: { metadata?: { gitlab?: unknown } }; scaffold: { state: string }; destination: { workspaceId: string; workspaceMemberId: string } };
    expect(acceptedBody.project.metadata?.gitlab).toBeUndefined();
    expect(acceptedBody.scaffold.state).toBe('pending');
    expect(acceptedBody.destination).toEqual({ workspaceId: destinationWorkspace!.workspaceId, workspaceMemberId: destinationWorkspace!.workspaceMemberId });
    expect((await page.request.get(`/api/projects/${projectId}/gitlab/status`, { headers: destinationHeaders })).status()).toBe(403);
    const strip = page.getByTestId('scaffold-pending');
    await expect(strip).toContainText('正在创建 atlas/existing-prototype…', { timeout: T.long });
    await expect(strip).toHaveAttribute('data-step', 'create_repo', { timeout: T.long });
    await expect(strip).toContainText('正在创建 GitLab 仓库');
    await page.screenshot({ path: testInfo.outputPath('repository-real-pending.png') });
    const reloadedStatus = page.waitForRequest((r) => r.method() === 'GET' && new URL(r.url()).pathname === `/api/projects/${projectId}/gitlab/status`, { timeout: T.long });
    await page.reload();
    const reloadedHeaders = (await reloadedStatus).headers();
    expect(reloadedHeaders['x-od-workspace-id']).toBe(original!.workspaceId);
    expect(reloadedHeaders['x-od-workspace-member-id']).toBe(original!.workspaceMemberId);
    await expect(strip).toHaveAttribute('data-step', 'create_repo', { timeout: T.long });
    // The daemon has not created the remote yet and does not persist the
    // selected full path in this read model. Name the project, not a guessed slug.
    await expect(strip).toContainText('正在为「已有项目原型」创建 GitLab 仓库');
    await expect(strip).toContainText('目标空间：');
    await expect(strip).not.toContainText('atlas/existing-prototype');
    await page.screenshot({ path: testInfo.outputPath('repository-reloaded-pending.png') });
  } finally {
    pauseRepositoryCreation = null;
    release();
  }
  await expect.poll(async () => {
    const response = await page.request.get(`/api/projects/${projectId}/gitlab/status`, { headers: destinationHeaders });
    if (!response.ok()) return `status:${response.status()}:${await response.text()}`;
    const body = await response.json() as { scaffold?: { state: string; code?: string }; gitlab?: { pathWithNamespace: string } };
    return body.scaffold?.state === 'failed' ? `failed:${body.scaffold.code}` : body.scaffold?.state;
  }, { timeout: T.xlong }).toBe('ready');
  expect((await page.request.get(`/api/projects/${projectId}/gitlab/status`, { headers })).status()).toBe(403);
  await expect(page.getByTestId('project-creation-pending-view')).toHaveCount(0, { timeout: T.xlong });
  const historyRequest = page.waitForRequest((request) => request.method() === 'GET' && new URL(request.url()).pathname === `/api/projects/${projectId}/history`, { timeout: T.long });
  await page.getByTestId('project-history-entry').click({ timeout: T.xlong });
  const historyHeaders = (await historyRequest).headers();
  expect(historyHeaders['x-od-workspace-id']).toBe(destinationWorkspace!.workspaceId);
  expect(historyHeaders['x-od-workspace-member-id']).toBe(destinationWorkspace!.workspaceMemberId);
  await expect(page.getByTestId('history-own-work-header')).toBeVisible({ timeout: T.long });
  const path = 'atlas/existing-prototype';
  const remote = gitlab.projects().find((project) => project.pathWithNamespace === path);
  expect(remote).toBeTruthy();
  const head = await gitlab.headOf(path, 'refs/heads/main');
  expect(execFileSync('git', ['show', `${head}:index.html`], { cwd: remote!.bareDir, encoding: 'utf8' })).toContain('当前页面');
  expect(execFileSync('git', ['log', '--format=%H', head], { cwd: remote!.bareDir, encoding: 'utf8' }).trim().split('\n')).toEqual(expect.arrayContaining(prior.versions.map((version) => version.versionId)));
  expect(await gitlab.headOf(path, 'refs/heads/od/4501-ursula/main')).toBe(head);
  expect(gitlab.pushLog.filter((push) => push.project === path && push.refspecs.includes('refs/heads/main')).map((push) => push.result)).toEqual(['ok']);
  await page.screenshot({ path: testInfo.outputPath('repository-history-ready.png') });
  await writeFile(testInfo.outputPath('repository-browser-evidence.json'), JSON.stringify({ projectId, requested: { namespace: { groupId: GROUP_A.id }, slug: 'existing-prototype' }, repositoryPath: path, priorVersions: prior.versions.map((version) => version.versionId), savedVersionsPreserved: true, remoteOwnHead: head, mainPushes: 1, progressObserved: 'create_repo', sourceWorkspaceId: original!.workspaceId, destinationWorkspaceId: destinationWorkspace!.workspaceId, sourceDeniedAfterReady: true, destinationDeniedBeforeReady: true, historyHeadersVerified: true, reloadedPendingSourceHeadersVerified: true, unknownRepositoryPathNotInvented: true, narrowDialogCtaActionable: true, nativeHub: true, externalGitLab: 'fixture', stubs: 'external fake GitLab only; no Hub/product API routes' }, null, 2));
});

test('[P1] failed repository setup survives a cold page reload and retries the sealed original input', async ({}, testInfo) => {
  const { page } = mu;
  await page.addInitScript(() => {
    window.localStorage.setItem('open-design:locale', 'zh-CN');
    window.localStorage.setItem('open-design:locale-source', 'manual');
  });
  await signInThroughNativeGitLab(page, testInfo, MEMBER_U.gitlab.id);
  const directoryResponse = await page.request.get('/api/workspace/directory');
  expect(directoryResponse.ok(), await directoryResponse.text()).toBe(true);
  const directory = await directoryResponse.json() as { items: Array<{ workspaceId: string; workspaceMemberId: string }> };
  const source = directory.items.find((item) => item.workspaceId === MEMBER_U.personalWorkspaceId)!;
  const target = directory.items.find((item) => item.workspaceId === WORKSPACE_ID)!;
  expect(source).toBeTruthy();
  expect(target).toBeTruthy();
  const headers = { origin: new URL(mu.webUrl).origin, 'x-od-workspace-id': source.workspaceId, 'x-od-workspace-member-id': source.workspaceMemberId };
  const targetHeaders = { ...headers, 'x-od-workspace-id': target.workspaceId, 'x-od-workspace-member-id': target.workspaceMemberId };
  const projectId = `gitlab-connect-reload-${Date.now()}`;
  const create = await page.request.post('/api/projects', { headers, data: { id: projectId, name: '恢复仓库创建', skillId: null, designSystemId: null, metadata: { kind: 'prototype' } } });
  expect(create.status(), await create.text()).toBe(200);
  const save = await page.request.post(`/api/projects/${projectId}/files`, { headers, data: { name: 'index.html', content: '<!doctype html><html><body><h1>恢复后页面</h1></body></html>' } });
  expect(save.ok(), await save.text()).toBe(true);
  await expect.poll(async () => {
    const response = await page.request.get(`/api/projects/${projectId}/history`, { headers });
    return response.ok() ? (await response.json() as ProjectHistoryResponse).versions.length : -1;
  }, { timeout: T.long }).toBeGreaterThanOrEqual(1);
  // Only the external GitLab server fails. Hub and product routes remain real.
  pauseRepositoryCreation = async () => { throw new Error('fixture_repository_temporarily_unavailable'); };
  try {
    const connect = await page.request.post(`/api/projects/${projectId}/gitlab/connect`, { headers, data: { namespace: { groupId: GROUP_A.id }, slug: 'retry-after-reload' } });
    expect(connect.status(), await connect.text()).toBe(202);
    await expect.poll(async () => {
      const response = await page.request.get(`/api/projects/${projectId}/gitlab/status`, { headers });
      return response.ok() ? (await response.json() as { scaffold: { state: string } }).scaffold.state : `status:${response.status()}`;
    }, { timeout: T.long }).toBe('failed');
  } finally { pauseRepositoryCreation = null; }
  await page.goto(`/projects/${projectId}`);
  await expect(page.getByTestId('scaffold-failed')).toHaveAttribute('data-code', 'GITLAB_UNAVAILABLE', { timeout: T.long });
  await page.reload();
  const failed = page.getByTestId('scaffold-failed');
  await expect(failed).toHaveAttribute('data-code', 'GITLAB_UNAVAILABLE', { timeout: T.long });
  await expect(failed).toContainText('「恢复仓库创建」的 GitLab 仓库创建未能完成');
  await expect(failed).toContainText('目标空间：');
  const detail = await page.request.get(`/api/projects/${projectId}`, { headers });
  expect(detail.ok(), await detail.text()).toBe(true);
  expect((await detail.json() as { project: { metadata?: { gitlab?: unknown } } }).project.metadata?.gitlab).toBeUndefined();
  await page.screenshot({ path: testInfo.outputPath('repository-reloaded-failed.png') });
  const request = page.waitForRequest((r) => r.method() === 'POST' && new URL(r.url()).pathname === `/api/projects/${projectId}/gitlab/scaffold/retry`, { timeout: T.long });
  const response = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/projects/${projectId}/gitlab/scaffold/retry`, { timeout: T.long });
  await page.getByTestId('scaffold-retry').click();
  const sent = await request;
  expect(sent.headers()['x-od-workspace-id']).toBe(source.workspaceId);
  expect(sent.headers()['x-od-workspace-member-id']).toBe(source.workspaceMemberId);
  expect(sent.postDataJSON()).toEqual({}); // retry never reconstructs slug, namespace or actor
  expect((await response).status()).toBe(202);
  await expect.poll(async () => {
    const status = await page.request.get(`/api/projects/${projectId}/gitlab/status`, { headers: targetHeaders });
    if (!status.ok()) return `status:${status.status()}`;
    return (await status.json() as { scaffold: { state: string } }).scaffold.state;
  }, { timeout: T.xlong }).toBe('ready');
  expect((await page.request.get(`/api/projects/${projectId}/gitlab/status`, { headers })).status()).toBe(403);
  await expect(page.getByTestId('project-creation-pending-view')).toHaveCount(0, { timeout: T.xlong });
  await page.getByTestId('project-history-entry').click({ timeout: T.long });
  await expect(page.getByTestId('history-own-work-header')).toBeVisible({ timeout: T.long });
  const path = 'atlas/retry-after-reload';
  const remote = gitlab.projects().find((candidate) => candidate.pathWithNamespace === path);
  expect(remote).toBeTruthy();
  const head = await gitlab.headOf(path, 'refs/heads/main');
  expect(execFileSync('git', ['show', `${head}:index.html`], { cwd: remote!.bareDir, encoding: 'utf8' })).toContain('恢复后页面');
  expect(gitlab.projects().filter((candidate) => candidate.pathWithNamespace === path)).toHaveLength(1);
  await page.screenshot({ path: testInfo.outputPath('repository-retried-ready.png') });
  await writeFile(testInfo.outputPath('repository-reload-retry-evidence.json'), JSON.stringify({ projectId, sourceWorkspaceId: source.workspaceId, destinationWorkspaceId: target.workspaceId, repositoryPath: path, failedCode: 'GITLAB_UNAVAILABLE', realPageReloaded: true, retryEndpointStatus: 202, retryBodyEmpty: true, sourceHeadersVerified: true, originalSlugPreserved: true, metadataGitLabAbsentOnFailure: true, sourceDeniedAfterReady: true, remoteCurrentFilePreserved: true, nativeHub: true, externalGitLab: 'fixture', productApiRoutesMocked: false }, null, 2));
});
