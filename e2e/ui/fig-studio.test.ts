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
  await click('设计');
  await page.locator('.fs-frame [data-layer$="/next"]').click();
  await page.getByLabel('文本', { exact: true }).fill('添加订单');
  await click('撤销');
  await click('重做');
  await click('保存');
  await expect(page.locator('header small').first()).toHaveText('v2');
  await click('交付');
  await expect(page.locator('pre')).toContainText('dao-button');
  await expect(page.locator('pre')).toContainText('添加订单');
  const reviewer = await page.context().newPage();
  await reviewer.goto(path + '&figReview=2');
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
