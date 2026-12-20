import { randomUUID } from 'node:crypto';
import { test, expect } from '@/playwright/suite';
import { T } from '@/timeouts';

test('generates, plays, edits and annotates one revision and hands off its component', async ({ page }) => {
  test.setTimeout(T.xlong * 3);
  const id = randomUUID();
  const api = '/api/projects/' + id;
  const created = await page.request.post('/api/projects', { data: { id, name: 'FIG ' + id, skillId: null } });
  expect(created.ok(), await created.text()).toBeTruthy();
  const req = await page.request.post(api + '/requirements', {
    data: { id: 'orders', title: '订单', content: '# 订单\n## 订单列表\n## 新建订单\n' },
  });
  expect(req.ok(), await req.text()).toBeTruthy();
  const path = '/projects/' + id + '?figProject=' + id + '&figRequirement=orders';
  await page.goto(path);
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click({ timeout: T.long });
  await click('从需求草稿生成 FIG');
  await page.locator('.fs-frame button').last().click();
  await page.locator('.fs-frame button').first().click();
  await expect(page.getByText('请填写所有输入项', { exact: false })).toBeVisible();
  await page.locator('.fs-frame input').first().fill('order');
  await page.locator('.fs-frame input').last().fill('Item');
  await page.locator('.fs-frame button').first().click();
  const url = api + '/requirements/orders/fig';
  const next = page.locator('.fs-frame [data-layer$="/next"]');
  const layer = await next.getAttribute('data-layer');
  const edit = await page.request.post(url, {
    data: { action: 'edit', expected: 1, changes: [{ id: layer, attributes: { text: '添加订单' } }] },
  });
  expect(edit.ok()).toBeTruthy();
  const { document } = await edit.json();
  await page.reload();
  await click('设计');
  if (process.env.NEXT_PUBLIC_OPENPENCIL_URL) {
    const frame = page.frameLocator('iframe[title="OpenPencil"]');
    const save = page.getByRole('button', { name: '保存并预览' });
    await expect(save).toBeEnabled({ timeout: T.long });
    const rows = frame.locator('[data-test-id="layers-item"]');
    await rows.filter({ hasText: '订单列表' }).first().locator('[aria-expanded="false"]').click();
    await rows.filter({ hasText: '添加订单' }).first().click();
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ControlOrMeta+z');
    await page.keyboard.press('ControlOrMeta+Shift+z');
    await save.click();
    await expect(next).toHaveCSS('left', '863px');
  } else {
    await expect(page.getByRole('alert')).toContainText('未配置自托管 OpenPencil');
    await click('返回预览');
    const native = await page.request.post(url, {
      data: { action: 'native', expected: 2, fileBase64: document.fileBase64 },
    });
    expect(native.ok()).toBeTruthy();
    await page.reload();
  }
  await expect(page.locator('header small').first()).toHaveText('v3');
  await click('交付');
  await next.click();
  await expect(page.locator('pre')).toContainText('dao-button');
  await expect(page.locator('pre')).toContainText('添加订单');
  const reviewer = await page.context().newPage();
  await reviewer.goto(path + '&figReview=3');
  await reviewer.getByRole('button', { name: '评论' }).click();
  await expect(reviewer.getByRole('button', { name: '设计' })).toHaveCount(0);
  await reviewer.locator('[data-layer$="/next"]').click();
  await reviewer.getByPlaceholder('添加评论').fill('核对用词');
  await reviewer.getByRole('button', { name: '发送评论' }).click();
  await expect(reviewer.getByText('核对用词')).toBeVisible();
  await click('预览');
  await click('评论');
  await expect(page.getByText('核对用词')).toBeVisible();
  await click('解决');
  await expect(page.getByText('重新打开')).toBeVisible();
  await reviewer.close();
});

test('design mode uses the rendered page from Compare and returns to its live controls', async ({ page }) => {
  test.setTimeout(T.xlong * 2);
  const id = randomUUID();
  const api = '/api/projects/' + id;
  const project = await page.request.post('/api/projects', { data: { id, name: 'Page design', skillId: null } });
  expect(project.ok()).toBeTruthy();
  const req = await page.request.post(api + '/requirements', {
    data: { id: 'orders', title: 'Orders', content: '# Orders\n## New order' },
  });
  expect(req.ok()).toBeTruthy();
  const html = await page.request.post(api + '/files', {
    data: {
      name: 'queue.html',
      content: `<!doctype html><html><body>
    <button id="task" data-od-component="core/button" class="btn btn--primary">Open task</button><main></main><script>
    document.querySelector('main').textContent='Task 17';
    document.querySelector('button').onclick=()=>document.querySelector('main').textContent='Details';
    </script></body></html>`,
    },
  });
  expect(html.ok()).toBeTruthy();
  await page.goto('/projects/' + id + '/req/orders?mode=compare&screen=queue.html');
  const preview = page.frameLocator('iframe[title="queue.html"]');
  await expect(preview.getByText('Task 17')).toBeVisible({ timeout: T.long });
  const design = page.getByRole('button', { name: /设计模式|Design mode/ });
  if (process.env.NEXT_PUBLIC_OPENPENCIL_URL) {
    const capture = page.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().endsWith('/fig?screen=queue.html'),
    );
    await design.click();
    const { document } = await (await capture).json();
    expect(document.screens[0].id).toBe('queue.html');
    expect(document.screens[0].elements).toContainEqual(expect.objectContaining({ text: 'Task 17' }));
    const save = page.getByRole('button', { name: '保存并预览' });
    await expect(save).toBeEnabled({ timeout: T.long });
    await save.click();
    await expect(save).toHaveCount(0, { timeout: T.long });
    await page.getByRole('button', { name: /组件属性|Component props/ }).click();
    const panel = page.getByRole('dialog');
    await expect(panel).toContainText('dao-button');
    await expect(panel).toContainText('primary');
    await expect(panel).toContainText('Open task');
    await panel.getByRole('button', { name: /关闭|Close/ }).click();
  } else {
    await design.click();
    await expect(page.getByRole('alert')).toContainText('未配置自托管 OpenPencil');
    await page.getByRole('button', { name: '返回预览' }).click();
  }
  await preview.getByText('Open task').click();
  await expect(preview.getByText('Details')).toBeVisible();
});
