import type { FigLibraryIndex, FigLibraryReview } from '@open-design/contracts';
import { test, expect } from '@/playwright/suite';
import { button, figProject, hasSketch } from '@/playwright/fig-project';
import { T } from '@/timeouts';

test('opens a shared Sketch master from a FIG project and reviews a native style change without publishing', async ({
  page,
}) => {
  test.skip(
    !hasSketch || !process.env.OD_OPENPENCIL_URL,
    'Requires the configured private library, Sketch file and native editor',
  );
  test.setTimeout(T.xlong * 6);
  await page.setViewportSize({ width: 1500, height: 930 });
  const project = await figProject(page, ['tests']);
  await project.generate('tests');
  await page.goto(project.path('tests'));
  const menu = page.locator('.fig-studio summary').filter({ hasText: '文件' }).first();
  await menu.click({ timeout: T.xlong });
  const response = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/fig-library');
  await button(page, 'DCE6 共享组件库').click();
  const index = (await (await response).json()) as FigLibraryIndex;
  const header = index.masters.find(
    (m) => m.component === 'dao-table' && m.name.includes('01_header @1_text'),
  );
  expect(header?.owners.length).toBeGreaterThan(0);
  const dialog = page.getByRole('dialog', { name: 'DCE6 共享组件库' });
  await dialog.getByRole('searchbox').fill(header!.id);
  await dialog.locator('.fl-items button').first().click();
  await expect(dialog.locator('.fl-inspector')).toContainText(header!.sourceId!);
  await button(dialog, '编辑母版').click();
  const editor = dialog.frameLocator('iframe[title*="共享母版"]');
  const canvas = editor.locator('canvas.touch-none').first();
  await expect(button(dialog, '预览样式变更')).toBeEnabled({ timeout: T.xlong });
  // Read only the focused master and canvas transform from the real editor.
  type View = {
    openPencil: {
      getStore: () => { state: { selectedIds: Set<string>; panX: number; panY: number; zoom: number } };
    };
  };
  await expect
    .poll(
      () => canvas.evaluate(() => [...(window as unknown as View).openPencil.getStore().state.selectedIds]),
      { timeout: T.long },
    )
    .toEqual([header!.id]);
  const position = await canvas.evaluate(() => {
    const { panX, panY, zoom } = (window as unknown as View).openPencil.getStore().state;
    return { x: panX + 20 * zoom, y: panY + 15 * zoom };
  });
  await canvas.dblclick({ position, delay: 64 });
  await editor.getByText('Bold', { exact: true }).first().click();
  await editor.getByText('SemiBold', { exact: true }).last().click();
  const reviewed = page.waitForResponse((r) => r.url().endsWith('/api/fig-library/preview'), {
    timeout: T.xlong,
  });
  await button(dialog, '预览样式变更').click();
  const result = await reviewed;
  expect(result.status()).toBe(200);
  const data = (await result.json()) as FigLibraryReview;
  expect(data.affected.length).toBeGreaterThan(1);
  expect(
    data.changes
      .filter((row) => !row.inherited)
      .map((row) => row.property)
      .sort(),
  ).toEqual(['fontStyle', 'fontWeight']);
  expect(data.changes.some((c) => c.property === 'fontWeight' && c.after === '600')).toBe(true);
  await expect(dialog.locator('figure img')).toHaveCount(2);
  await expect(dialog.locator('.fl-projects')).toContainText('1 份草稿', { timeout: T.xlong });
  page.once('dialog', (d) => d.accept());
  await button(dialog, '放弃草稿').click();
  await button(dialog, '关闭组件库').click();
  await expect(dialog).toHaveCount(0);
  expect((await (await page.request.get('/api/fig-library')).json()).current.id).toBe(index.current.id);
  const saved = await page.request.get(project.endpoint('tests'));
  expect((await saved.json()).document.revision).toBe(1);
});
