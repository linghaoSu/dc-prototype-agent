import type { FigResponse, FigSampleReport } from '@open-design/contracts';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test, expect } from '@/playwright/suite';
import { board, button, figProject, hasSketch } from '@/playwright/fig-project';
import { T } from '@/timeouts';

test.describe('New project from a structured requirement', () => {
  test.skip(!hasSketch, 'Original Sketch assets are required to verify placements');
  test.use({ viewport: { width: 1480, height: 1040 }, actionTimeout: T.long, serviceWorkers: 'block' });

  test('[P0] reviews the documented brief without writing, then plays the selected FIG instances', async ({
    page,
  }) => {
    test.setTimeout(T.xlong * 4);
    const doc = await readFile(new URL('../../docs/fig-first-prototype.zh-CN.md', import.meta.url), 'utf8');
    const content = /```markdown\r?\n([\s\S]+?)```/.exec(doc)?.[1];
    expect(content).toBeTruthy();
    const project = await figProject(page, []);
    const key = 'loan-records';
    const endpoint = project.endpoint(key);
    const req = await page.request.post('/api/projects/' + project.id + '/requirements', {
      data: { id: key, title: '资料借阅', content },
    });
    expect(req.ok(), await req.text()).toBeTruthy();
    await page.goto(project.path(key));
    const preview = page.waitForResponse((r) => r.url().endsWith(endpoint + '/samples?source=draft'));
    await button(page, '核对草稿样板').click();
    const report = (await (await preview).json()) as FigSampleReport;
    expect(report.digest).toBe(createHash('sha256').update(content!).digest('hex'));
    expect(report.pages).toHaveLength(5);
    for (const plan of report.pages) {
      expect(plan.blockers).toEqual([]);
      expect(plan.selections.length).toBeGreaterThan(0);
    }
    const dialog = page.getByRole('dialog', { name: '按结构匹配样板' });
    await expect(dialog.getByText('需要的结构')).toBeVisible();
    await button(dialog, '新建借阅单').click();
    await button(dialog, '关闭').click();
    expect((await (await page.request.get(endpoint)).json()).document).toBeFalsy();

    const pending = page.waitForResponse(
      (r) => r.url().endsWith(endpoint) && r.request().method() === 'POST',
      {
        timeout: T.xlong * 2,
      },
    );
    await button(page, '从需求草稿生成 FIG').click();
    const response = await pending;
    expect(response.status()).toBe(200);
    const { document: fig } = (await response.json()) as FigResponse;
    expect(fig?.revision).toBe(1);
    expect([...fig!.screens, ...(fig!.states ?? [])].map((s) => s.scene?.composition)).toEqual(report.pages);
    const table = fig!.screens[0]!.elements.find((e) => e.id === 'list/table');
    const fields = table?.nativePreview?.fields;
    expect(fields?.find((f) => f.name === '状态' && f.kind === 'select')?.width).toBe(160);
    // Five full-width glyphs plus the original 16 px inset on each side.
    expect(fields?.find((f) => f.name === '新建借阅单')?.width).toBe(97);
    await board(page, 'list');
    const frame = page.locator('.fs-frame');
    const search = frame.getByRole('searchbox');
    await search.fill('B01');
    await frame.getByLabel('状态', { exact: true }).last().click();
    await page.getByRole('option', { name: '已归还', exact: true }).click();
    await expect(frame.getByRole('status', { name: '暂无数据' })).toBeVisible();
    await button(frame, '刷新').click();
    await button(frame, '新建借阅单').click();
    await board(page, 'create');
    await button(frame, '提交').click();
    await expect(page.getByRole('contentinfo')).toContainText('请填写编号');
    await frame.getByLabel('编号', { exact: true }).last().fill('B03');
    await frame.getByLabel('资料', { exact: true }).last().click();
    await page.getByRole('option', { name: '图集', exact: true }).click();
    await button(frame, '提交').click();
    await button(frame, 'B03').click();
    await board(page, 'detail');
    await expect(page.locator('[data-layer="detail/summary"]')).toContainText('图集');
    const confirm = page.getByRole('dialog', { name: '归还' });
    await button(frame, '归还').click();
    await button(confirm, '取消').click();
    await button(frame, '归还').click();
    await button(confirm, '确定').click();
    await expect(button(frame, '归还')).toBeDisabled();
    await button(frame, '返回').click();
    await expect(page.locator('[data-layer="list/table/cell-0-3"]').first()).toHaveAttribute(
      'aria-label',
      /已归还$/,
    );
    await page.reload();
    await board(page, 'list');
    await expect(button(frame, 'B03')).toHaveCount(0);
    expect((await (await page.request.get(endpoint)).json()).document.revision).toBe(1);
  });
});
