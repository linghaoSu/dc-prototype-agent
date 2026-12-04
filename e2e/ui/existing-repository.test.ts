// R3a: a real browser crosses readonly repository inspection, explicit
// association, cold failed recovery, reinspection and source→target authority.
// Only the external GitLab provider is a fixture; Hub/product APIs are real.
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ConnectProjectResponse, GitLabRepositoryPreview, ProjectGitLabSetupStatus, ProjectHistoryResponse, PublishResult } from '@open-design/contracts';
import { startFakeGitLab } from '@/collab-hub-core/fake-gitlab';
import { signInThroughNativeGitLab, startNativeGitLabRuntime } from '@/playwright/native-gitlab-runtime';
import { clusterTest as test, expect } from '@/playwright/suite';
import { T } from '@/timeouts';

test.describe.configure({ timeout: T.xlong * 8 });

test('[P1] existing repository inspection → REF_MOVED cold recovery → explicit reinspection preserves both Git histories and main', async ({ browser }, testInfo) => {
  const providerRoot = testInfo.outputPath('fake-gitlab');
  await mkdir(providerRoot, { recursive: true });
  let pausePush: (() => Promise<void>) | null = null;
  let release: (() => void) | undefined;
  let pushReached: (() => void) | undefined;
  const provider = await startFakeGitLab({ root: join(providerRoot, 'repos'), validTokens: () => null,
    oauth: { users: [{ memberId: 'mem-u', userId: 4501, username: 'ursula', name: 'Ursula', email: 'ursula@example.test', scope: 'api read_user write_repository openid profile email' }], browserUser: () => 4501 },
    beforeRequest: ({ method, path }) => method === 'POST' && path === '/atlas/prototype.git/git-receive-pack' ? pausePush?.() : undefined,
  });
  let native: Awaited<ReturnType<typeof startNativeGitLabRuntime>> | undefined;
  let succeeded = false;
  try {
    // Group Developer can select the adopted workspace; this particular repo
    // independently grants the requester Maintainer, as the product requires.
    provider.addGroup({ id: 7500, fullPath: 'atlas', fullName: 'Atlas', members: { 4501: 30 } });
    const remote = await provider.createProject({ pathWithNamespace: 'atlas/prototype', groupId: 7500,
      seed: { 'index.html': '<!doctype html><html><body><h1>远程页面</h1></body></html>', 'assets/site.css': 'body{color:navy}' },
      members: [{ memberId: 'mem-u', accessLevel: 40 }] });
    const empty = await provider.createProject({ pathWithNamespace: 'atlas/empty', groupId: 7500, members: [{ memberId: 'mem-u', accessLevel: 40 }] });
    const customCi = await provider.createProject({ pathWithNamespace: 'atlas/custom-ci', groupId: 7500,
      seed: { 'remote.html': '<h1>CI</h1>' }, profile: { ci_config_path: 'ci/custom.yml' }, members: [{ memberId: 'mem-u', accessLevel: 40 }] });
    const personal = await provider.createProject({ pathWithNamespace: 'ursula/personal-prototype', creatorUserId: 4501, seed: { 'remote.html': '<h1>个人仓库</h1>' } });
    native = await startNativeGitLabRuntime(browser, testInfo, provider.url, { locale: 'zh-CN' });
    const { page } = native;
    await signInThroughNativeGitLab(page, testInfo, 4501);
    const projectId = `existing-repository-ui-${Date.now()}`;
    const directoryResponse = await page.request.get('/api/workspace/directory');
    expect(directoryResponse.ok(), await directoryResponse.text()).toBe(true);
    const directory = await directoryResponse.json() as { items: Array<{ workspaceId: string; workspaceMemberId: string }> };
    const source = directory.items.find((item) => item.workspaceId === 'u4501')!;
    const target = directory.items.find((item) => item.workspaceId === 'g7500')!;
    expect(source).toBeTruthy(); expect(target).toBeTruthy();
    const headers = { origin: new URL(native.webUrl).origin, 'x-od-workspace-id': source.workspaceId, 'x-od-workspace-member-id': source.workspaceMemberId };
    const targetHeaders = { ...headers, 'x-od-workspace-id': target.workspaceId, 'x-od-workspace-member-id': target.workspaceMemberId };
    const create = await page.request.post('/api/projects', { headers, data: { id: projectId, name: '关联已有原型', skillId: null, designSystemId: null, metadata: { kind: 'prototype' } } });
    expect(create.status(), await create.text()).toBe(200);
    for (const [index, title] of ['初始页面', '当前页面'].entries()) {
      const saved = await page.request.post(`/api/projects/${projectId}/files`, { headers, data: { name: 'index.html', content: `<!doctype html><html><body><h1>${title}</h1></body></html>` } });
      expect(saved.ok(), await saved.text()).toBe(true);
      await expect.poll(async () => {
        const response = await page.request.get(`/api/projects/${projectId}/history`, { headers });
        return response.ok() ? (await response.json() as ProjectHistoryResponse).versions.length : -1;
      }, { timeout: T.long }).toBeGreaterThanOrEqual(index + 1);
    }
    await page.goto(`/projects/${projectId}`);
    await expect(page.frameLocator('[data-testid="artifact-preview-frame"][data-od-active="true"]').getByRole('heading', { name: '当前页面' })).toBeVisible({ timeout: T.long });
    await page.getByRole('tab', { name: '设计文件', exact: true }).click();
    const openSheet = async () => {
      await page.locator('.df-project-menu-trigger').click();
      await expect(page.getByRole('menuitem', { name: '创建 GitLab 仓库…' })).toBeVisible();
      await page.getByRole('menuitem', { name: '关联已有 GitLab 仓库', exact: true }).click();
      await expect(page.getByRole('dialog')).toContainText('关联已有 GitLab 仓库');
      await expect(page.getByTestId('repository-namespace-picker')).toHaveAttribute('data-state', 'ready', { timeout: T.long });
    };
    const chooseGroup = async () => {
      const namespace = page.getByTestId('repository-namespace-select');
      expect(await namespace.locator('option').allTextContents()).toContain('团队空间 · atlas');
      await namespace.selectOption('group:7500');
      await expect(page.getByTestId(`existing-repository-${remote.id}`)).toBeVisible({ timeout: T.long });
    };
    const inspect = async (repositoryId: number) => {
      const response = page.waitForResponse((item) => item.request().method() === 'POST' && new URL(item.url()).pathname === `/api/projects/${projectId}/gitlab/connect/preview`, { timeout: T.long });
      await page.getByTestId(`existing-repository-${repositoryId}`).click();
      const result = await response;
      expect(result.status(), await result.text()).toBe(200);
      expect(result.request().postDataJSON()).toEqual({ repositoryId });
      expect(result.request().headers()['x-od-workspace-id']).toBe(source.workspaceId);
      return result.json() as Promise<GitLabRepositoryPreview>;
    };
    const assertNoProviderWrites = () => {
      expect(provider.requestLog.filter((entry) => entry.method === 'POST' || entry.method === 'PUT').filter((entry) => !entry.path.startsWith('/oauth/'))).toEqual([]);
      expect(provider.pushLog).toEqual([]);
      expect(provider.mergeRequests()).toEqual([]);
    };
    await openSheet();
    await page.getByTestId('repository-namespace-select').selectOption('personal');
    await expect(page.getByTestId(`existing-repository-${personal.id}`)).toBeVisible({ timeout: T.long });
    await page.getByTestId('existing-repository-search').fill('personal-prototype');
    await expect(page.getByTestId('existing-repository-list')).toContainText('ursula/personal-prototype');
    await page.getByRole('button', { name: '取消', exact: true }).click();
    assertNoProviderWrites();
    await openSheet(); await chooseGroup();
    const emptyPreview = await inspect(empty.id);
    expect(emptyPreview.blockers).toContain('empty_repository');
    await expect(page.getByTestId('existing-repository-preview')).toContainText('请先在 GitLab 为仓库创建一次提交');
    await expect(page.getByTestId('existing-repository-confirm')).toBeDisabled();
    await page.getByRole('button', { name: '重新选择仓库', exact: true }).click();
    const ciPreview = await inspect(customCi.id);
    expect(ciPreview.blockers).toContain('unsupported_ci_path');
    await expect(page.getByTestId('existing-repository-preview')).toContainText('此仓库使用自定义 CI 配置路径');
    await expect(page.getByTestId('existing-repository-confirm')).toBeDisabled();
    await page.getByRole('button', { name: '重新选择仓库', exact: true }).click();
    const conflict = await inspect(remote.id);
    expect(conflict.conflicts).toContainEqual({ path: 'index.html', reason: 'content' });
    await expect(page.getByTestId('existing-repository-preview')).toContainText('请保存修改或重命名冲突的本地文件');
    await expect(page.getByTestId('existing-repository-confirm')).toBeDisabled();
    await page.screenshot({ path: testInfo.outputPath('existing-conflict.png') });
    await page.getByRole('button', { name: '取消', exact: true }).click();
    assertNoProviderWrites();
    await page.getByTestId('design-file-row-index.html').hover();
    await page.getByTestId('design-file-menu-index.html').click();
    await page.getByTestId('design-file-menu-popover').getByRole('button', { name: /重命名/u }).click();
    await page.locator('.df-rename-input').fill('prototype.html');
    await page.locator('.df-rename-input').press('Enter');
    await expect(page.getByTestId('design-file-row-prototype.html')).toBeVisible();
    await expect.poll(async () => {
      const response = await page.request.get(`/api/projects/${projectId}/history`, { headers });
      return response.ok() ? (await response.json() as ProjectHistoryResponse).versions.length : -1;
    }, { timeout: T.long }).toBeGreaterThanOrEqual(3);
    const priorResponse = await page.request.get(`/api/projects/${projectId}/history`, { headers });
    expect(priorResponse.ok(), await priorResponse.text()).toBe(true);
    const prior = await priorResponse.json() as ProjectHistoryResponse;
    for (const version of prior.versions) expect(version.versionId).toMatch(/^[0-9a-f]{40}$/u);
    await openSheet(); await chooseGroup();
    const first = await inspect(remote.id);
    expect(first.canAssociate).toBe(true); expect(first.conflicts).toEqual([]);
    expect(first.remoteVersionId).toBe(remote.seedHead);
    expect(first.counts.localOnly).toBeGreaterThan(0); expect(first.counts.remoteOnly).toBe(2);
    await expect(page.getByTestId('existing-repository-confirm')).toBeEnabled();
    await page.screenshot({ path: testInfo.outputPath('existing-preview.png') });
    const viewport = page.viewportSize()!;
    await page.setViewportSize({ width: 430, height: 844 });
    await page.getByTestId('existing-repository-confirm').scrollIntoViewIfNeeded();
    await page.getByTestId('existing-repository-confirm').click({ trial: true });
    await page.screenshot({ path: testInfo.outputPath('existing-preview-narrow.png') });
    await page.setViewportSize(viewport);
    assertNoProviderWrites();
    const pushed = new Promise<void>((done) => { pushReached = done; });
    const held = new Promise<void>((done) => { release = done; });
    pausePush = () => { pushReached?.(); return held; };
    const confirm = async (preview: GitLabRepositoryPreview) => {
      const response = page.waitForResponse((item) => item.request().method() === 'POST' && new URL(item.url()).pathname === `/api/projects/${projectId}/gitlab/connect`, { timeout: T.long });
      await page.getByTestId('existing-repository-confirm').click();
      const result = await response;
      expect(result.status(), await result.text()).toBe(202);
      expect(result.request().postDataJSON()).toEqual({ repositoryId: remote.id, expectedLocalVersionId: preview.source.priorVersionId, expectedRemoteVersionId: preview.remoteVersionId });
      expect(result.request().headers()['x-od-workspace-id']).toBe(source.workspaceId);
      expect(result.request().headers()['x-od-workspace-member-id']).toBe(source.workspaceMemberId);
      const accepted = await result.json() as ConnectProjectResponse;
      expect(accepted.project.metadata?.gitlab).toBeUndefined();
      expect(accepted.destination).toEqual({ workspaceId: target.workspaceId, workspaceMemberId: target.workspaceMemberId });
      expect(accepted.target).toMatchObject({ kind: 'existing', repository: { repositoryId: remote.id }, ownBranch: preview.ownBranch });
      return accepted;
    };
    const accepted = await confirm(first);
    const strip = page.getByTestId('scaffold-pending');
    await expect(strip).toHaveAttribute('data-step', 'prepare_work_line', { timeout: T.long });
    let pushTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([pushed, new Promise<never>((_, reject) => { pushTimer = setTimeout(() => reject(new Error('external own-line push barrier was not reached')), T.long); })]);
    } finally { clearTimeout(pushTimer); }
    expect((await page.request.get(`/api/projects/${projectId}/gitlab/status`, { headers: targetHeaders })).status()).toBe(403);
    const reloadStatus = page.waitForRequest((request) => request.method() === 'GET' && new URL(request.url()).pathname === `/api/projects/${projectId}/gitlab/status`, { timeout: T.long });
    await page.reload();
    expect((await reloadStatus).headers()['x-od-workspace-id']).toBe(source.workspaceId);
    await expect(strip).toHaveAttribute('data-step', 'prepare_work_line', { timeout: T.long });
    await expect(strip).toContainText('关联');
    const advanced = await provider.commitOnMain('atlas/prototype', { 'later.css': '.external{color:green}' });
    pausePush = null; release?.();
    await expect(page.getByTestId('scaffold-failed')).toHaveAttribute('data-code', 'GITLAB_ASSOCIATION_REF_MOVED', { timeout: T.long });
    const oldOwnHead = await provider.headOf('atlas/prototype', `refs/heads/${accepted.target!.ownBranch}`);
    await page.reload();
    await expect(page.getByTestId('scaffold-failed')).toHaveAttribute('data-code', 'GITLAB_ASSOCIATION_REF_MOVED', { timeout: T.long });
    const failedResponse = await page.request.get(`/api/projects/${projectId}`, { headers });
    expect(failedResponse.ok(), await failedResponse.text()).toBe(true);
    expect((await failedResponse.json() as { project: { metadata?: { gitlab?: unknown } } }).project.metadata?.gitlab).toBeUndefined();
    await page.getByTestId('scaffold-reinspect').click();
    await expect(page.getByTestId('existing-reinspection-hint')).toContainText('上次尝试已推送的工作分支会保留');
    await expect(page.getByTestId('repository-namespace-picker')).toHaveAttribute('data-state', 'ready', { timeout: T.long });
    await chooseGroup();
    const next = await inspect(remote.id);
    expect(next.remoteVersionId).toBe(advanced); expect(next.source.priorVersionId).toBe(first.source.priorVersionId);
    expect(next.ownBranch).not.toBe(first.ownBranch); expect(next.canAssociate).toBe(true);
    expect(provider.pushLog.filter((entry) => entry.result === 'ok')).toHaveLength(1);
    await page.screenshot({ path: testInfo.outputPath('existing-reinspection.png') });
    const secondAccepted = await confirm(next);
    await expect.poll(async () => {
      const response = await page.request.get(`/api/projects/${projectId}/gitlab/status`, { headers: targetHeaders });
      if (!response.ok()) return `status:${response.status()}`;
      const status = await response.json() as ProjectGitLabSetupStatus;
      return status.scaffold?.state === 'failed' ? `failed:${status.scaffold.code}` : status.scaffold?.state;
    }, { timeout: T.xlong }).toBe('ready');
    expect((await page.request.get(`/api/projects/${projectId}/gitlab/status`, { headers })).status()).toBe(403);
    await expect(page.getByTestId('project-creation-pending-view')).toHaveCount(0, { timeout: T.xlong });
    await writeFile(testInfo.outputPath('association-ready-witness.json'), JSON.stringify({ projectId, repositoryId: remote.id,
      firstOwnBranch: accepted.target!.ownBranch, oldOwnHead, secondOwnBranch: secondAccepted.target!.ownBranch,
      localVersionId: next.source.priorVersionId, firstRemoteVersionId: first.remoteVersionId, secondRemoteVersionId: advanced,
      sourceWorkspaceId: source.workspaceId, targetWorkspaceId: target.workspaceId, targetReady: true, sourceStatus: 403,
      failedCodeAfterExternalMove: 'GITLAB_ASSOCIATION_REF_MOVED', coldFailedReloaded: true, explicitReinspectionConfirmed: true,
      priorGitVersions: prior.versions.map((version) => version.versionId), productApiRoutesMocked: false,
    }, null, 2));
    const historyRequest = page.waitForRequest((request) => request.method() === 'GET' && new URL(request.url()).pathname === `/api/projects/${projectId}/history`, { timeout: T.long });
    const historyResponse = page.waitForResponse((response) => response.request().method() === 'GET' && new URL(response.url()).pathname === `/api/projects/${projectId}/history`, { timeout: T.long });
    await page.getByTestId('project-history-entry').click();
    const historyHeaders = (await historyRequest).headers();
    expect(historyHeaders['x-od-workspace-id']).toBe(target.workspaceId);
    expect(historyHeaders['x-od-workspace-member-id']).toBe(target.workspaceMemberId);
    const historyResult = await historyResponse;
    const historyBody = await historyResult.json() as { error?: { code?: unknown; message?: unknown; details?: { retryAfterSec?: unknown; retryable?: unknown } } };
    const historyCode = typeof historyBody.error?.code === 'string' && /^[A-Z0-9_]+$/u.test(historyBody.error.code) ? historyBody.error.code : null;
    await writeFile(testInfo.outputPath('history-http-witness.json'), JSON.stringify({ method: 'GET', path: `/api/projects/${projectId}/history`, status: historyResult.status(), code: historyCode,
      workspaceId: historyHeaders['x-od-workspace-id'], workspaceMemberId: historyHeaders['x-od-workspace-member-id'], productApiRoutesMocked: false }, null, 2));
    // Normal reads may succeed immediately. Only a real typed lease denial
    // permits this one explicit user refresh after the server's wait; other
    // errors fail, and this does not change the test deadline or Hub quota.
    let manualRefreshObserved = false;
    let observedRetryAfterSec: number | null = null;
    let refreshedStatus: number | null = null;
    if (historyResult.status() === 429) {
      expect(historyCode).toBe('GITLAB_LEASE_RATE_LIMITED');
      const retryAfterSec = historyBody.error?.details?.retryAfterSec;
      if (typeof retryAfterSec !== 'number' || !Number.isSafeInteger(retryAfterSec) || retryAfterSec <= 0 || retryAfterSec > 60) throw new Error('History 429 must carry a finite positive server retry wait of at most 60 seconds');
      expect(historyBody.error?.details).toEqual({ retryAfterSec, retryable: true });
      const waitMessage = `Too many GitLab requests. Wait ${retryAfterSec} seconds, then refresh and retry.`;
      expect(historyBody.error?.message).toBe(waitMessage);
      await expect(page.getByTestId('project-history-panel').getByRole('alert')).toHaveText(waitMessage);
      await page.screenshot({ path: testInfo.outputPath('existing-history-rate-limited.png') });
      await new Promise<void>((resolve) => setTimeout(resolve, retryAfterSec * 1000));
      const refreshedResponse = page.waitForResponse((response) => response.request().method() === 'GET' && new URL(response.url()).pathname === `/api/projects/${projectId}/history`, { timeout: T.long });
      await page.getByTestId('project-history-panel').getByRole('button', { name: '刷新', exact: true }).click();
      const refreshed = await refreshedResponse;
      expect(refreshed.ok(), `manual History refresh HTTP ${refreshed.status()}`).toBe(true);
      expect(refreshed.request().headers()['x-od-workspace-id']).toBe(target.workspaceId);
      expect(refreshed.request().headers()['x-od-workspace-member-id']).toBe(target.workspaceMemberId);
      manualRefreshObserved = true; observedRetryAfterSec = retryAfterSec; refreshedStatus = refreshed.status();
    } else {
      expect(historyResult.ok(), `real History HTTP ${historyResult.status()}:${historyCode ?? 'no-code'}`).toBe(true);
    }
    await writeFile(testInfo.outputPath('history-manual-refresh-witness.json'), JSON.stringify({ initialStatus: historyResult.status(), initialCode: historyCode,
      retryAfterSec: observedRetryAfterSec, displayedWaitMessage: manualRefreshObserved, manualRefresh: manualRefreshObserved,
      refreshedStatus, workspaceId: target.workspaceId, workspaceMemberId: target.workspaceMemberId,
      quotaChanged: false, productApiRoutesMocked: false }, null, 2));
    await expect(page.getByTestId('history-own-work-header')).toBeVisible();
    const ownHead = await provider.headOf('atlas/prototype', `refs/heads/${secondAccepted.target!.ownBranch}`);
    const git = (args: string[]) => execFileSync('git', args, { cwd: remote.bareDir, encoding: 'utf8' }).trim();
    expect(await provider.headOf('atlas/prototype', 'refs/heads/main')).toBe(advanced);
    expect(await provider.headOf('atlas/prototype', `refs/heads/${accepted.target!.ownBranch}`)).toBe(oldOwnHead);
    expect(git(['show', '-s', '--format=%P', ownHead]).split(' ')).toEqual([next.source.priorVersionId, advanced]);
    expect(git(['log', '--format=%H', ownHead]).split('\n')).toEqual(expect.arrayContaining([...prior.versions.map((version) => version.versionId), remote.seedHead!, advanced]));
    expect(git(['show', `${ownHead}:prototype.html`])).toContain('当前页面');
    expect(git(['show', `${ownHead}:assets/site.css`])).toBe('body{color:navy}');
    expect(git(['show', `${ownHead}:later.css`])).toBe('.external{color:green}');
    expect(provider.pushLog.filter((entry) => entry.refspecs.includes('refs/heads/main'))).toEqual([]);
    expect(provider.requestLog.filter((entry) => entry.method === 'POST' && entry.path === '/api/v4/projects')).toEqual([]);
    expect(provider.requestLog.filter((entry) => entry.method === 'PUT' || entry.method === 'POST' && /\/protected_/u.test(entry.path))).toEqual([]);
    expect(provider.mergeRequests()).toEqual([]);
    await writeFile(testInfo.outputPath('git-histories-witness.json'), JSON.stringify({ ownHead, ownParents: [next.source.priorVersionId, advanced],
      priorGitVersions: prior.versions.map((version) => version.versionId), remoteInitialHead: remote.seedHead, remoteAdvancedHead: advanced,
      bothReachableGitHistoriesPreserved: true, oldPreparedHead: oldOwnHead, oldPreparedLinePreserved: true, mainUnchangedByProduct: true,
      mainPushes: 0, repositorySettingsWrites: 0, mergeRequestsBeforePublish: 0, currentLocalAndRemoteFilesVerified: true }, null, 2));
    await page.screenshot({ path: testInfo.outputPath('existing-history-ready.png') });
    const preflightResponse = page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === `/api/projects/${projectId}/publish/preflight`, { timeout: T.long });
    await page.getByTestId('history-publish-to-team').click();
    const initialPreflight = await preflightResponse;
    expect(initialPreflight.request().headers()['x-od-workspace-id']).toBe(target.workspaceId);
    expect(initialPreflight.request().headers()['x-od-workspace-member-id']).toBe(target.workspaceMemberId);
    const preflightBody = await initialPreflight.json() as { error?: { code?: unknown; message?: unknown; details?: { retryAfterSec?: unknown; retryable?: unknown } } };
    const preflightCode = typeof preflightBody.error?.code === 'string' && /^[A-Z0-9_]+$/u.test(preflightBody.error.code) ? preflightBody.error.code : null;
    await writeFile(testInfo.outputPath('publish-preflight-http-witness.json'), JSON.stringify({ status: initialPreflight.status(), code: preflightCode,
      workspaceId: target.workspaceId, workspaceMemberId: target.workspaceMemberId, productApiRoutesMocked: false }, null, 2));
    let publishRetriedAfterWait = false;
    let publishRetryAfterSec: number | null = null;
    if (initialPreflight.status() === 429) {
      expect(preflightCode).toBe('GITLAB_LEASE_RATE_LIMITED');
      const retryAfterSec = preflightBody.error?.details?.retryAfterSec;
      if (typeof retryAfterSec !== 'number' || !Number.isSafeInteger(retryAfterSec) || retryAfterSec <= 0 || retryAfterSec > 60) throw new Error('Publish preflight 429 must carry a finite positive server retry wait of at most 60 seconds');
      expect(preflightBody.error?.details).toEqual({ retryAfterSec, retryable: true });
      const safeMessages = ['too many GitLab operations; wait a moment', `Too many GitLab requests. Wait ${retryAfterSec} seconds, then refresh and retry.`];
      expect(safeMessages).toContain(preflightBody.error?.message);
      await expect(page.getByTestId('publish-sheet')).toHaveAttribute('data-mode', 'error');
      await expect(page.getByTestId('publish-sentence')).toContainText(`GitLab 请求过于频繁，请等待 ${retryAfterSec} 秒后重试。`);
      await expect(page.getByTestId('publish-retry')).toHaveText('重试');
      expect(provider.mergeRequests()).toEqual([]);
      await page.screenshot({ path: testInfo.outputPath('existing-publish-rate-limited.png') });
      await new Promise<void>((resolve) => setTimeout(resolve, retryAfterSec * 1000));
      const reopenedResponse = page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === `/api/projects/${projectId}/publish/preflight`, { timeout: T.long });
      await page.getByTestId('publish-retry').click();
      const reopened = await reopenedResponse;
      expect(reopened.ok(), `explicit retry Publish preflight HTTP ${reopened.status()}`).toBe(true);
      expect(reopened.request().headers()['x-od-workspace-id']).toBe(target.workspaceId);
      expect(reopened.request().headers()['x-od-workspace-member-id']).toBe(target.workspaceMemberId);
      publishRetriedAfterWait = true; publishRetryAfterSec = retryAfterSec;
    } else {
      expect(initialPreflight.ok(), `real Publish preflight HTTP ${initialPreflight.status()}:${preflightCode ?? 'no-code'}`).toBe(true);
    }
    await writeFile(testInfo.outputPath('publish-preflight-manual-retry-witness.json'), JSON.stringify({ initialStatus: initialPreflight.status(), initialCode: preflightCode,
      retryAfterSec: publishRetryAfterSec, explicitRetryButton: publishRetriedAfterWait, repeatedPublishPost: false, finalStatus: 200,
      workspaceId: target.workspaceId, workspaceMemberId: target.workspaceMemberId, quotaChanged: false, productApiRoutesMocked: false }, null, 2));
    await expect(page.getByTestId('publish-sheet')).toHaveAttribute('data-mode', 'clean-approval', { timeout: T.long });
    await expect(page.getByTestId('publish-sentence')).toContainText('需要 1 次审批');
    expect(provider.mergeRequests()).toEqual([]);
    await page.getByTestId('publish-title').fill('关联已有原型待审核');
    const publishedResponse = page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === `/api/projects/${projectId}/publish`, { timeout: T.long });
    await page.getByTestId('publish-cta').click();
    const initialPublish = await publishedResponse;
    expect(initialPublish.request().headers()['x-od-workspace-id']).toBe(target.workspaceId);
    expect(initialPublish.request().headers()['x-od-workspace-member-id']).toBe(target.workspaceMemberId);
    const publishBody = await initialPublish.json() as { error?: { code?: unknown; message?: unknown; details?: { retryAfterSec?: unknown; retryable?: unknown } } };
    const publishCode = typeof publishBody.error?.code === 'string' && /^[A-Z0-9_]+$/u.test(publishBody.error.code) ? publishBody.error.code : null;
    const reviewsAtFirstPublish = provider.mergeRequests().map((review) => ({ sourceBranch: review.source_branch, targetBranch: review.target_branch, state: review.state }));
    await writeFile(testInfo.outputPath('publish-post-http-witness.json'), JSON.stringify({ status: initialPublish.status(), code: publishCode,
      workspaceId: target.workspaceId, workspaceMemberId: target.workspaceMemberId, remoteReviewCount: reviewsAtFirstPublish.length,
      remoteReviews: reviewsAtFirstPublish, productApiRoutesMocked: false }, null, 2));
    let published = initialPublish;
    let publishPostRetriedAfterWait = false;
    let publishPostRetryAfterSec: number | null = null;
    if (initialPublish.status() === 429) {
      expect(publishCode).toBe('GITLAB_LEASE_RATE_LIMITED');
      const retryAfterSec = publishBody.error?.details?.retryAfterSec;
      if (typeof retryAfterSec !== 'number' || !Number.isSafeInteger(retryAfterSec) || retryAfterSec <= 0 || retryAfterSec > 60) throw new Error('Publish 429 must carry a finite positive server retry wait of at most 60 seconds');
      expect(publishBody.error?.details).toEqual({ retryAfterSec, retryable: true });
      expect(['too many GitLab operations; wait a moment', `Too many GitLab requests. Wait ${retryAfterSec} seconds, then refresh and retry.`]).toContain(publishBody.error?.message);
      expect(reviewsAtFirstPublish.length).toBeLessThanOrEqual(1);
      for (const review of reviewsAtFirstPublish) expect(review).toEqual({ sourceBranch: secondAccepted.target!.ownBranch, targetBranch: 'main', state: 'opened' });
      expect(await provider.headOf('atlas/prototype', 'refs/heads/main')).toBe(advanced);
      await expect(page.getByTestId('publish-sheet')).toHaveAttribute('data-mode', 'error');
      await expect(page.getByTestId('publish-sentence')).toContainText(`GitLab 请求过于频繁，请等待 ${retryAfterSec} 秒后重试。`);
      await expect(page.getByTestId('publish-retry')).toHaveText('重试');
      await expect(page.getByTestId('publish-retry')).toBeEnabled();
      await page.screenshot({ path: testInfo.outputPath('existing-publish-post-rate-limited.png') });
      await new Promise<void>((resolve) => setTimeout(resolve, retryAfterSec * 1000));
      const recheckedResponse = page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === `/api/projects/${projectId}/publish/preflight`, { timeout: T.long });
      const publishRequestsDuringRecheck: string[] = [];
      const observePublish = (request: import('@playwright/test').Request) => { if (request.method() === 'POST' && new URL(request.url()).pathname === `/api/projects/${projectId}/publish`) publishRequestsDuringRecheck.push('POST publish'); };
      page.on('request', observePublish);
      try {
        await page.getByTestId('publish-retry').click();
        const rechecked = await recheckedResponse;
        await writeFile(testInfo.outputPath('publish-post-recheck-witness.json'), JSON.stringify({ status: rechecked.status(),
          method: 'POST', path: `/api/projects/${projectId}/publish/preflight`, workspaceId: rechecked.request().headers()['x-od-workspace-id'],
          workspaceMemberId: rechecked.request().headers()['x-od-workspace-member-id'], publishPostsObserved: publishRequestsDuringRecheck.length,
          productApiRoutesMocked: false }, null, 2));
        expect(rechecked.status(), `Publish failure Retry preflight HTTP ${rechecked.status()}`).toBe(200);
        expect(rechecked.request().headers()['x-od-workspace-id']).toBe(target.workspaceId);
        expect(rechecked.request().headers()['x-od-workspace-member-id']).toBe(target.workspaceMemberId);
        await expect(page.getByTestId('publish-sheet')).toHaveAttribute('data-mode', reviewsAtFirstPublish.length === 0 ? 'clean-approval' : 'in-review', { timeout: T.long });
        await expect(page.getByTestId('publish-title')).toHaveValue('关联已有原型待审核');
        expect(publishRequestsDuringRecheck).toEqual([]);
      } finally { page.off('request', observePublish); }
      const freshPublishedResponse = page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === `/api/projects/${projectId}/publish`, { timeout: T.long });
      await page.getByTestId('publish-cta').click();
      published = await freshPublishedResponse;
      publishPostRetriedAfterWait = true; publishPostRetryAfterSec = retryAfterSec;
    } else {
      expect(initialPublish.ok(), `real Publish HTTP ${initialPublish.status()}:${publishCode ?? 'no-code'}`).toBe(true);
    }
    await writeFile(testInfo.outputPath('publish-post-manual-retry-witness.json'), JSON.stringify({ initialStatus: initialPublish.status(), initialCode: publishCode,
      retryAfterSec: publishPostRetryAfterSec, explicitRetryButton: publishPostRetriedAfterWait, retryOnlyPreflight: publishPostRetriedAfterWait,
      freshExplicitPublishConfirmation: publishPostRetriedAfterWait, recoveryAttempts: publishPostRetriedAfterWait ? 1 : 0,
      finalStatus: published.status(), remoteReviewCount: provider.mergeRequests().length, workspaceId: target.workspaceId,
      workspaceMemberId: target.workspaceMemberId, quotaChanged: false, productApiRoutesMocked: false }, null, 2));
    expect(published.ok(), `final Publish HTTP ${published.status()}`).toBe(true);
    expect(published.request().headers()['x-od-workspace-id']).toBe(target.workspaceId);
    expect(published.request().headers()['x-od-workspace-member-id']).toBe(target.workspaceMemberId);
    const result = await published.json() as PublishResult;
    expect(result.kind).toBe('in_review');
    expect(provider.mergeRequests()).toHaveLength(1);
    expect(provider.mergeRequests()[0]).toMatchObject({ source_branch: secondAccepted.target!.ownBranch, target_branch: 'main', state: 'opened' });
    expect(await provider.headOf('atlas/prototype', 'refs/heads/main')).toBe(advanced);
    await page.screenshot({ path: testInfo.outputPath('existing-explicit-review.png') });
    await writeFile(testInfo.outputPath('existing-repository-evidence.json'), JSON.stringify({ projectId, repositoryId: remote.id,
      sourceWorkspaceId: source.workspaceId, targetWorkspaceId: target.workspaceId, groupAccess: 30, repositoryAccess: 40,
      mainSeed: remote.seedHead, mainAdvancedByExternalActor: advanced, mainUnchangedByProduct: true,
      priorGitVersions: prior.versions.map((version) => version.versionId), ownHead, oldOwnHead,
      firstOwnBranch: accepted.target!.ownBranch, secondOwnBranch: secondAccepted.target!.ownBranch,
      readonlyCancelVerified: true, emptyAndCiBlocked: true, conflictResolvedWithRealRename: true,
      coldPendingSourceHeadersVerified: true, coldFailedCode: 'GITLAB_ASSOCIATION_REF_MOVED', explicitFreshConfirmation: true,
      readySource403Target200: true, historyTargetHeadersVerified: true, historyInitialStatus: historyResult.status(), historyRateLimitedThenExplicitlyRefreshed: manualRefreshObserved, historyRetryAfterSec: observedRetryAfterSec, bothReachableGitHistoriesPreserved: true,
      publishPreflightInitialStatus: initialPreflight.status(), publishRetriedAfterWait, publishRetryAfterSec,
      publishPostInitialStatus: initialPublish.status(), publishPostRetriedAfterWait, publishPostRetryAfterSec,
      oldPreparedLinePreserved: true, mainPushes: 0, repositorySettingsWrites: 0, mergeRequestsBeforePublish: 0, mergeRequestsAfterExplicitPublish: 1, publishResult: 'in_review', secondUserApprovalOrMergeTested: false,
      nativeHub: true, hubClock: 'CLI default Date.now; no injected fixed clock', externalGitLab: 'fixture', productApiRoutesMocked: false,
      unsupportedSharedSourceTested: false, sameSqlRowProof: 'separate backend native witness; browser does not inspect SQLite',
    }, null, 2));
    succeeded = true;
  } finally {
    pausePush = null; release?.();
    const closed = await Promise.allSettled([native?.close(!succeeded), provider.close()]);
    const failure = closed.find((result) => result.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
  }
});
