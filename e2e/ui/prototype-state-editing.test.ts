import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import type { Locator, Page } from '@playwright/test';
import { normalizePrototypeStateReference, type ProjectFlowResponse, type ProjectFlowSyncResponse } from '@open-design/contracts';
import { test, expect } from '@/playwright/suite';
import { applyStandardMocks } from '@/playwright/mock-factory';
import { T } from '@/timeouts';

const browserDiagnostics = new WeakMap<Page, string[]>();
test.afterEach(async ({ page }, testInfo) => {
  const path = testInfo.outputPath('prototype-browser-diagnostics.json');
  await writeFile(path, JSON.stringify(browserDiagnostics.get(page) ?? [], null, 2));
  await testInfo.attach('prototype-browser-diagnostics', { path, contentType: 'application/json' });
});

// A small actual prototype owns query navigation and the following state
// editing slices. The separate Flow workflow owns its 50-PNG performance proof.
test('[P1] Prototype query navigation and source editing preserve named state and its actual viewport', async ({ page }, testInfo) => {
  test.setTimeout(T.xlong * 2);
  const diagnostics: string[] = []; browserDiagnostics.set(page, diagnostics);
  const record = (value: string) => { diagnostics.push(value); if (diagnostics.length > 100) diagnostics.shift(); };
  page.on('pageerror', error => record(`page error: ${error.message}`));
  page.on('requestfailed', request => record(`failed ${request.method()} ${new URL(request.url()).pathname}: ${request.failure()?.errorText}`));
  page.on('response', response => {
    const path = new URL(response.url()).pathname;
    if (path.startsWith('/api/')) record(`${response.request().method()} ${path} ${response.status()}`);
    if (path.endsWith('/tabs')) {
      record(`tabs request ${response.request().method()} ${response.request().postData() ?? ''}`);
      void response.json().then(body => record(`tabs response ${JSON.stringify(body)}`)).catch(() => {});
    }
  });
  page.on('framenavigated', frame => { if (frame === page.mainFrame()) record(`main navigation ${new URL(frame.url()).pathname}`); });
  await applyStandardMocks(page); await page.setViewportSize({ width: 1600, height: 1100 });
  const id = `prototype-state-${randomUUID()}`;
  const created = await page.request.post('/api/projects', { data: { id, name: 'Prototype state witness', metadata: { kind: 'prototype' } } });
  expect(created.ok(), await created.text()).toBe(true);
  const html = '<!doctype html><html><head><style>body{margin:0;background:#f3f5ef;color:#27382b;font:18px Arial}main{padding:64px}h1{font-size:44px}a{color:#2e6642}</style></head><body><main><h1 id="title">Orders</h1><p id="copy" style="display:block!important;color:#27382b">The selected order is ready for confirmation.</p><a id="next" href="?od-state=state-0">Confirm order</a><nav hidden><div data-od-state="state-0"></div><div data-od-state="state-1"></div></nav></main><script>var state=new URLSearchParams(location.search).get("od-state")||"default";document.getElementById("title").textContent="Orders / "+state;document.getElementById("next").href="?od-state="+(state==="state-0"?"state-1":"state-0");</script></body></html>';
  for (const [name, content] of [['pages/orders.html', html], ['flow-proof.html', '<!doctype html><html><body><figure data-od-snapshot="state-0" data-src="pages/orders.html" data-state="state-0" data-viewport="960x640"></figure></body></html>']]) {
    const write = await page.request.post(`/api/projects/${id}/files`, { data: { name, content, artifactManifest: { version: 1, kind: 'html', title: name, entry: name, renderer: 'html', exports: ['html'] } } });
    expect(write.ok(), await write.text()).toBe(true);
  }
  const from = normalizePrototypeStateReference({ file: 'pages/orders.html', state: 'state-0', viewport: { width: 960, height: 640 } });
  const to = normalizePrototypeStateReference({ ...from, state: 'state-1' });
  await page.goto(`/projects/${id}`, { waitUntil: 'domcontentloaded' });
  const flowTab = page.getByTestId('project-flow-tab'); await expect(flowTab).toBeVisible({ timeout: T.long });
  const captured = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === `/api/projects/${id}/flow/sync`, { timeout: T.long });
  void captured.catch(() => {});
  await flowTab.click(); await expect(page.getByTestId('project-flow'), `The Flow selection must survive hydration: ${diagnostics.join(' | ')}`).toBeVisible({ timeout: T.long });
  const capture = await captured; expect(capture.ok(), await capture.text()).toBe(true);
  expect((await capture.json() as ProjectFlowSyncResponse).failed).toEqual([]);
  const flow = page.getByTestId('project-flow');
  await flow.locator(`[data-flow-node="${from.id}"]`).focus();
  await flow.getByRole('button', { name: 'Open page state', exact: true }).click();
  const preview = page.getByTestId('artifact-preview-frame');
  await expect(preview).toHaveAttribute('src', /od-state=state-0/);
  await expect(page.frameLocator('iframe[data-testid="artifact-preview-frame"]').getByRole('heading', { name: 'Orders / state-0' })).toBeVisible();
  const observed = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === `/api/projects/${id}/flow/edges`, { timeout: T.long });
  void observed.catch(() => {});
  await page.frameLocator('iframe[data-testid="artifact-preview-frame"]').getByRole('link', { name: 'Confirm order' }).click();
  await expect(preview, 'The host must retain the clicked state query').toHaveAttribute('src', /od-state=state-1/, { timeout: T.long });
  const response = await observed; expect(response.ok(), await response.text()).toBe(true);
  expect(response.request().postDataJSON()).toEqual({ from, to, provenance: 'observed' });
  const graph = await response.json() as ProjectFlowResponse;
  expect(graph.edges.some(edge => edge.from === from.id && edge.to === to.id && edge.provenance === 'observed')).toBe(true);
  await expect(page.frameLocator('iframe[data-testid="artifact-preview-frame"]').getByRole('heading', { name: 'Orders / state-1' })).toBeVisible();
  await expect(page.getByTestId('prototype-state-viewport')).toHaveText('960 × 640');
  expect(await preview.contentFrame().locator('body').evaluate(() => ({ width: innerWidth, height: innerHeight }))).toEqual({ width: 960, height: 640 });
  const screenshot = testInfo.outputPath('prototype-observed-state.png'); await page.screenshot({ path: screenshot }); await testInfo.attach('prototype-observed-state', { path: screenshot, contentType: 'image/png' });

  const edit = page.getByTestId('manual-edit-mode-toggle').filter({ visible: true }); await expect(edit).toBeEnabled(); await edit.click();
  await expect(edit).toHaveAttribute('aria-pressed', 'true');
  await expect(preview).toHaveAttribute('data-od-render-mode', 'url-load');
  await expect(preview).toHaveAttribute('src', /od-state=state-1/);
  expect(await preview.contentFrame().locator('body').evaluate(() => ({ width: innerWidth, height: innerHeight }))).toEqual({ width: 960, height: 640 });
  const canvas = page.frameLocator('iframe[data-testid="artifact-preview-frame"]');
  const layers = page.getByTestId('manual-edit-layers');
  await expect(layers).toHaveAttribute('data-collapsed', 'false');
  const copyLayer = layers.locator('[role="treeitem"][data-target-id="path-0-1"]');
  await expect(copyLayer).toHaveAttribute('aria-level', '2');
  await copyLayer.click();
  await expect(copyLayer).toHaveAttribute('aria-selected', 'true');
  await expect(canvas.locator('#copy')).toHaveAttribute('data-od-edit-selected', 'true');
  await layers.getByRole('button', { name: 'Select parent' }).click();
  await expect(layers.locator('[role="treeitem"][data-target-id="path-0"]')).toHaveAttribute('aria-selected', 'true');
  await copyLayer.click();
  const panel = page.locator('.manual-edit-right');
  await expect(panel.locator('textarea')).toBeVisible();
  await page.getByTestId('canvas-fit').click();
  const fitted = await preview.boundingBox(); const dock = await layers.boundingBox(); const host = await page.getByTestId('manual-edit-canvas').boundingBox(); const inspector = await panel.boundingBox();
  expect(fitted).not.toBeNull(); expect(dock).not.toBeNull(); expect(host).not.toBeNull(); expect(inspector).not.toBeNull();
  expect(fitted!.x).toBeGreaterThanOrEqual(dock!.x + dock!.width);
  expect(fitted!.x + fitted!.width).toBeLessThanOrEqual(host!.x + host!.width);
  expect(fitted!.y).toBeGreaterThanOrEqual(host!.y); expect(fitted!.y + fitted!.height).toBeLessThanOrEqual(host!.y + host!.height);
  expect(fitted!.x + fitted!.width <= inspector!.x || inspector!.x + inspector!.width <= fitted!.x
    || fitted!.y + fitted!.height <= inspector!.y || inspector!.y + inspector!.height <= fitted!.y, 'Fit must leave the entire artboard outside both measured editor panels').toBe(true);
  expect(await canvas.locator('body').evaluate(() => ({ width: innerWidth, height: innerHeight }))).toEqual({ width: 960, height: 640 });
  await testInfo.attach('layers-measured-fit', { body: JSON.stringify({ fitted, dock, host, inspector }, null, 2), contentType: 'application/json' });
  const fitScreenshot = testInfo.outputPath('prototype-layers-measured-fit.png'); await page.screenshot({ path: fitScreenshot }); await testInfo.attach('prototype-layers-measured-fit', { path: fitScreenshot, contentType: 'image/png' });
  await expect(panel.locator('textarea')).toBeVisible(); await panel.locator('textarea').fill('Design Loom keeps the confirmed state while editing.');
  const textWrite = page.waitForResponse(value => value.request().method() === 'POST' && new URL(value.url()).pathname === `/api/projects/${id}/files`, { timeout: T.long }); void textWrite.catch(() => {});
  await panel.getByRole('button', { name: 'Save', exact: true }).click();
  const writtenText = await textWrite; expect(writtenText.ok(), await writtenText.text()).toBe(true);
  expect(writtenText.request().postDataJSON()).toMatchObject({ name: 'pages/orders.html', versionSource: 'manual', parentVersionId: expect.any(String) });
  await expect(canvas.locator('#copy')).toHaveText('Design Loom keeps the confirmed state while editing.');
  await expect(canvas.getByRole('heading', { name: 'Orders / state-1' })).toBeVisible();
  await canvas.locator('#title').click();
  await testInfo.attach('layers-selected-hierarchy', { body: JSON.stringify({
    layers: await layers.locator('[role="treeitem"]').evaluateAll(rows => rows.map(row => ({ id: row.getAttribute('data-target-id'), selected: row.getAttribute('aria-selected'), depth: row.getAttribute('aria-level') }))),
    title: await canvas.locator('#title').evaluate(element => ({ id: element.getAttribute('data-od-id'), path: element.getAttribute('data-od-source-path'), runtime: element.getAttribute('data-od-runtime-id') })),
    parentDisabled: await layers.getByRole('button', { name: 'Select parent' }).isDisabled(),
  }, null, 2), contentType: 'application/json' });
  await expect(layers.getByRole('button', { name: 'Select parent' })).toBeEnabled();
  await expect(panel.getByRole('note')).toHaveText('This text is set by the page script. You can edit its styles here; change the script to edit its content.');
  await expect(panel.locator('textarea')).toHaveCount(0);
  const activeScreenshot = testInfo.outputPath('prototype-named-edit-active.png'); await page.screenshot({ path: activeScreenshot }); await testInfo.attach('prototype-named-edit-active', { path: activeScreenshot, contentType: 'image/png' });
  const fontSize = panel.locator('.cc-row').filter({ has: page.locator('.cc-label', { hasText: /^Font size$/ }) }).locator('input').first();
  const styleWrite = page.waitForResponse(value => value.request().method() === 'POST' && new URL(value.url()).pathname === `/api/projects/${id}/files`, { timeout: T.long }); void styleWrite.catch(() => {});
  await fontSize.fill('52'); await panel.getByRole('button', { name: 'Save', exact: true }).click();
  const writtenStyle = await styleWrite; expect(writtenStyle.ok(), await writtenStyle.text()).toBe(true);
  const persisted = await page.request.get(`/api/projects/${id}/raw/pages/orders.html`); expect(persisted.ok()).toBe(true); const saved = await persisted.text();
  expect(saved).toContain('Design Loom keeps the confirmed state while editing.');
  expect(saved).toMatch(/id="title"[^>]*style="[^"]*font-size:\s*52px[^>]*>Orders<\/h1>/);
  expect(saved).not.toContain('data-od-source-text'); expect(saved).not.toContain('data-od-source-path');
  expect(saved).toContain('document.getElementById("title").textContent="Orders / "+state');
  const savedCanvasView = await page.evaluate(() => Object.entries(localStorage).filter(([key]) => key.startsWith('open-design:canvas-view:') && key.includes('pages/orders.html')));
  expect(savedCanvasView).toHaveLength(1);
  const savedCanvasTransform = await page.getByTestId('manual-edit-canvas').locator(':scope > div > div').evaluate(element => (element as HTMLElement).style.transform);
  await edit.click(); await expect(edit).toHaveAttribute('aria-pressed', 'false');
  await expect(preview).toHaveAttribute('src', /od-state=state-1/);
  const tabs = await page.request.get(`/api/projects/${id}/tabs`); expect(tabs.ok()).toBe(true);
  expect((await tabs.json()).prototypeStates).toEqual([to]);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('artifact-preview-frame')).toHaveAttribute('src', /od-state=state-1/, { timeout: T.long });
  await expect(canvas.getByRole('heading', { name: 'Orders / state-1' })).toHaveCSS('font-size', '52px');
  await expect(canvas.locator('#copy')).toHaveText('Design Loom keeps the confirmed state while editing.');
  expect(await page.getByTestId('artifact-preview-frame').contentFrame().locator('body').evaluate(() => ({ width: innerWidth, height: innerHeight }))).toEqual({ width: 960, height: 640 });
  const editedScreenshot = testInfo.outputPath('prototype-named-edit-persisted.png'); await page.screenshot({ path: editedScreenshot }); await testInfo.attach('prototype-named-edit-persisted', { path: editedScreenshot, contentType: 'image/png' });
  await expect(edit).toBeEnabled(); await edit.click(); await expect(edit).toHaveAttribute('aria-pressed', 'true');
  await expect(layers).toBeVisible(); await expect(layers.locator('[role="treeitem"][data-target-id="path-0-1"]')).toBeVisible();
  expect(await page.evaluate(() => Object.entries(localStorage).filter(([key]) => key.startsWith('open-design:canvas-view:') && key.includes('pages/orders.html')))).toEqual(savedCanvasView);
  await expect.poll(() => page.getByTestId('manual-edit-canvas').locator(':scope > div > div').evaluate(element => (element as HTMLElement).style.transform)).toBe(savedCanvasTransform);
  expect(await canvas.locator('body').evaluate(() => ({ width: innerWidth, height: innerHeight }))).toEqual({ width: 960, height: 640 });
  const restoredScreenshot = testInfo.outputPath('prototype-layers-view-restored.png'); await page.screenshot({ path: restoredScreenshot }); await testInfo.attach('prototype-layers-view-restored', { path: restoredScreenshot, contentType: 'image/png' });

  // Layer controls use the same real manual-version/CAS endpoint as text and
  // style edits. Enter exercises the native buttons rather than row selection.
  const layerWrite = async (button: Locator) => {
    const response = page.waitForResponse(value => value.request().method() === 'POST'
      && new URL(value.url()).pathname === `/api/projects/${id}/files`, { timeout: T.long });
    void response.catch(() => {});
    await button.press('Enter');
    const written = await response;
    expect(written.ok(), await written.text()).toBe(true);
    expect(written.request().postDataJSON()).toMatchObject({ name: 'pages/orders.html', versionSource: 'manual', parentVersionId: expect.any(String) });
    const source = written.request().postDataJSON().content as string;
    expect(source).not.toMatch(/data-od-(?:source-path|source-text|runtime-id|edit-selected)/);
    return source;
  };
  const hiddenSource = await layerWrite(copyLayer.getByRole('button', { name: 'Hide layer' }));
  expect(hiddenSource).toContain('data-od-layer-hidden="true"');
  await expect(canvas.locator('#copy')).toBeHidden();
  await expect(canvas.locator('#copy')).toHaveCSS('display', 'none');
  await canvas.locator('#title').click();
  const undone = await layerWrite(panel.getByRole('button', { name: 'Undo' }));
  expect(undone).not.toContain('data-od-layer-hidden');
  await expect(canvas.locator('#copy')).toBeVisible();
  const redone = await layerWrite(panel.getByRole('button', { name: 'Redo' }));
  expect(redone).toBe(hiddenSource);
  await expect(canvas.locator('#copy')).toBeHidden();
  await edit.click(); await expect(edit).toHaveAttribute('aria-pressed', 'false');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(canvas.locator('#copy')).toBeHidden();
  await expect(canvas.locator('#copy')).toHaveAttribute('data-od-layer-hidden', 'true');
  await expect(canvas.getByRole('heading', { name: 'Orders / state-1' })).toBeVisible();
  await edit.click(); await expect(edit).toHaveAttribute('aria-pressed', 'true');
  const shownSource = await layerWrite(copyLayer.getByRole('button', { name: 'Show layer' }));
  expect(shownSource).not.toContain('data-od-layer-hidden'); expect(shownSource).not.toContain('data-od-layer-display');
  await expect(canvas.locator('#copy')).toBeVisible();
  expect(await canvas.locator('#copy').evaluate(element => ({ display: (element as HTMLElement).style.getPropertyValue('display'), priority: (element as HTMLElement).style.getPropertyPriority('display'), color: (element as HTMLElement).style.color }))).toEqual({ display: 'block', priority: 'important', color: 'rgb(39, 56, 43)' });

  const parentLayer = layers.locator('[role="treeitem"][data-target-id="path-0"]');
  const lockedSource = await layerWrite(parentLayer.getByRole('button', { name: 'Lock layer' }));
  expect(lockedSource).toContain('data-od-layer-locked="true"');
  await expect(canvas.locator('main')).toHaveAttribute('data-od-layer-locked', 'true');
  await canvas.locator('#copy').click(); await copyLayer.press('Enter');
  await expect(copyLayer).toHaveAttribute('aria-selected', 'false');
  await expect(canvas.locator('#copy')).not.toHaveAttribute('contenteditable');
  await expect(canvas.locator('[data-od-edit-resize-direction]')).toHaveCount(0);
  const copyRect = await canvas.locator('#copy').boundingBox(); expect(copyRect).not.toBeNull();
  const writesBeforeDrag = diagnostics.filter(value => value.startsWith(`POST /api/projects/${id}/files `)).length;
  const priorTransform = await canvas.locator('#copy').evaluate(element => (element as HTMLElement).style.transform);
  await page.mouse.move(copyRect!.x + 4, copyRect!.y + 4); await page.mouse.down();
  await page.mouse.move(copyRect!.x + 35, copyRect!.y + 25); await page.mouse.up();
  expect(await canvas.locator('#copy').evaluate(element => (element as HTMLElement).style.transform)).toBe(priorTransform);
  expect(diagnostics.filter(value => value.startsWith(`POST /api/projects/${id}/files `))).toHaveLength(writesBeforeDrag);
  await edit.click(); await expect(edit).toHaveAttribute('aria-pressed', 'false');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(canvas.locator('main')).toHaveAttribute('data-od-layer-locked', 'true');
  // A lock limits editing only: the actual prototype's link still navigates.
  await canvas.getByRole('link', { name: 'Confirm order' }).click();
  await expect(preview).toHaveAttribute('src', /od-state=state-0/, { timeout: T.long });
  await expect(canvas.getByRole('heading', { name: 'Orders / state-0' })).toBeVisible();
  await edit.click(); await expect(edit).toHaveAttribute('aria-pressed', 'true');
  const unlockedSource = await layerWrite(parentLayer.getByRole('button', { name: 'Unlock layer' }));
  expect(unlockedSource).not.toContain('data-od-layer-locked');
  await expect(canvas.locator('main')).not.toHaveAttribute('data-od-layer-locked');
  await copyLayer.click(); await expect(copyLayer).toHaveAttribute('aria-selected', 'true');
  await expect(panel.locator('textarea')).toBeVisible();
  const layersScreenshot = testInfo.outputPath('prototype-layer-states-persisted.png');
  await page.screenshot({ path: layersScreenshot }); await testInfo.attach('prototype-layer-states-persisted', { path: layersScreenshot, contentType: 'image/png' });
});
