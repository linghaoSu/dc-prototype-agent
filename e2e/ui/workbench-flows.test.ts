import { randomUUID } from 'node:crypto';
import { expect, test } from '@/playwright/suite';
import { T } from '@/timeouts';

test.use({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', colorScheme: 'light' });

test('reads a saved PRD and prototype, persists a pin, and schedules a disabled automation', async ({ page }, testInfo) => {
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
  await screenshot('automation');
});
