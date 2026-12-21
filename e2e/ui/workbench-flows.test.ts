import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import type { APIResponse, Page, TestInfo } from '@playwright/test';
import {
  AUTH_LOGIN_PATH, mergePageDesignedFrom, pageDesignedFromRecord, projectFeishuTargetPath, projectRequirementFeishuCommentsPath, USER_FEISHU_PATH, USER_FEISHU_SPACES_PATH, userFeishuSpaceNodesPath,
  WORKSPACE_DESIGN_SYSTEM_DEFAULT_PATH,
} from '@open-design/contracts';
import type {
  AutomationEvolutionProposalResponse,
  ConversationResponse,
  FeatureGroupResponse,
  FeatureGroupsListResponse,
  FeishuDocComment,
  FeishuRequirementDocResponse,
  FeishuRequirementDriftResponse,
  FeishuProjectTargetRequest,
  FeishuProjectTargetResponse,
  ProjectGitLabSetupStatus,
  RequirementsStatusResponse,
  ShareLinkResolveResponse,
  ShareLinkResponse,
  WorkbenchPinResponse,
  WorkspaceDirectoryResponse,
} from '@open-design/contracts';
import { figBrief, hasSketch } from '@/playwright/fig-project';
import { startFakeGitLab } from '@/collab-hub-core/fake-gitlab';
import { activeArtifactPreviewFrame } from '@/playwright/artifact-preview';
import { suppressWhatsNew } from '@/playwright/mock-factory';
import { startNativeGitLabRuntime } from '@/playwright/native-gitlab-runtime';
import { clusterTest, expect, test } from '@/playwright/suite';
import { T } from '@/timeouts';

test.use({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', colorScheme: 'light' });

async function preferChinese(page: Page) {
  await page.addInitScript(() => {
    if (window.top !== window) return;
    const key = 'od.workbench.prefs.v1';
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({ locale: 'zh' }));
  });
}

clusterTest('persists Workbench settings and previews an imported project through the native Hub', async ({ browser }, testInfo) => {
  clusterTest.setTimeout(T.xlong * 5);
  const providerRoot = testInfo.outputPath('settings-gitlab');
  await mkdir(providerRoot, { recursive: true });
  const gitlabUserId = 4501;
  const outsiderId = 4502;
  const reviewerId = 4503;
  const teamId = 7500;
  let browserUserId = gitlabUserId;
  const gitlab = await startFakeGitLab({
    root: providerRoot,
    validTokens: () => null,
    oauth: {
      browserUser: () => browserUserId,
      users: [gitlabUserId, outsiderId, reviewerId].map((userId) => ({
        memberId: `mem-workbench-${userId}`,
        userId,
        username: `workbench-${userId}`,
        name: `Workbench ${userId}`,
        email: `workbench-${userId}@example.test`,
        scope: 'api read_user write_repository openid profile email',
      })),
    },
  });

  try {
    gitlab.addGroup({ id: teamId, fullPath: 'workbench-team', members: { [gitlabUserId]: 40, [reviewerId]: 30 } });
    const runtime = await startNativeGitLabRuntime(browser, testInfo, gitlab.url, { locale: 'zh-CN' });
    try {
      const { page } = runtime;
      await preferChinese(page);
      await page.setViewportSize({ width: 1440, height: 900 });
      await suppressWhatsNew(page);
      const browserErrors: string[] = [];
      page.on('pageerror', (error) => browserErrors.push(error.message));
      const settingsPath = '/settings?section=design-system';
      // Use the same OAuth endpoint as the sign-in button. The settings test
      // does not need to compile the legacy account page before signing in.
      const login = await page.goto(`${AUTH_LOGIN_PATH}?next=${encodeURIComponent(settingsPath)}`, {
        waitUntil: 'commit', timeout: T.xlong,
      });
      expect(login?.ok(), 'GitLab OAuth must land on the Workbench settings page').toBeTruthy();
      await expect(page).toHaveURL(new URL(settingsPath, runtime.webUrl).href);
      const session = await page.request.get('/api/auth/me');
      expect(session.ok()).toBeTruthy();
      expect(await session.json()).toMatchObject({
        mode: 'multi-user', principal: { kind: 'user', hubUserId: String(gitlabUserId) },
      });

      const directoryResponse = await page.request.get('/api/workspace/directory');
      expect(directoryResponse.ok(), await directoryResponse.text()).toBeTruthy();
      const { items } = await directoryResponse.json() as WorkspaceDirectoryResponse;
      const workspace = items.find(({ workspaceType }) => workspaceType === 'personal');
      if (!workspace) throw new Error('The signed-in test user has no personal workspace');
      const workspaceHeaders = {
        origin: runtime.webUrl,
        'x-od-workspace-id': workspace.workspaceId,
        'x-od-workspace-member-id': workspace.workspaceMemberId,
      };
      const title = '工作台验收设计体系';
      const system = await page.request.post('/api/design-systems', {
        headers: workspaceHeaders,
        data: { title, status: 'published' },
      });
      expect(system.status(), await system.text()).toBe(201);
      const { designSystem: { id: systemId } } = await system.json() as { designSystem: { id: string } };

      await page.goto(settingsPath);
      const settings = page.getByTestId('settings-workspace-default-ds');
      const picker = settings.getByRole('button', { name: '默认设计体系' });
      await expect(picker).toHaveText('不设置', { timeout: T.xlong });
      await expect(settings.locator('select')).toHaveCount(0);
      await picker.press('ArrowDown');
      const options = settings.getByRole('listbox').getByRole('option');
      await expect(settings.getByRole('option', { name: title })).toBeVisible();
      const optionIndex = (await options.allTextContents()).map((label) => label.trim()).indexOf(title);
      expect(optionIndex).toBeGreaterThan(0);
      for (let index = 0; index < optionIndex; index += 1) await picker.press('ArrowDown');
      const savedDefault = page.waitForResponse((response) => response.request().method() === 'PUT'
        && new URL(response.url()).pathname === WORKSPACE_DESIGN_SYSTEM_DEFAULT_PATH(workspace.workspaceId), { timeout: T.long });
      await picker.press('Enter');
      const defaultResponse = await savedDefault;
      expect(defaultResponse.ok(), await defaultResponse.text()).toBeTruthy();
      expect(await defaultResponse.json()).toMatchObject({ designSystemId: systemId });
      await page.reload();
      await expect(picker).toHaveText(title, { timeout: T.long });
      await page.screenshot({ path: testInfo.outputPath('workbench-default-design-system-1440x900.png'), animations: 'disabled' });

      await page.getByRole('tab', { name: 'AI 代理' }).click();
      const credentials = page.getByTestId('my-credentials-block');
      await credentials.getByTestId('my-credentials-new').click({ timeout: T.long });
      const dialog = page.getByTestId('new-credential-dialog');
      await dialog.getByTestId('new-credential-source-api-key').click();
      const runner = dialog.getByTestId('new-credential-runner');
      await expect(dialog.locator('select')).toHaveCount(0);
      await runner.press('ArrowDown');
      await expect(dialog.getByRole('listbox')).toBeVisible();
      await runner.press('Escape');
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole('listbox')).toHaveCount(0);
      await runner.press('ArrowDown');
      await dialog.getByRole('option', { name: 'Claude Code' }).click();
      await expect(dialog.getByTestId('new-credential-env')).toHaveText('ANTHROPIC_API_KEY');
      const credentialName = 'Workbench 验收凭证';
      await dialog.getByTestId('new-credential-name').fill(credentialName);
      await dialog.getByTestId('new-credential-secret').evaluate((element) => {
        const data = new DataTransfer();
        data.setData('text/plain', 'fixture-only-workbench');
        element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
      });
      const savedCredential = page.waitForResponse((response) => response.request().method() === 'POST'
        && new URL(response.url()).pathname === '/api/credentials', { timeout: T.long });
      await dialog.getByTestId('new-credential-save').click();
      const credentialResponse = await savedCredential;
      expect(credentialResponse.ok(), `Credential creation returned HTTP ${credentialResponse.status()}`).toBeTruthy();
      await expect(credentials.getByText(credentialName, { exact: true })).toBeVisible({ timeout: T.long });
      await page.goto('/settings?section=agents');
      await expect(credentials.getByText(credentialName, { exact: true })).toBeVisible({ timeout: T.long });
      const projectPage = await clusterTest.step('open workspace-scoped imported files', () => {
        return verifyImportedPrototypeWorkspace(page, testInfo, workspaceHeaders, systemId);
      });
      await clusterTest.step('create, rename, and refresh a persisted feature group', () => {
        return verifyProjectFeatureGroups(page, projectPage, workspaceHeaders, testInfo);
      });
      await clusterTest.step('read real prototype links in the project flow', async () => {
        const canvas = page.getByTestId('wb-userflow-canvas');
        await expect(canvas.getByText('3 页面 · 0 流转', { exact: true })).toBeVisible({ timeout: T.long });
        const updatedFile = await page.request.post(`/api${projectPage}/files`, {
          headers: workspaceHeaders,
          data: {
            name: 'index.html',
            content: '<!doctype html><meta charset="utf-8"><h1>模型服务</h1><a href="details.html">查看服务详情</a>',
          },
        });
        expect(updatedFile.ok(), await updatedFile.text()).toBeTruthy();
        await expect(canvas.getByText('3 页面 · 1 流转', { exact: true })).toBeVisible({ timeout: T.long });
        const from = canvas.getByRole('article').filter({ has: page.getByRole('button', { name: 'index.html', exact: true }) });
        await expect(from.getByText('查看服务详情', { exact: true })).toBeVisible();
        await expect(from.getByRole('button', { name: 'details.html', exact: true })).toBeVisible();
      });
      await clusterTest.step('share a project prototype with engineering from the preview', async () => {
        await page.getByRole('button', { name: 'index.html', exact: true }).click();
        await page.getByRole('button', { name: '分享原型', exact: true }).click({ timeout: T.long });
        const dialog = page.getByRole('dialog', { name: '分享原型' });
        await dialog.getByRole('button', { name: '创建链接', exact: true }).click();
        const link = dialog.getByRole('textbox', { name: '分享链接地址' });
        await expect(link).toHaveValue(/\/share\/[A-Za-z0-9_-]+$/);
        await page.goto(await link.inputValue());
        const preview = page.getByRole('region', { name: '原型预览' });
        await expect(preview.locator('iframe').contentFrame().getByRole('heading', { name: '模型服务' })).toBeVisible({ timeout: T.long });
        await expect(page.getByRole('region', { name: '需求文档' })).toHaveCount(0);
      });
      await clusterTest.step('publish and revoke an anonymous snapshot of a confirmed requirement and prototype', async () => {
        const visitor = await browser.newContext({ baseURL: runtime.webUrl });
        try {
          await verifyPublicShare(page, await visitor.newPage(), testInfo, projectPage, workspaceHeaders);
        } finally {
          await visitor.close();
        }
      });
      await clusterTest.step('read a team link with current workspace membership', async () => {
        const team = items.find(({ workspaceId }) => workspaceId === `g${teamId}`);
        if (!team) throw new Error('The authorized GitLab group was not listed in the workspace directory');
        const teamHeaders = {
          ...workspaceHeaders,
          'x-od-workspace-id': team.workspaceId,
          'x-od-workspace-member-id': team.workspaceMemberId,
        };
        const { sharePath, projectPath, linkId } = await verifyTeamShare(page, testInfo, teamId, workspaceHeaders, teamHeaders);
        const figApi = projectPath + '/requirements/models/fig';
        const fig = await page.request.post(figApi, {
          headers: teamHeaders,
          data: { action: 'generate', expected: 0, source: 'draft' },
        });
        let reviewLink: ShareLinkResponse['shareLink'] | undefined;
        if (!hasSketch) {
          expect(fig.status()).toBe(422);
          expect((await fig.json()).error.message).toContain('未配置原始 Sketch');
        } else {
          expect(fig.ok(), (await fig.text()).slice(0, 175)).toBeTruthy();
          const figShare = await page.request.post(projectPath + '/share-links', {
            headers: teamHeaders, data: { fig: true, reqId: 'models', access: 'team', versionMode: 'locked', lockedVersion: 1 },
          });
          expect(figShare.ok(), await figShare.text()).toBeTruthy();
          reviewLink = (await figShare.json() as ShareLinkResponse).shareLink;
        }
        const pid = projectPath.split('/').pop();
        const figPath = '/projects/' + pid + '?figProject=' + pid + '&figRequirement=models';
        const personalConversation = await page.request.post(`${projectPath}/requirements/models/assistant-conversation`, { headers: teamHeaders });
        expect(personalConversation.ok(), await personalConversation.text()).toBeTruthy();
        const { conversationId } = await personalConversation.json() as { conversationId: string };
        const assistantMessages = `${projectPath}/conversations/${conversationId}/messages`;
        const reviewer = await browser.newContext({ baseURL: runtime.webUrl, locale: 'zh-CN' });
        let scopedPreviewUrl: string | null = null;
        try {
          const reviewerPage = await reviewer.newPage();
          await preferChinese(reviewerPage);
          browserUserId = reviewerId;
          await reviewerPage.goto(`${AUTH_LOGIN_PATH}?next=${encodeURIComponent(sharePath)}`);
          const reviewerSession = await reviewer.request.get('/api/auth/me');
          expect(await reviewerSession.json()).toMatchObject({ principal: { kind: 'user', hubUserId: String(reviewerId) } });
          const reviewerDirectory = await reviewer.request.get('/api/workspace/directory');
          expect(reviewerDirectory.ok()).toBeTruthy();
          const reviewerTeam = (await reviewerDirectory.json() as WorkspaceDirectoryResponse).items.find((item) => item.workspaceId === team.workspaceId);
          if (!reviewerTeam) throw new Error('The reviewer has no team workspace membership');
          const reviewerHeaders = {
            ...teamHeaders,
            'x-od-workspace-member-id': reviewerTeam.workspaceMemberId,
          };
          const reviewerConversations = await reviewer.request.get(`${projectPath}/conversations`, { headers: reviewerHeaders });
          expect(reviewerConversations.ok(), await reviewerConversations.text()).toBeTruthy();
          expect(await reviewerConversations.json()).not.toMatchObject({
            conversations: expect.arrayContaining([expect.objectContaining({ id: conversationId })]),
          });
          expect((await reviewer.request.get(assistantMessages, { headers: reviewerHeaders })).status()).toBe(404);
          const resolved = await reviewer.request.get(`/api${sharePath}`);
          expect(resolved.ok(), await resolved.text()).toBeTruthy();
          const shared = await resolved.json() as ShareLinkResolveResponse;
          expect(shared).toMatchObject({ status: null, teamRequirement: { version: null, title: '模型管理' } });
          expect(shared.teamRequirement?.markdown).toContain('按团队归属筛选模型。');
          scopedPreviewUrl = shared.previewUrl;
          await expect(reviewerPage.getByRole('region', { name: '需求文档' }).getByText('按团队归属筛选模型。')).toBeVisible({ timeout: T.long });
          await expect(reviewerPage.frameLocator('iframe').getByRole('heading', { name: '模型列表' })).toBeVisible();
          if (reviewLink) {
            const view = await reviewer.request.get(figApi + '?revision=1', { headers: reviewerHeaders });
            expect(view.ok()).toBeTruthy();
            await reviewerPage.goto(reviewLink.url);
            await reviewerPage.getByRole('button', { name: '评论', exact: true }).click({ timeout: T.long });
            await reviewerPage.locator('[data-layer="tests/page-header"]').click();
            await reviewerPage.getByPlaceholder('添加评论').fill('review one');
            await reviewerPage.getByRole('button', { name: '发送评论' }).click();
            await expect(reviewerPage.getByText('review one')).toBeVisible();
            await page.goto(figPath);
            await page.getByRole('button', { name: '评论', exact: true }).click({ timeout: T.long });
            await expect(page.getByText('review one')).toBeVisible();
            await page.getByLabel('回复评论').fill('updated');
            await page.getByRole('button', { name: '回复', exact: true }).click();
            await expect(reviewerPage.getByText('updated', { exact: true })).toBeVisible({ timeout: T.long });
            await page.getByRole('button', { name: '解决', exact: true }).click();
            await expect(page.getByText('重新打开')).toBeVisible();
          }
        } finally {
          await reviewer.close();
        }
        const visitor = await browser.newContext({ baseURL: runtime.webUrl });
        try {
          const anonymous = await visitor.request.get(`/api${sharePath}`);
          expect(anonymous.status(), await anonymous.text()).toBe(401);
          const visitorPage = await visitor.newPage();
          await visitorPage.goto(sharePath);
          const signIn = visitorPage.getByRole('link', { name: /^(登录|Sign in)$/u });
          await expect(signIn).toBeVisible({ timeout: T.long });
          await expect(signIn).toHaveAttribute('href', `${AUTH_LOGIN_PATH}?next=${encodeURIComponent(sharePath)}`);
          await expect(visitorPage.locator('iframe')).toHaveCount(0);

          browserUserId = outsiderId;
          await signIn.click();
          await expect.poll(async () => (await visitor.request.get('/api/auth/me')).json(), {
            timeout: T.long,
          }).toMatchObject({ principal: { kind: 'user', hubUserId: String(outsiderId) } });
          if (reviewLink) {
            const blockedShare = await visitor.request.get('/api/share/' + reviewLink.token);
            expect([403, 404]).toContain(blockedShare.status());
          }
          const blocked = await visitor.request.get(figApi);
          expect([403, 404]).toContain(blocked.status());
          const denied = await visitor.request.get(`/api${sharePath}`);
          expect(denied.status(), await denied.text()).toBe(403);
          await expect(visitorPage.getByText(/你没有这个项目的访问权限|You do not have access to this project/)).toBeVisible({ timeout: T.long });
          await expect(visitorPage.locator('iframe')).toHaveCount(0);
        } finally {
          await visitor.close();
        }
        const revoked = await page.request.delete(`${projectPath}/share-links/${linkId}`, { headers: teamHeaders });
        expect(revoked.ok(), await revoked.text()).toBeTruthy();
        if (!scopedPreviewUrl) throw new Error('The team snapshot did not return a scoped preview URL');
        expect((await page.request.get(scopedPreviewUrl)).status()).toBe(404);
      });
      expect(browserErrors).toEqual([]);
    } finally {
      await runtime.close();
    }
  } finally {
    await gitlab.close();
  }
});

async function verifyPublicShare(owner: Page, visitor: Page, testInfo: TestInfo, projectPage: string, headers: Record<string, string>) {
  const projectApi = `/api${projectPage}`;
  const reqId = 'public-preview';
  const reqApi = `${projectApi}/requirements/${reqId}`;
  const title = '公开原型验收';
  const publishedText = '浏览器可以核对这一版的验收标准。';
  const privateText = '未发布的工作区草稿。';
  const preview = '已发布模型列表';
  const writeFile = async (name: string, content: string) => {
    const response = await owner.request.post(`${projectApi}/files`, { headers, data: { name, content } });
    expect(response.ok(), await response.text()).toBeTruthy();
  };
  await writeFile('index.html', `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/assets/share.css"><h1>${preview}</h1>`);
  await writeFile('assets/share.css', '@import "/assets/appearance/typography.css";');
  await writeFile('assets/appearance/typography.css', 'h1 { font-style: italic; background-image: url(/assets/appearance/mark.svg); } h1::before { content: "url(/literal/example.svg)"; }');
  await writeFile('assets/appearance/mark.svg', '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 4"><circle cx="2" cy="2" r="1"/></svg>');
  const requirement = await owner.request.post(`${projectApi}/requirements`, { headers, data: {
    id: reqId, title, content: `# ${title}\n\n## 验收标准\n${publishedText}\n`,
  } });
  expect(requirement.status(), await requirement.text()).toBe(201);
  const status = await owner.request.get(reqApi, { headers });
  expect(status.ok(), await status.text()).toBeTruthy();
  const { contentSha256 } = await status.json() as RequirementsStatusResponse;
  const confirmed = await owner.request.post(`${reqApi}/confirm`, { headers, data: { mode: 'direct', expectedContentSha256: contentSha256 } });
  expect(confirmed.ok(), await confirmed.text()).toBeTruthy();
  const linked = await owner.request.post(`${projectApi}/share-links`, { headers, data: {
    reqId, screenId: 'index.html', access: 'public', publishPreview: true,
  } });
  expect(linked.status(), await linked.text()).toBe(201);
  const { shareLink } = await linked.json() as ShareLinkResponse;
  await writeFile('index.html', '<!doctype html><meta charset="utf-8"><h1>未发布的页面更新</h1>');
  const draft = await owner.request.put(`${reqApi}/draft`, { headers, data: { content: `# ${title}\n\n## 变更\n${privateText}\n` } });
  expect(draft.ok(), await draft.text()).toBeTruthy();

  const publicApi = `/api${shareLink.url}`;
  const resolved = await visitor.request.get(publicApi);
  expect(resolved.ok(), await resolved.text()).toBeTruthy();
  const shared = await resolved.json() as ShareLinkResolveResponse;
  expect(shared).toMatchObject({ status: null, publicRequirement: { version: 1, title }, pages: ['index.html'] });
  expect(shared.pins).toBeUndefined();
  expect(shared.shareLink.createdBy).toBeUndefined();
  if (!shared.previewUrl) throw new Error('The public snapshot did not return an iframe URL');
  const otherPage = await visitor.request.get(`${publicApi}/files/details.html`);
  expect(otherPage.status()).toBe(404);
  await visitor.setViewportSize({ width: 1440, height: 900 });
  const stylesheetImage = visitor.waitForResponse((response) => new URL(response.url()).pathname
    === `${publicApi}/files/assets/appearance/mark.svg`, { timeout: T.long });
  await visitor.goto(shareLink.url);
  const doc = visitor.getByRole('region', { name: /^(需求文档|Requirement document)$/u });
  await expect(doc.getByText(publishedText)).toBeVisible({ timeout: T.long });
  await expect(doc.getByText(privateText)).toHaveCount(0);
  const frame = visitor.locator('iframe');
  await expect(frame).toHaveAttribute('sandbox', 'allow-scripts');
  const heading = frame.contentFrame().getByRole('heading', { name: preview });
  await expect(heading).toBeVisible();
  await expect(heading).toHaveCSS('font-style', 'italic');
  expect((await stylesheetImage).ok()).toBeTruthy();
  expect(await heading.evaluate((element) => window.getComputedStyle(element, '::before').content)).toBe('"url(/literal/example.svg)"');
  const visitorSession = await visitor.request.get('/api/auth/me');
  expect(visitorSession.ok()).toBeTruthy();
  expect(await visitorSession.json()).toMatchObject({ mode: 'multi-user', principal: null });
  await visitor.screenshot({ path: testInfo.outputPath('workbench-public-share-1440x900.png'), animations: 'disabled' });

  const revoked = await owner.request.delete(`${projectApi}/share-links/${shareLink.id}`, { headers });
  expect(revoked.ok(), await revoked.text()).toBeTruthy();
  const [entryAfterRevoke, assetAfterRevoke] = await Promise.all([
    visitor.request.get(publicApi), visitor.request.get(shared.previewUrl),
  ]);
  expect(entryAfterRevoke.status()).toBe(404);
  expect(assetAfterRevoke.status()).toBe(404);
}

async function withGitLabLeaseRetry(send: () => Promise<APIResponse>, canRetry?: () => Promise<boolean>): Promise<APIResponse> {
  let response = await send();
  for (let retry = 0; response.status() === 429 && retry < 3; retry += 1) {
    const { error } = await response.json() as { error?: { code?: string; details?: { retryAfterSec?: number; retryable?: boolean } } };
    const seconds = error?.details?.retryAfterSec;
    if (error?.code !== 'GITLAB_LEASE_RATE_LIMITED' || !error.details?.retryable
      || typeof seconds !== 'number' || !Number.isSafeInteger(seconds) || seconds < 1 || seconds > 60) break;
    await delay(seconds * 1000);
    if (canRetry && !await canRetry()) break;
    response = await send();
  }
  return response;
}

async function verifyTeamShare(page: Page, testInfo: TestInfo, teamId: number,
  ownerHeaders: Record<string, string>, teamHeaders: Record<string, string>) {
  const projectId = randomUUID();
  const projectPath = `/api/projects/${projectId}`;
  const created = await page.request.post('/api/projects', {
    headers: ownerHeaders,
    data: {
      id: projectId, name: '团队分享验收', skillId: null, designSystemId: null,
      gitlab: { namespace: { groupId: teamId }, slug: 'team-share' },
    },
  });
  expect(created.status(), await created.text()).toBe(202);
  await expect.poll(async () => {
    const response = await page.request.get(`${projectPath}/gitlab/status`, { headers: teamHeaders });
    if (!response.ok()) return response.status();
    return ((await response.json()) as ProjectGitLabSetupStatus).scaffold?.state;
  }, { timeout: T.xlong }).toBe('ready');

  const draftText = '按团队归属筛选模型。';
  const requirement = await withGitLabLeaseRetry(() => page.request.post(`${projectPath}/requirements`, {
    headers: teamHeaders,
    data: { id: 'models', title: '模型管理', content: `# 模型管理\n\n## 验收标准\n${draftText}\n` },
  }), async () => (await page.request.get(`${projectPath}/requirements/models`, { headers: teamHeaders })).status() === 404);
  expect(requirement.status(), await requirement.text()).toBe(201);
  const pages = [['index.html', '模型列表'], ['details.html', '模型详情']] as const;
  for (const [name, heading] of pages) {
    const saved = await withGitLabLeaseRetry(() => page.request.post(`${projectPath}/files`, {
      headers: teamHeaders,
      data: { name, content: `<!doctype html><meta charset="utf-8"><h1>${heading}</h1>` },
    }));
    expect(saved.ok(), await saved.text()).toBeTruthy();
  }
  const prototypeLink = await withGitLabLeaseRetry(() => page.request.post(`${projectPath}/share-links`, {
    headers: teamHeaders, data: { screenId: 'index.html', access: 'team' },
  }));
  expect(prototypeLink.status(), await prototypeLink.text()).toBe(201);
  const { shareLink: projectShare } = await prototypeLink.json() as ShareLinkResponse;
  const projectPreview = await page.request.get(`/api${projectShare.url}`);
  expect(projectPreview.ok(), await projectPreview.text()).toBeTruthy();
  expect(await projectPreview.json()).toMatchObject({ pages: ['index.html'], selectedPage: 'index.html', requirement: null });
  const pinText = '确认团队筛选入口。';
  const replyText = '已核对列表筛选。';
  const pinResponse = await page.request.post(`${projectPath}/pins`, {
    headers: teamHeaders,
    data: { reqId: 'models', screenId: 'index.html', layerLabel: '列表筛选', xPct: 20, yPct: 30, body: pinText },
  });
  expect(pinResponse.status(), await pinResponse.text()).toBe(201);
  const { pin } = await pinResponse.json() as WorkbenchPinResponse;
  const reply = await page.request.post(`${projectPath}/pins/${pin.id}/replies`, { headers: teamHeaders, data: { body: replyText } });
  expect(reply.status(), await reply.text()).toBe(201);
  const link = await withGitLabLeaseRetry(() => page.request.post(`${projectPath}/share-links`, {
    headers: teamHeaders, data: { reqId: 'models', access: 'team' },
  }));
  expect(link.status(), await link.text()).toBe(201);
  const { shareLink } = await link.json() as ShareLinkResponse;
  const edited = await withGitLabLeaseRetry(() => page.request.put(`${projectPath}/requirements/models/draft`, {
    headers: teamHeaders,
    data: { content: figBrief('tests').content + '\n\n分享后修改的本人草稿。\n' },
  }));
  expect(edited.ok(), await edited.text()).toBeTruthy();
  const replacedPage = await withGitLabLeaseRetry(() => page.request.post(`${projectPath}/files`, {
    headers: teamHeaders,
    data: { name: 'index.html', content: '<!doctype html><meta charset="utf-8"><h1>分享后修改的模型列表</h1>' },
  }));
  expect(replacedPage.ok(), await replacedPage.text()).toBeTruthy();
  await page.goto(shareLink.url);
  const documentPane = page.getByRole('region', { name: '需求文档' });
  const prototypePane = page.getByRole('region', { name: '原型预览' });
  await expect(documentPane.getByText(draftText)).toBeVisible({ timeout: T.long });
  const iframe = prototypePane.locator('iframe');
  await expect(iframe).toHaveAttribute('sandbox', 'allow-scripts');
  await expect(iframe.contentFrame().getByRole('heading', { name: '模型列表' })).toBeVisible();
  expect((await documentPane.boundingBox())?.x ?? 0).toBeLessThan((await prototypePane.boundingBox())?.x ?? 0);
  const marker = prototypePane.getByRole('button', { name: `#${pin.pinNumber} 列表筛选` });
  await marker.click();
  const thread = prototypePane.getByRole('complementary', { name: '图钉批注' });
  await expect(thread.getByText(pinText)).toBeVisible();
  await expect(thread.getByText(replyText)).toBeVisible();
  await expect(thread.getByRole('textbox')).toHaveCount(0);
  await expect(thread.getByRole('button')).toHaveCount(1);
  await page.screenshot({ path: testInfo.outputPath('workbench-team-share-zh-light-1440x900.png'), animations: 'disabled' });

  await page.getByRole('button', { name: '切换原型页面' }).click();
  await page.getByRole('option', { name: 'details.html' }).click();
  await expect(iframe.contentFrame().getByRole('heading', { name: '模型详情' })).toBeVisible();
  await expect(marker).toHaveCount(0);
  await page.getByRole('button', { name: 'Switch to English' }).click();
  await page.getByRole('button', { name: 'Dark mode' }).click();
  await expect(page.getByRole('main')).toHaveAttribute('data-theme', 'dark');
  await expect(page.getByRole('region', { name: 'Requirement document' })).toBeVisible();
  const darkPreview = page.getByRole('region', { name: 'Prototype preview' }).locator('iframe');
  await expect(darkPreview).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await expect(darkPreview.contentFrame().getByRole('heading', { name: '模型详情' })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('workbench-team-share-en-dark-1440x900.png'), animations: 'disabled' });
  return { sharePath: shareLink.url, projectPath, linkId: shareLink.id };
}

test('opens an imported HTML prototype from its project before a requirement exists', async ({ page }, testInfo) => {
  test.setTimeout(T.xlong);
  await preferChinese(page);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await verifyImportedPrototypeWorkspace(page, testInfo);
  expect(errors).toEqual([]);
});

test('renders all Workbench routes in both languages and themes at 1440×900', async ({ page }, testInfo) => {
  test.setTimeout(T.xlong * 5);
  const projectId = randomUUID();
  const projectName = '视觉验收项目';
  const project = `/projects/${projectId}`;
  const projectApi = `/api${project}`;
  const reqId = 'models';
  const requirementTitle = '模型服务验收';
  const requirement = `${project}/req/${reqId}`;
  const requirementApi = `${projectApi}/requirements/${reqId}`;
  const runtimeErrors: string[] = [];
  page.on('pageerror', (error) => runtimeErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error' && !message.text().startsWith('Failed to load resource:')) runtimeErrors.push(message.text());
  });
  page.on('response', (response) => {
    if (response.status() >= 500) runtimeErrors.push(`${response.status()} ${new URL(response.url()).pathname}`);
  });

  const created = await page.request.post('/api/projects', { data: { id: projectId, name: projectName, skillId: null } });
  expect(created.ok(), await created.text()).toBeTruthy();
  const draft = `# ${requirementTitle}\n\n## 验收标准\n按团队筛选模型。\n`;
  const req = await page.request.post(`${projectApi}/requirements`, { data: { id: reqId, title: requirementTitle, content: draft } });
  expect(req.status(), await req.text()).toBe(201);
  const status = await page.request.get(requirementApi);
  expect(status.ok(), await status.text()).toBeTruthy();
  const { contentSha256 } = await status.json() as RequirementsStatusResponse;
  const confirmed = await page.request.post(`${requirementApi}/confirm`, { data: { mode: 'direct', expectedContentSha256: contentSha256 } });
  expect(confirmed.ok(), await confirmed.text()).toBeTruthy();
  const changed = await page.request.put(`${requirementApi}/draft`, { data: { content: `${draft}\n## 详情\n展示已选模型的运行状态。\n` } });
  expect(changed.ok(), await changed.text()).toBeTruthy();
  const file = await page.request.post(`${projectApi}/files`, {
    data: { name: 'index.html', content: '<!doctype html><meta charset="utf-8"><h1>模型服务</h1><p>按团队与运行状态筛选。</p>' },
  });
  expect(file.ok(), await file.text()).toBeTruthy();
  const pin = await page.request.post(`${projectApi}/pins`, {
    data: { reqId, screenId: 'index.html', layerLabel: '模型筛选', xPct: 25, yPct: 25, body: '核对筛选入口。' },
  });
  expect(pin.status(), await pin.text()).toBe(201);
  const createdLink = await page.request.post(`${projectApi}/share-links`, { data: { reqId, screenId: 'index.html', access: 'team' } });
  expect(createdLink.status(), await createdLink.text()).toBe(201);
  const { shareLink } = await createdLink.json() as ShareLinkResponse;

  const heading = (name: string | RegExp) => page.getByRole('heading', { name, exact: true });
  const selectedTab = (name: RegExp) => page.getByRole('tab', { name, selected: true });
  const views = [
    { name: 'home', path: '/', ready: heading(/^(需求工作台|Requirement Workbench)$/u) },
    { name: 'project', path: project, ready: heading(projectName) },
    { name: 'intake', path: `${project}/new`, ready: heading(/^(对话式梳理需求|Conversational Intake)$/u) },
    { name: 'document', path: `${requirement}?mode=document`, ready: heading(requirementTitle) },
    { name: 'prototype', path: `${requirement}?mode=prototype&screen=index.html&tab=annotations`, ready: page.frameLocator('iframe[title="index.html"]').getByRole('heading', { name: '模型服务' }) },
    { name: 'compare', path: `${requirement}?mode=compare&screen=index.html`, ready: page.getByRole('region', { name: /^(需求文档对照区|Requirement sections)$/u }) },
    { name: 'review', path: `${requirement}?mode=review`, ready: page.getByTestId('wb-verification-report') },
    { name: 'memory', path: `/memory?projectId=${projectId}`, ready: heading(/^(项目记忆库|Project Memory)$/u) },
    { name: 'automation', path: `/automation?projectId=${projectId}`, ready: heading(/^(需求与原型自动化|Workflow Automation)$/u) },
    { name: 'settings-agents', path: '/settings?section=agents', ready: selectedTab(/^(AI 代理|AI Agents)$/u) },
    { name: 'settings-feishu', path: `/settings?section=feishu&projectId=${projectId}`, ready: selectedTab(/^(飞书授权与机器人|Feishu & Bot)$/u) },
    { name: 'settings-design-system', path: '/settings?section=design-system', ready: selectedTab(/^(设计体系|Design System)$/u) },
    { name: 'share', path: shareLink.url, ready: page.getByRole('region', { name: /^(需求文档|Requirement document)$/u }) },
  ];

  const shell = page.locator('.wb-shell');
  const zhControl = page.getByRole('button', { name: /^(切换语言|Switch to English)$/u });
  const enControl = page.getByRole('button', { name: /^(Switch language|切换中文)$/u });
  const themeControl = page.getByRole('button', { name: /^(切换主题|Toggle theme|深色模式|Dark mode)$/u });
  await page.goto('/');
  await expect(heading('Requirement Workbench')).toBeVisible({ timeout: T.long });
  for (const view of views) {
    await test.step(`Capture ${view.name} in four display modes`, async () => {
      await page.goto(view.path);
      await expect(view.ready).toBeVisible({ timeout: T.long });
      if (view.name === 'prototype') {
        await page.getByRole('button', { name: /图钉 #1|Pin #1/u }).click();
        await expect(page.getByTestId('wb-pin-thread-popover')).toBeVisible();
      }
      for (const locale of ['zh', 'en'] as const) {
        const currentControl = locale === 'zh' ? zhControl : enControl;
        const switchControl = locale === 'zh' ? enControl : zhControl;
        if (await switchControl.isVisible()) await switchControl.click();
        await expect(currentControl).toBeVisible();
        for (const theme of ['light', 'dark'] as const) {
          if (await shell.getAttribute('data-theme') !== theme) await themeControl.click();
          await expect(shell).toHaveAttribute('data-theme', theme);
          await expect(view.ready).toBeVisible();
          await expect(shell.locator('select')).toHaveCount(0);
          const hasOverflow = await shell.evaluate((element) => element.scrollWidth > element.clientWidth + 1
            || document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
          expect(hasOverflow, `${view.name} ${locale} ${theme} has horizontal overflow`).toBe(false);
          await page.screenshot({
            path: testInfo.outputPath(`workbench-visual-${view.name}-${locale}-${theme}-1440x900.png`),
            animations: 'disabled',
            style: 'nextjs-portal { visibility: hidden; }',
          });
          if (view.name === 'document' && locale === 'zh' && theme === 'light') {
            const stage = page.locator('.wb-3col > .wb-stage-col');
            const openWidth = await stage.evaluate((element) => element.clientWidth);
            await page.getByRole('button', { name: '收起面板' }).click();
            const expand = page.getByRole('button', { name: '展开 AI/批注' });
            await expect(expand).toHaveAttribute('aria-expanded', 'false');
            await expect.poll(() => stage.evaluate((element) => element.clientWidth)).toBeGreaterThan(openWidth + 300);
            await page.screenshot({ path: testInfo.outputPath('workbench-visual-document-panel-closed-1440x900.png'), animations: 'disabled' });
            await expand.click();
          }
        }
      }
    });
  }
  expect(runtimeErrors).toEqual([]);
});

async function verifyImportedPrototypeWorkspace(page: Page, testInfo: TestInfo, headers: Record<string, string> = {}, expectedDesignSystemId?: string) {
  const projectId = randomUUID();
  const projectPage = `/projects/${projectId}`;
  const projectApi = `/api${projectPage}`;
  const project = await page.request.post('/api/projects', {
    headers,
    data: { id: projectId, name: '导入的原型项目', skillId: null },
  });
  expect(project.ok(), await project.text()).toBeTruthy();
  if (expectedDesignSystemId) {
    expect(await project.json()).toMatchObject({ project: { designSystemId: expectedDesignSystemId } });
  }
  const files = [
    ['details.html', '服务详情 · 导入验收'],
    ['index.html', '模型服务 · 导入验收'],
    ['design-system/preview/components/button.html', '组件示例 · 导入验收'],
    ['index.variants/empty.html', '模型服务空状态 · 导入验收'],
  ] as const;
  for (const [name, heading] of files) {
    const saved = await page.request.post(`${projectApi}/files`, {
      headers,
      data: { name, content: `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><main><h1>${heading}</h1></main></html>` },
    });
    expect(saved.ok(), await saved.text()).toBeTruthy();
  }

  await page.goto(projectPage);
  await expect(page.getByRole('heading', { name: '导入的原型项目' })).toBeVisible({ timeout: T.long });
  await expect(page.getByText(/共 0 项需求 · 3 个原型画布|0 requirements · 3 screens/)).toBeVisible({ timeout: T.long });
  await expect(page.getByRole('button', { name: /design-system\/preview/ })).toHaveCount(0);
  const asset = await page.request.get(`${projectApi}/raw/design-system/preview/components/button.html`, { headers });
  expect(asset.ok()).toBeTruthy();
  await page.getByRole('button', { name: /原型工作区|Prototype Workspace/ }).click();
  await expect(page).toHaveURL(new URL(`${projectPage}?view=prototype&screen=index.html`, page.url()).href);
  const indexFrame = page.locator('iframe[title="index.html"]');
  await expect(indexFrame).toHaveAttribute('sandbox', 'allow-scripts');
  await expect(page.frameLocator('iframe[title="index.html"]').getByRole('heading', { name: files[1][1] })).toBeVisible({ timeout: T.long });
  await expect(page.getByRole('button', { name: /放置图钉|Place a pin/ })).toHaveCount(0);

  const inventory = page.getByRole('navigation', { name: /原型页面目录|Prototype pages/ });
  await expect(inventory.getByRole('button', { name: /design-system\/preview/ })).toHaveCount(0);
  await expect(inventory.getByRole('button', { name: 'index.html' })).toHaveAttribute('aria-current', 'page');
  const indexEntry = inventory.getByRole('listitem').filter({
    has: page.getByRole('button', { name: 'index.html', exact: true }),
  });
  await expect(indexEntry.getByRole('button', { name: files[3][0] })).toBeVisible();
  const detailsPage = inventory.getByRole('button', { name: 'details.html' });
  await detailsPage.click();
  await expect(page).toHaveURL(new URL(`${projectPage}?view=prototype&screen=details.html`, page.url()).href);
  await page.reload();
  await expect(detailsPage).toHaveAttribute('aria-current', 'page');
  const detail = page.frameLocator('iframe[title="details.html"]');
  await expect(detail.getByRole('heading', { name: files[0][1] })).toBeVisible({ timeout: T.long });
  const previewSize = page.getByRole('button', { name: /预览尺寸|Preview size/ });
  const frameSize = () => detail.locator('body').evaluate(() => [window.innerWidth, window.innerHeight]);
  await previewSize.click();
  await page.getByRole('option', { name: /390 × 844/ }).click();
  await expect.poll(frameSize).toEqual([390, 844]);
  const freshPreview = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === `${projectApi}/preview-url` && url.searchParams.get('file') === files[0][0];
  });
  await page.getByRole('button', { name: /重新加载预览|Reload preview/ }).click();
  expect((await freshPreview).ok()).toBeTruthy();
  await expect(detail.getByRole('heading', { name: files[0][1] })).toBeVisible();
  await expect.poll(frameSize).toEqual([390, 844]);
  await previewSize.click();
  await page.getByRole('option', { name: /1280 × 800/ }).click();
  await expect.poll(frameSize).toEqual([1280, 800]);
  await expect.poll(async () => (await page.locator('iframe[title="details.html"]').boundingBox())?.width ?? 0).toBeLessThan(1280);
  await previewSize.click();
  await page.getByRole('option', { name: /自适应|^Fit$/ }).click();
  const updated = await page.request.post(`${projectApi}/files`, {
    headers,
    data: { name: 'details.html', content: '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><h1>服务详情已更新</h1></html>' },
  });
  expect(updated.ok(), await updated.text()).toBeTruthy();
  await expect(detail.getByRole('heading', { name: '服务详情已更新' })).toBeVisible({ timeout: T.long });
  await page.screenshot({
    path: testInfo.outputPath('workbench-imported-prototype-1440x900.png'),
    animations: 'disabled',
    style: 'nextjs-portal { visibility: hidden; }',
  });

  const desktop = page.viewportSize();
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await inventory.getByRole('button', { name: 'index.html' }).click();
    await expect(page.frameLocator('iframe[title="index.html"]').getByRole('heading', { name: files[1][1] })).toBeVisible();
    await expect.poll(async () => (await indexFrame.boundingBox())?.width ?? 0).toBeGreaterThan(250);
    await expect.poll(async () => {
      const frame = await indexFrame.boundingBox();
      return frame ? frame.x + frame.width : Infinity;
    }).toBeLessThanOrEqual(391);
    await page.goto(`${projectPage}/new`);
    const editor = page.locator('main textarea').first();
    await expect(editor).toBeVisible({ timeout: T.long });
    await expect.poll(async () => (await editor.boundingBox())?.width ?? 0).toBeGreaterThan(240);
    await editor.fill('aaa');
    await page.getByRole('button', { name: /生成归位方案|Propose Placement/ }).click();
    const draft = page.getByRole('region', { name: /需求草稿预览|Requirement draft preview/ });
    await expect(draft.getByText('aaa', { exact: true })).toBeVisible();
    await expect(page.getByText('OpenDesign AI', { exact: true })).toHaveCount(0);
    await expect(draft.getByText(/列表分页|Support pagination/)).toHaveCount(0);
    const title = page.getByRole('textbox', { name: /新需求标题|Requirement Title/ });
    await title.fill('GPU 筛选');
    await editor.fill('服务列表要支持按 GPU 型号筛选。');
    await page.getByRole('button', { name: /继续补充|Send Follow-up/ }).click();
    await expect(draft).toContainText('aaa');
    await expect(draft).toContainText('服务列表要支持按 GPU 型号筛选。');
    await expect(title).toHaveValue('GPU 筛选');
  } finally {
    if (desktop) await page.setViewportSize(desktop);
  }

  await page.goto('/');
  await page.getByRole('button', { name: /目标项目|Target Project/ }).click();
  await page.getByRole('option', { name: '导入的原型项目', exact: true }).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: /附加文件|Attach File/ }).click();
  const attachment = { name: 'ux-evidence.txt', mimeType: 'text/plain', buffer: Buffer.from('Attachment bytes from the Workbench composer') };
  await (await chooser).setFiles(attachment);
  await expect(page.getByText(attachment.name, { exact: true })).toBeVisible();
  const uploaded = page.waitForResponse((response) =>
    response.request().method() === 'POST' && new URL(response.url()).pathname === `${projectApi}/upload`);
  await page.getByRole('button', { name: /开始梳理需求|Start Intake/ }).click();
  const upload = await uploaded;
  expect(upload.ok(), await upload.text()).toBeTruthy();
  const uploadedPath = (await upload.json()).files[0].path as string;
  const content = await page.request.get(`${projectApi}/raw/${uploadedPath.split('/').map(encodeURIComponent).join('/')}`, { headers });
  expect(content.ok(), await content.text()).toBeTruthy();
  expect(await content.body()).toEqual(attachment.buffer);
  await expect(page.getByText(attachment.name, { exact: true }).first()).toBeVisible({ timeout: T.long });
  await expect(page).toHaveURL(/attachmentDraft=/u);
  await page.reload();
  await expect(page.getByText(attachment.name, { exact: true }).first()).toBeVisible({ timeout: T.long });
  return projectPage;
}

async function verifyProjectFeatureGroups(page: Page, projectPage: string, headers: Record<string, string>, testInfo: TestInfo) {
  const groupsPath = `/api${projectPage}/feature-groups`;
  const name = { zh: '模型部署', en: 'Model deployment' };
  const renamed = { ...name, zh: '模型服务部署' };
  await page.goto(projectPage);
  await page.getByRole('button', { name: '新建分组' }).click();
  const createForm = page.getByRole('form', { name: '新建分组' });
  const save = createForm.getByRole('button', { name: '保存分组' });
  await expect(save).toBeDisabled();
  await createForm.getByRole('textbox', { name: '中文名称' }).fill(name.zh);
  await createForm.getByRole('textbox', { name: '英文名称' }).fill(name.en);
  const [created] = await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname === groupsPath && response.request().method() === 'POST'),
    save.click(),
  ]);
  expect(created.status(), await created.text()).toBe(201);
  const { group } = await created.json() as FeatureGroupResponse;
  expect(group.name).toEqual(name);
  await expect(page.getByRole('heading', { name: name.zh })).toBeVisible();

  await page.getByRole('button', { name: `重命名 ${name.zh}` }).click();
  const renameForm = page.getByRole('form', { name: '重命名分组' });
  const groupPath = `${groupsPath}/${encodeURIComponent(group.id)}`;
  await renameForm.getByRole('textbox', { name: '中文名称' }).fill(renamed.zh);
  const [updated] = await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname === groupPath && response.request().method() === 'PATCH'),
    renameForm.getByRole('button', { name: '保存分组' }).click(),
  ]);
  expect(updated.ok(), await updated.text()).toBeTruthy();
  await expect(page.getByRole('heading', { name: renamed.zh })).toBeVisible();

  const events = page.waitForResponse((response) => new URL(response.url()).pathname === `/api${projectPage}/events`
    && response.request().resourceType() === 'eventsource' && response.ok());
  await page.reload();
  await events;
  await expect(page.getByRole('heading', { name: renamed.zh })).toBeVisible();
  const saved = await page.request.get(groupsPath, { headers });
  expect(saved.ok(), await saved.text()).toBeTruthy();
  expect((await saved.json() as FeatureGroupsListResponse).groups).toContainEqual(expect.objectContaining({ id: group.id, name: renamed }));

  const changed = { ...renamed, zh: '模型服务上线' };
  const otherClient = await page.request.patch(groupPath, { headers, data: { name: changed } });
  expect(otherClient.ok(), await otherClient.text()).toBeTruthy();
  await expect(page.getByRole('heading', { name: changed.zh })).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath('workbench-feature-groups-1440x900.png'),
    animations: 'disabled',
    style: 'nextjs-portal { visibility: hidden; }',
  });
}

test('reads a saved PRD and prototype, saves workbench changes, and manages a share link', async ({ page }, testInfo) => {
  await preferChinese(page);
  test.setTimeout(T.xlong);
  const browserErrors: string[] = [];
  page.on('pageerror', (error) => browserErrors.push(error.message));
  const projectId = randomUUID();
  const projectPath = `/api/projects/${projectId}`;
  const path = `/projects/${projectId}/req/orders`;
  const previewText = '订单查询 · 原型验证';
  const draftText = '支持按订单编号筛选结果。';
  const pinText = '检查订单筛选操作是否清晰。';
  const routinePrompt = '检查订单需求和原型是否一致';
  const screenshot = (name: string) => page.screenshot({
    path: testInfo.outputPath(`workbench-${name}-1440x900.png`),
    animations: 'disabled',
    style: 'nextjs-portal { visibility: hidden; }',
  });

  const project = await page.request.post('/api/projects', {
    data: { id: projectId, name: '订单验证项目', skillId: null, designSystemId: null },
  });
  expect(project.ok(), await project.text()).toBeTruthy();

  const draft = await page.request.post(`${projectPath}/requirements`, {
    data: { id: 'orders', title: '订单查询', content: `# 订单查询\n\n## 验收标准\n${draftText}\n` },
  });
  expect(draft.status(), await draft.text()).toBe(201);

  const file = await page.request.post(`${projectPath}/files`, {
    data: { name: 'index.html', content: `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
      <style>@media (max-width: 500px) { main { padding-top: 160px; } }</style>
      <body><main style="min-height:180vh"><h1 id="order-query">${previewText}</h1><p>输入订单编号查询</p></main></body></html>` },
  });
  expect(file.ok(), await file.text()).toBeTruthy();

  const events = page.waitForResponse((response) => new URL(response.url()).pathname === `${projectPath}/events`
    && response.request().resourceType() === 'eventsource' && response.ok());
  await page.goto(path);
  await events;
  await expect(page.getByText(draftText, { exact: true })).toBeVisible({ timeout: T.long });

  const otherClientText = '结果里显示订单状态。';
  const otherClientDraft = await page.request.put(`${projectPath}/requirements/orders/draft`, {
    data: { content: `# 订单查询\n\n## 验收标准\n${draftText}\n\n## 订单详情\n${otherClientText}\n` },
  });
  expect(otherClientDraft.ok(), await otherClientDraft.text()).toBeTruthy();
  await expect(page.getByText(otherClientText, { exact: true })).toBeVisible({ timeout: T.long });
  await screenshot('requirement');

  await page.goto(`${path}?mode=prototype&screen=index.html&tab=annotations`);
  const preview = page.locator('iframe[title="index.html"]');
  await expect(preview).toHaveAttribute('sandbox', 'allow-scripts', { timeout: T.long });
  const previewHeading = page.frameLocator('iframe[title="index.html"]').getByRole('heading', { name: previewText });
  await expect(previewHeading).toBeVisible({ timeout: T.long });
  const pinPreviewSize = page.getByRole('button', { name: /预览尺寸|Preview size/ });
  await pinPreviewSize.click();
  await page.getByRole('option', { name: /1280 × 800/ }).click();
  await expect.poll(() => previewHeading.evaluate(() => window.innerWidth)).toBe(1280);
  await page.getByRole('button', { name: /放置图钉|Place a pin/ }).click();
  const placePin = page.getByRole('button', { name: /在此处放置图钉|Place the pin here/ });
  await expect(placePin).toBeFocused();
  await expect(pinPreviewSize).toBeDisabled();
  await expect(page.getByRole('button', { name: /重新加载预览|Reload preview/ })).toBeDisabled();
  const targetHeading = await previewHeading.boundingBox();
  if (!targetHeading) throw new Error('The element pin placement area is unavailable');
  await page.mouse.click(targetHeading.x + 20, targetHeading.y + targetHeading.height / 2);
  await page.getByPlaceholder(/输入针对该原型层级的修改批注|Write pin feedback/).fill(pinText);
  await page.getByRole('button', { name: /保存标点|Save Pin/ }).click();
  const marker = page.getByRole('button', { name: /图钉 #1|Pin #1/ });
  const pinThread = page.getByTestId('wb-pin-thread-popover');
  const pinReply = '筛选操作已核对。';
  await expect(marker).toBeVisible();
  const anchoredPins = await page.request.get(`${projectPath}/pins?reqId=orders`);
  expect(anchoredPins.ok(), await anchoredPins.text()).toBeTruthy();
  expect(await anchoredPins.json()).toMatchObject({
    pins: expect.arrayContaining([expect.objectContaining({
      uiState: expect.objectContaining({ anchor: expect.objectContaining({ elementId: 'order-query' }) }),
    })]),
  });
  await pinPreviewSize.click();
  await page.getByRole('option', { name: /390 × 844/ }).click();
  await expect.poll(() => previewHeading.evaluate(() => window.innerWidth)).toBe(390);
  await expect.poll(async () => {
    const [pinBox, headingBox] = await Promise.all([marker.boundingBox(), previewHeading.boundingBox()]);
    if (!pinBox || !headingBox) return false;
    const x = pinBox.x + pinBox.width / 2;
    const y = pinBox.y + pinBox.height / 2;
    return x >= headingBox.x && x <= headingBox.x + headingBox.width
      && y >= headingBox.y && y <= headingBox.y + headingBox.height;
  }).toBe(true);
  await pinPreviewSize.click();
  await page.getByRole('option', { name: /自适应|^Fit$/ }).click();
  await previewHeading.evaluate((heading) => heading.ownerDocument.defaultView?.scrollTo(0, 250));
  await expect(marker).toHaveCount(0);
  await previewHeading.evaluate((heading) => heading.ownerDocument.defaultView?.scrollTo(0, 0));
  await expect(marker).toBeVisible();
  await marker.click();
  await expect(pinThread.getByText(pinText, { exact: true })).toBeVisible();
  await pinThread.getByRole('textbox', { name: '图钉回复' }).fill(pinReply);
  await pinThread.getByRole('button', { name: '发送回复' }).click();
  await expect(pinThread.getByText(pinReply, { exact: true })).toBeVisible();
  await pinThread.getByRole('button', { name: '标记已解决' }).click();
  await expect(pinThread.getByRole('button', { name: '重新打开' })).toBeVisible();

  await page.reload();
  await expect(marker).toBeVisible({ timeout: T.long });
  const previewFrame = page.frameLocator('iframe[title="index.html"]');
  await expect(previewFrame.getByRole('heading', { name: previewText })).toBeVisible({ timeout: T.long });
  await marker.click();
  await expect(pinThread.getByText(pinReply, { exact: true })).toBeVisible();
  await expect(pinThread.getByRole('button', { name: '重新打开' })).toBeVisible();
  await screenshot('prototype-pin-thread');
  await pinThread.getByRole('button', { name: '关闭', exact: true }).click();

  const livePreviewText = '订单原型已更新';
  const updatePreview = await page.request.post(`${projectPath}/files`, {
    data: { name: 'index.html', content: `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><body><main><h1>${previewText}</h1><p>${livePreviewText}</p></main></body></html>` },
  });
  expect(updatePreview.ok(), await updatePreview.text()).toBeTruthy();
  await expect(previewFrame.getByText(livePreviewText, { exact: true })).toBeVisible({ timeout: T.long });
  await screenshot('prototype');

  await page.goto(`/automation?projectId=${projectId}`);
  await page.getByPlaceholder(/检查本项目的需求和原型是否一致|check this project’s requirements and prototypes/).fill(routinePrompt);
  await page.locator('input[type="time"]').fill('09:30');
  const createRoutine = page.getByRole('button', { name: /创建规则|Create Rule/ });
  await expect(createRoutine).toBeEnabled({ timeout: T.long });
  await createRoutine.click();
  await expect(page.getByText(routinePrompt, { exact: true }).first()).toBeVisible({ timeout: T.long });

  const routines = await page.request.get('/api/routines');
  expect(routines.ok(), await routines.text()).toBeTruthy();
  expect(await routines.json()).toMatchObject({
    routines: expect.arrayContaining([expect.objectContaining({
      prompt: routinePrompt,
      target: { mode: 'reuse', projectId },
      enabled: false,
    })]),
  });
  const proposalPath = '/api/automation-proposals';
  async function seedProposal(title: string) {
    const response = await page.request.post(proposalPath, {
      data: {
        title,
        summary: '自动化运行提出的可复用规则。',
        targetKind: 'memory-node',
        action: 'create',
        patch: { format: 'markdown', after: '优先检查缺失的订单编号。' },
      },
    });
    expect(response.ok(), await response.text()).toBe(true);
    return (await response.json() as AutomationEvolutionProposalResponse).proposal;
  }
  const [acceptedProposal, rejectedProposal] = await Promise.all([
    seedProposal('默认检查订单编号'),
    seedProposal('重复的订单检查'),
  ]);
  await page.reload();
  const proposalReview = page.getByRole('region', { name: '我的待评审提案' });
  const acceptedRow = proposalReview.getByRole('listitem').filter({ hasText: acceptedProposal.title });
  await acceptedRow.getByText('查看改动', { exact: true }).click();
  await expect(acceptedRow.getByText('优先检查缺失的订单编号。', { exact: true })).toBeVisible();
  await screenshot('automation');
  await acceptedRow.getByRole('button', { name: '应用', exact: true }).click();
  await expect(acceptedRow).toHaveCount(0);
  await proposalReview.getByRole('listitem').filter({ hasText: rejectedProposal.title })
    .getByRole('button', { name: '拒绝', exact: true }).click();
  await expect(proposalReview.getByText('暂无待评审提案。')).toBeVisible();
  await page.reload();
  await expect(proposalReview.getByText('暂无待评审提案。')).toBeVisible();
  const outcomes = await Promise.all([acceptedProposal, rejectedProposal].map(async ({ id }) => {
    const response = await page.request.get(`${proposalPath}/${id}`);
    expect(response.ok(), await response.text()).toBe(true);
    return (await response.json() as AutomationEvolutionProposalResponse).proposal.status;
  }));
  expect(outcomes).toEqual(['applied', 'rejected']);

  await page.goto(`/memory?projectId=${projectId}`);
  const memoryTitle = '订单搜索参数';
  await page.getByPlaceholder(/记忆标题|Memory title/).fill(memoryTitle);
  await page.getByPlaceholder(/详细约束或领域约定描述|Constraint or domain convention/).fill('订单编号采用完整匹配。');
  const saveMemory = page.getByRole('button', { name: /写入记忆库|Save Memory/ });
  await expect(saveMemory).toBeEnabled({ timeout: T.long });
  await saveMemory.click();
  await expect(page.getByText(memoryTitle, { exact: true })).toBeVisible({ timeout: T.long });
  await page.reload();
  await expect(page.getByText(memoryTitle, { exact: true })).toBeVisible({ timeout: T.long });

  const memoryScope = page.getByRole('group', { name: '记忆范围' });
  await memoryScope.getByRole('button', { name: '账户记忆', exact: true }).click();
  await expect(page.getByText(acceptedProposal.title, { exact: true })).toBeVisible({ timeout: T.long });
  await expect(page.getByText(rejectedProposal.title, { exact: true })).toHaveCount(0);
  await expect(page.getByText(memoryTitle, { exact: true })).toHaveCount(0);
  await screenshot('account-memory');
  await memoryScope.getByRole('button', { name: '项目记忆', exact: true }).click();
  await expect(page.getByText(memoryTitle, { exact: true })).toBeVisible();

  await page.goto(path);
  const openShare = page.getByRole('button', { name: /^(分享链接|Share)$/u });
  await openShare.click();
  const createShare = page.getByRole('button', { name: /创建链接|Create link/ });
  await expect(createShare).toBeDisabled();
  await page.getByRole('button', { name: '分享的原型页面' }).click();
  await page.getByRole('option', { name: 'index.html', exact: true }).click();
  await expect(createShare).toBeEnabled({ timeout: T.long });
  await createShare.click();
  const shareInput = page.getByRole('textbox', { name: /分享链接地址|Share URL/ });
  await expect(shareInput).toHaveValue(/\/share\/[A-Za-z0-9_-]{8,128}$/u, { timeout: T.long });
  const shareUrl = await shareInput.inputValue();
  await page.goto(shareUrl);
  await expect(page.getByText(draftText, { exact: true })).toBeVisible({ timeout: T.long });
  await expect(page.frameLocator('iframe[title="分享的原型"]').getByRole('heading', { name: previewText })).toBeVisible({ timeout: T.long });
  await screenshot('share');

  await page.goto(path);
  await openShare.click();
  await expect(shareInput).toHaveValue(shareUrl, { timeout: T.long });
  await page.getByRole('button', { name: /撤销链接|Revoke link/ }).click();
  await page.getByRole('button', { name: /确认撤销|Confirm revoke/ }).click();
  await expect(shareInput).toHaveCount(0);
  await page.goto(shareUrl);
  await expect(page.getByText(/链接已失效或已撤销|This link has expired or was revoked/)).toBeVisible({ timeout: T.long });

  const publicShare = await page.request.post(`${projectPath}/share-links`, {
    data: { reqId: 'orders', screenId: 'index.html', access: 'public', ttlHours: 24 },
  });
  expect(publicShare.status(), await publicShare.text()).toBe(201);
  const { shareLink } = await publicShare.json() as ShareLinkResponse;
  const publicPage = await page.goto(`/share/${shareLink.token}`);
  expect(publicPage?.status()).toBe(200);
  await expect(page.getByRole('heading', { name: '订单验证项目' })).toBeVisible({ timeout: T.long });
  await expect(page.getByRole('region', { name: '需求文档' }).getByRole('heading', { name: '订单查询' })).toBeVisible();
  await expect(page.locator('iframe[title="分享的原型"]')).toHaveAttribute('sandbox', 'allow-scripts');
  await expect(page.frameLocator('iframe[title="分享的原型"]').getByRole('heading', { name: previewText })).toBeVisible({ timeout: T.long });
  await expect(page.getByText(draftText, { exact: true })).toHaveCount(0);

  const conversationResponse = await page.request.post(`${projectPath}/conversations`, {
    data: { title: '原型验证' },
  });
  expect(conversationResponse.ok(), await conversationResponse.text()).toBeTruthy();
  const { conversation } = await conversationResponse.json() as ConversationResponse;
  await page.goto(`/projects/${projectId}/conversations/${conversation.id}/files/index.html`);
  const legacyPreview = activeArtifactPreviewFrame(page).getByRole('heading', { name: previewText });
  await expect(legacyPreview).toBeVisible({ timeout: T.long });
  await page.reload();
  await expect(legacyPreview).toBeVisible({ timeout: T.long });
  await screenshot('prototype-deep-link');

  await page.goto('/settings?section=design-system');
  await expect(page.getByRole('link', { name: /管理与导入|Manage and import/ }))
    .toHaveAttribute('href', '/design-systems?legacy=1', { timeout: T.long });

  await page.route('**/api/user/feishu', (route) => route.fulfill({
    json: {
      configured: true, methods: ['qr'], method: 'qr_app', linked: true, status: 'linked', tenantBrand: 'feishu',
      name: '工作台验收账号',
      userAuth: { status: 'authorized', scopes: ['docx:document:readonly'], missingScopes: [] },
    },
  }));
  await page.goto(`/settings?section=feishu&projectId=${projectId}`);
  await expect(page.getByRole('button', { name: '授权飞书任务读写' })).toBeVisible({ timeout: T.long });
  await expect(page.getByRole('button', { name: '授权飞书群聊读取' })).toBeVisible();
  await screenshot('feishu-permissions');
  expect(browserErrors).toEqual([]);
});

test('shows current Feishu changes and only the affected prototype from the daemon', async ({ page }, testInfo) => {
  await preferChinese(page);
  test.setTimeout(T.xlong);
  const projectId = randomUUID();
  const projectPath = `/api/projects/${projectId}`;
  const requirementPath = `${projectPath}/requirements/orders`;
  const docPath = `${requirementPath}/feishu/doc`;
  const impactPath = `${requirementPath}/feishu/refs/drift`;
  const project = await page.request.post('/api/projects', {
    data: { id: projectId, name: '订单评审项目', skillId: null, designSystemId: null },
  });
  expect(project.ok(), await project.text()).toBeTruthy();
  const draft = await page.request.post(`${projectPath}/requirements`, {
    data: { id: 'orders', title: '订单查询', content: '# 订单查询\n\n## 验收标准\n支持订单编号。\n' },
  });
  expect(draft.status(), await draft.text()).toBe(201);
  const status = await page.request.get(requirementPath);
  expect(status.ok(), await status.text()).toBeTruthy();
  const { contentSha256 } = await status.json() as RequirementsStatusResponse;
  const confirmed = await page.request.post(`${requirementPath}/confirm`, {
    data: { mode: 'direct', expectedContentSha256: contentSha256 },
  });
  expect(confirmed.ok(), await confirmed.text()).toBeTruthy();

  const binding = {
    spaceId: 'fixture-space', nodeToken: 'wiki-orders', docToken: 'doc-orders',
    title: '订单查询', url: 'https://example.com/wiki/orders', versions: [],
  };
  for (const [name, blockId] of [['order-search.html', 'block-search'], ['order-summary.html', 'block-summary']] as const) {
    const file = await page.request.post(`${projectPath}/files`, {
      data: {
        name,
        content: '<!doctype html><html lang="zh-CN"><title>订单原型</title><p>订单原型</p></html>',
        artifactManifest: {
          kind: 'html',
          renderer: 'html',
          exports: ['html'],
          metadata: { feishuRefs: { orders: { docToken: binding.docToken, blockIds: [blockId] } } },
        },
      },
    });
    expect(file.ok(), await file.text()).toBeTruthy();
  }

  const aligned = await page.request.post(`${requirementPath}/pages/align`, {
    data: { file: 'order-search.html' },
  });
  expect(aligned.ok(), await aligned.text()).toBeTruthy();
  const prototypePath = `/projects/${projectId}?view=prototype`;
  await page.goto(`${prototypePath}&screen=order-search.html`);
  const dependencies = page.getByRole('navigation', { name: '关联需求' });
  const inventory = page.getByRole('navigation', { name: '原型页面目录' });
  const dependency = dependencies.getByRole('link', { name: '订单查询 v1' });
  await expect(dependency).toBeVisible({ timeout: T.long });
  await inventory.getByRole('button', { name: 'order-summary.html', exact: true }).click();
  await expect(dependencies).toHaveCount(0);
  await inventory.getByRole('button', { name: 'order-search.html', exact: true }).click();
  const linkedDocument = `/projects/${projectId}/req/orders?mode=document&version=1&screen=order-search.html&tab=ai`;
  await expect(dependency).toHaveAttribute('href', linkedDocument);
  await dependency.click();
  await expect(page).toHaveURL(new URL(linkedDocument, page.url()).href);
  await expect(page.getByText('支持订单编号。', { exact: true })).toBeVisible({ timeout: T.long });
  await page.goBack();
  await expect(dependency).toBeVisible({ timeout: T.long });

  const retired = await page.request.post(`${projectPath}/files`, {
    data: {
      name: 'retired-preview.html',
      content: '<!doctype html><meta charset="utf-8"><p>订单旧原型</p>',
      artifactManifest: {
        kind: 'html', renderer: 'html', exports: ['html'],
        metadata: {
          designedFrom: mergePageDesignedFrom(undefined, [pageDesignedFromRecord({
            reqId: 'orders', docVersion: 9, content: '# 已撤回的订单草案', at: '2026-01-01T00:00:00Z',
          })]),
        },
      },
    },
  });
  expect(retired.ok(), await retired.text()).toBeTruthy();
  await page.goto(`${prototypePath}&screen=retired-preview.html`);
  await expect(dependencies.getByRole('link', { name: /v9 不可用/ })).toHaveAttribute('href',
    `/projects/${projectId}/req/orders?mode=document&version=1&screen=retired-preview.html&tab=ai`);
  // Keep the synthetic retired dependency out of the Feishu impact check below.
  const removed = await page.request.delete(`${projectPath}/files/retired-preview.html`);
  expect(removed.ok(), await removed.text()).toBeTruthy();

  // The local browser runner has no Feishu credentials. Keep the prototype impact request on the daemon.
  await page.route(`**${requirementPath}`, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), feishu: binding } });
  });
  let commentsAvailable = false;
  let autoRefreshComments = true;
  let commentReads = 0;
  let providerComments: FeishuDocComment[] = [];
  const commentsPath = projectRequirementFeishuCommentsPath(projectId, 'orders');
  await page.route((url) => url.pathname === commentsPath, async (route) => {
    commentReads += 1;
    if (!commentsAvailable) {
      await route.fulfill({ status: 503, json: { error: { code: 'FEISHU_UNAVAILABLE' } } });
      return;
    }
    await route.fulfill({ json: {
      reqId: 'orders', docToken: binding.docToken, solved: 'all', items: providerComments,
      ...(autoRefreshComments ? { autoRefresh: true } : {}),
    } });
  });
  let documentState: 'baseline-missing' | 'changed' | 'unavailable' = 'baseline-missing';
  await page.route(`**${docPath}`, async (route) => {
    if (documentState === 'unavailable') {
      await route.fulfill({ status: 503, json: { error: { code: 'FEISHU_UNAVAILABLE' } } });
      return;
    }
    const changed = documentState === 'changed';
    const response: FeishuRequirementDocResponse = {
      feishu: binding,
      doc: { ...binding, hasChild: true, revision: 8 },
      revision: 8,
      markdown: '## 查询规则\n支持批量订单查询。',
      contentSha256: 'fixture',
      sections: [],
      statusBlockId: null,
      blockCount: 2,
      drift: {
        checked: changed,
        drifted: changed,
        confirmedVersion: 1,
        changedSections: changed ? [{ key: 'block-search', heading: '查询规则', change: 'changed' }] : [],
      },
      snapshotDrift: changed ? { version: 1, checked: true, missing: true, drifted: true, changedSections: [] } : null,
    };
    await route.fulfill({ json: response });
  });

  await page.clock.install();
  await page.goto(`/projects/${projectId}/req/orders?mode=review`);
  const panel = page.getByRole('region', { name: '飞书文档变更' });
  await expect(panel.getByText('当前确认版本没有可比对的飞书基线。')).toBeVisible({ timeout: T.long });
  await expect(page.getByText('暂时无法读取飞书评论。')).toBeVisible();
  await expect(page.getByText('全部已解决', { exact: true })).toHaveCount(0);
  await expect(page.getByText('飞书评论核验尚未完成，当前有 0 个未解决画布图钉。')).toBeVisible();
  commentsAvailable = true;
  await page.getByRole('button', { name: '重新读取飞书评论' }).click();
  await expect(page.getByText('全部已解决', { exact: true })).toBeVisible();
  const refresh = panel.getByRole('button', { name: '重新核验飞书' });
  documentState = 'changed';
  const [impact] = await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname === impactPath && response.request().method() === 'POST'),
    refresh.click(),
  ]);
  expect(impact.ok(), await impact.text()).toBeTruthy();
  expect(impact.request().postDataJSON()).toEqual({ changedSectionIds: ['block-search'] });
  expect(await impact.json() as FeishuRequirementDriftResponse).toMatchObject({
    affectedPages: ['order-search.html'],
    unaffectedPages: ['order-summary.html'],
  });
  await expect(panel.getByText('查询规则', { exact: true })).toBeVisible();
  await expect(panel.getByText('order-search.html', { exact: true })).toBeVisible();
  await expect(panel.getByText('order-summary.html', { exact: true })).toHaveCount(0);
  await expect(panel.getByText('v1 的飞书锁定副本已丢失。')).toBeVisible();

  providerComments = [{
    commentId: 'comment-from-feishu', solved: false, quote: '批量查询', createdAt: '2026-11-22T08:10:00Z',
    replies: [{ replyId: 'comment-body', userId: 'fixture-reviewer', text: '@评审 请确认批量查询的上限。', createdAt: '2026-11-22T08:10:00Z' }],
  }];
  const pollResponse = page.waitForResponse((response) => new URL(response.url()).pathname === commentsPath && response.ok());
  await page.clock.fastForward(31_000);
  await pollResponse;
  await expect(page.getByText('飞书文档有新的评论或回复', { exact: true })).toBeVisible();
  await expect(page.getByText('1 条未解决（非阻塞）', { exact: true })).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath('workbench-feishu-review-1440x900.png'),
    animations: 'disabled',
    style: 'nextjs-portal { visibility: hidden; }',
  });

  autoRefreshComments = false;
  providerComments = providerComments.map((comment) => ({ ...comment, solved: true }));
  const lastPoll = page.waitForResponse((response) => new URL(response.url()).pathname === commentsPath && response.ok());
  await page.clock.fastForward(31_000);
  await lastPoll;
  await expect(page.getByText('全部已解决', { exact: true })).toBeVisible();
  const readsWhenDisabled = commentReads;
  await page.clock.fastForward(31_000);
  expect(commentReads).toBe(readsWhenDisabled);

  documentState = 'unavailable';
  await refresh.click();
  await expect(panel.getByText('暂时无法读取飞书文档。')).toBeVisible();
  await expect(panel.getByText('order-search.html', { exact: true })).toHaveCount(0);
});

test('selects a nested Feishu directory and keeps the saved project target', async ({ page }, testInfo) => {
  await preferChinese(page);
  test.setTimeout(T.xlong);
  const projectId = randomUUID();
  const targetPath = projectFeishuTargetPath(projectId);
  const spaceId = 'space_product';
  const rootToken = 'node_product_root';
  const childToken = 'node_order_intake';
  const project = await page.request.post('/api/projects', {
    data: { id: projectId, name: '订单目录验证', skillId: null, designSystemId: null },
  });
  expect(project.ok(), await project.text()).toBeTruthy();
  await page.route((url) => url.pathname === USER_FEISHU_SPACES_PATH, async (route) => {
    const nextPage = new URL(route.request().url()).searchParams.has('pageToken');
    await route.fulfill({ json: nextPage
      ? { items: [{ spaceId, name: '订单知识库', description: '' }], pageToken: null }
      : { items: [{ spaceId: 'my_library', name: '个人文档库', description: '' }], pageToken: 'page_product' },
    });
  });
  await page.route((url) => url.pathname === userFeishuSpaceNodesPath(spaceId), async (route) => {
    const parentNodeToken = new URL(route.request().url()).searchParams.get('parentNodeToken');
    const child = parentNodeToken === rootToken;
    await route.fulfill({ json: {
      spaceId, parentNodeToken, pageToken: null,
      items: [{
        spaceId, parentNodeToken, objType: 'docx', objToken: 'fixture_doc',
        nodeToken: child ? childToken : rootToken,
        title: child ? '订单需求' : '产品项目', hasChild: !child,
      }],
    } });
  });
  let savedTarget: FeishuProjectTargetResponse['target'] = null;
  let permitWrite = false;
  await page.route((url) => url.pathname === targetPath, async (route) => {
    if (route.request().method() === 'PUT') {
      if (!permitWrite) {
        await route.fulfill({ status: 403, json: { error: { message: '此目录不在允许写入的范围内。' } } });
        return;
      }
      const selected = route.request().postDataJSON() as FeishuProjectTargetRequest;
      savedTarget = { ...selected, setAt: '2026-12-04T00:00:00Z' };
    }
    await route.fulfill({ json: { projectKey: projectId, target: savedTarget } });
  });

  await page.goto(`/projects/${projectId}`);
  await page.getByRole('button', { name: '修改写入目录' }).click();
  const editor = page.getByRole('region', { name: '飞书项目目录' });
  await editor.getByRole('button', { name: '加载更多' }).click();
  await editor.getByRole('button', { name: '选择飞书知识空间' }).click();
  await expect(editor.getByRole('option', { name: '个人文档库' })).toHaveCount(0);
  await editor.getByRole('option', { name: '订单知识库' }).click();
  const folder = editor.getByRole('button', { name: '选择飞书目录' });
  await folder.click();
  await editor.getByRole('option', { name: '产品项目' }).click();
  await editor.getByRole('button', { name: '查看下一级目录' }).click();
  await folder.click();
  await editor.getByRole('option', { name: '订单需求' }).click();
  await page.screenshot({
    path: testInfo.outputPath('workbench-feishu-folder-1440x900.png'),
    animations: 'disabled', style: 'nextjs-portal { visibility: hidden; }',
  });
  await editor.getByRole('button', { name: '保存飞书目录' }).click();
  await expect(editor.getByRole('alert')).toHaveText('此目录不在允许写入的范围内。');
  await expect(page.getByText('尚未配置默认写入目录')).toBeVisible();
  permitWrite = true;
  await editor.getByRole('button', { name: '保存飞书目录' }).click();
  await expect(page.getByText('订单知识库 · 产品项目 / 订单需求')).toBeVisible();
  expect(savedTarget).toMatchObject({ spaceId, parentNodeToken: childToken });
  await page.reload();
  await expect(page.getByText(`${spaceId} · ${childToken}`)).toBeVisible({ timeout: T.long });
});

test('saves Intake drafts, retries a Feishu write, and sends a design run for confirmed placement', async ({ page }, testInfo) => {
  await preferChinese(page);
  test.setTimeout(T.xlong);
  const projectId = randomUUID();
  const projectPath = `/api/projects/${projectId}`;
  const intakePath = `/projects/${projectId}/new`;
  const target = { spaceId: 'space_product', parentNodeToken: 'node_orders', setAt: '2026-12-04T00:00:00Z' };
  const project = await page.request.post('/api/projects', {
    data: { id: projectId, name: '需求收录验证', skillId: null, designSystemId: null },
  });
  expect(project.ok(), await project.text()).toBeTruthy();

  let canWrite = false;
  let agentAvailable = false;
  await page.route((url) => url.pathname === USER_FEISHU_PATH, (route) => route.fulfill({
    json: {
      configured: true, methods: ['qr'], method: 'qr_app', linked: true, status: 'linked', tenantBrand: 'feishu',
      name: '工作台验收账号', userAuth: { status: canWrite ? 'authorized' : 'needs_auth', scopes: [], missingScopes: [] },
    },
  }));
  await page.route((url) => url.pathname === '/api/agents', (route) => route.fulfill({
    json: { agents: agentAvailable ? [{ id: 'codex', name: 'Codex', bin: 'codex', available: true, authStatus: 'ok' }] : [] },
  }));
  await page.route((url) => url.pathname === projectFeishuTargetPath(projectId), (route) => route.fulfill({
    json: { projectKey: projectId, target },
  }));

  const writes: string[] = [];
  await page.route((url) => url.pathname.startsWith(`${projectPath}/requirements/`)
    && url.pathname.endsWith('/feishu/write'), async (route) => {
    const requirementPath = new URL(route.request().url()).pathname.slice(0, -'/feishu/write'.length);
    writes.push(requirementPath);
    expect(route.request().postDataJSON()).toEqual({ fromDraft: true });
    const status = await page.request.get(requirementPath);
    expect(status.ok(), await status.text()).toBeTruthy();
    const { title, contentSha256 } = await status.json() as RequirementsStatusResponse;
    expect(contentSha256).toMatch(/^[a-f0-9]{64}$/u);
    if (writes.length === 1) {
      await route.fulfill({ status: 503, json: { error: { code: 'FEISHU_UNAVAILABLE', message: '飞书暂不可用' } } });
      return;
    }
    const docToken = `doc-${writes.length}`;
    const url = `https://example.com/wiki/${docToken}`;
    const updated = await page.request.patch(requirementPath, {
      data: { feishuDoc: { token: docToken, url, title, spaceId: target.spaceId } },
    });
    expect(updated.ok(), await updated.text()).toBeTruthy();
    const feishu = { docToken, title, url, nodeToken: docToken, spaceId: target.spaceId, versions: [] };
    await route.fulfill({ json: {
      created: true, feishu, doc: { ...feishu, hasChild: false, revision: 1 }, revision: 1,
      partial: false, sections: [], outcomes: [], conflicts: [], warnings: [], statusBlockId: 'draft-status', contentSha256, error: null,
    } });
  });

  const advanced = page.getByText('高级：飞书目录 / 创建空飞书文档', { exact: true });
  const createEmpty = page.getByRole('button', { name: '创建空飞书文档', exact: true });
  await page.goto(intakePath);
  await advanced.click();
  await expect(page.getByText(target.parentNodeToken, { exact: true })).toBeVisible({ timeout: T.long });
  await expect(createEmpty).toBeDisabled();
  canWrite = true;
  await page.reload();
  await advanced.click();
  await expect(createEmpty).toBeEnabled({ timeout: T.long });
  await page.getByRole('textbox', { name: '空文档标题' }).fill('订单需求空文档');
  await page.screenshot({
    path: testInfo.outputPath('workbench-feishu-intake-1440x900.png'),
    animations: 'disabled', style: 'nextjs-portal { visibility: hidden; }',
  });
  await createEmpty.click();
  await expect(page.getByRole('heading', { name: '订单需求空文档' })).toBeVisible({ timeout: T.long });
  await expect(page.getByText('飞书同步失败：飞书暂不可用', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '同步草稿到飞书' }).click();
  const openFeishu = page.getByRole('link', { name: '在飞书中打开' });
  await expect(openFeishu).toHaveAttribute('href', 'https://example.com/wiki/doc-2', { timeout: T.long });
  expect(writes).toHaveLength(2);
  expect(writes[0]).toBe(writes[1]);
  await page.reload();
  await expect(openFeishu).toHaveAttribute('href', 'https://example.com/wiki/doc-2', { timeout: T.long });

  agentAvailable = true;
  await page.route((url) => url.pathname === '/api/runs', (route) => route.fulfill({
    status: 503, json: { error: { code: 'UNAVAILABLE', message: '测试代理暂不可用' } },
  }));
  const idea = '支持按订单编号查询订单状态';
  await page.goto(`${intakePath}?prompt=${encodeURIComponent(idea)}`);
  const confirm = page.getByRole('button', { name: '确认归位、同步飞书、生成原型', exact: true });
  await expect(confirm).toBeEnabled({ timeout: T.long });
  const [generation] = await Promise.all([
    page.waitForRequest((request) => new URL(request.url()).pathname === '/api/runs' && request.method() === 'POST'),
    confirm.click(),
  ]);
  await expect(page).toHaveURL(/\?mode=prototype/u);
  const generated = generation.postDataJSON();
  const generatedReqId = writes.at(-1)?.split('/').at(-1);
  expect(generated).toMatchObject({ projectId, figPlanner: true, sessionMode: 'chat' });
  expect(generated).not.toHaveProperty('requirementsDoc');
  expect(generated.currentPrompt).toContain('"action":"generate"');
  expect(generated.currentPrompt).not.toContain('data-od-section');
  expect(generated.currentPrompt).toContain(idea);
  expect(writes).toHaveLength(3);
  expect(writes[2]).not.toBe(writes[0]);
  await expect(page.getByText(/AI 代理执行失败/u)).toBeVisible({ timeout: T.long });

  const supplement = '查询超时后允许用户手动重试。';
  await page.goto(`${intakePath}?prompt=${encodeURIComponent(supplement)}`);
  await page.getByRole('button', { name: /归入已有需求/ }).click();
  await page.getByRole('button', { name: '目标已有需求', exact: true }).click();
  await page.getByRole('option', { name: idea, exact: true }).click();
  const draftPath = `${projectPath}/requirements/${generatedReqId}`;
  const [merged] = await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname === `${draftPath}/draft`
      && response.request().method() === 'PUT'),
    confirm.click(),
  ]);
  expect(merged.ok(), await merged.text()).toBeTruthy();
  await expect(page).toHaveURL(/\?mode=prototype/u);
  await expect(page.getByText(/AI 代理执行失败/u)).toBeVisible({ timeout: T.long });
  expect(writes).toHaveLength(4);
  const saved = await page.request.get(draftPath);
  expect(saved.ok(), await saved.text()).toBeTruthy();
  const savedStatus = await saved.json() as RequirementsStatusResponse;
  expect(savedStatus.draftSections?.map((section) => section.body.zh)).toEqual(expect.arrayContaining([idea, supplement]));
});
