import { randomUUID } from 'node:crypto';
import type { AutomationEvolutionProposalResponse, ShareLinkResponse } from '@open-design/contracts';
import { expect, test } from '@/playwright/suite';
import { T } from '@/timeouts';

test.use({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', colorScheme: 'light' });

test('reads a saved PRD and prototype, saves workbench changes, and manages a share link', async ({ page }, testInfo) => {
  test.setTimeout(T.xlong);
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
    data: { name: 'index.html', content: `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><body><main><h1>${previewText}</h1><p>输入订单编号查询</p></main></body></html>` },
  });
  expect(file.ok(), await file.text()).toBeTruthy();

  await page.goto(path);
  await expect(page.getByText(draftText, { exact: true })).toBeVisible({ timeout: T.long });
  await screenshot('requirement');

  await page.goto(`${path}?mode=prototype&screen=index.html&tab=annotations`);
  const preview = page.locator('iframe[title="index.html"]');
  await expect(preview).toHaveAttribute('sandbox', 'allow-scripts', { timeout: T.long });
  await expect(page.frameLocator('iframe[title="index.html"]').getByRole('heading', { name: previewText })).toBeVisible({ timeout: T.long });
  await page.getByRole('button', { name: /放置图钉|Place a pin/ }).click();
  await page.getByRole('button', { name: /在此处放置图钉|Place the pin here/ }).click();
  await page.getByPlaceholder(/输入针对该原型层级的修改批注|Write pin feedback/).fill(pinText);
  await page.getByRole('button', { name: /保存标点|Save Pin/ }).click();
  const marker = page.getByRole('button', { name: /图钉 #1|Pin #1/ });
  await expect(marker).toBeVisible();
  await page.reload();
  await expect(marker).toBeVisible({ timeout: T.long });
  await expect(page.frameLocator('iframe[title="index.html"]').getByRole('heading', { name: previewText })).toBeVisible({ timeout: T.long });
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

  await page.goto(path);
  const openShare = page.getByRole('button', { name: /^(分享链接|Share)$/u });
  await openShare.click();
  const createShare = page.getByRole('button', { name: /创建链接|Create link/ });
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

  await page.goto('/settings?section=design-system');
  await expect(page.getByRole('link', { name: /管理与导入|Manage and import/ }))
    .toHaveAttribute('href', '/design-systems?legacy=1', { timeout: T.long });
});
