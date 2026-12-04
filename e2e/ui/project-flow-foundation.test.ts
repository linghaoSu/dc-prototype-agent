import { randomUUID, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import { normalizePrototypeStateReference, type ProjectFlowResponse, type ProjectFlowSyncResponse } from '@open-design/contracts';
import { expect, test } from '@/playwright/suite';
import { applyStandardMocks } from '@/playwright/mock-factory';
import { T } from '@/timeouts';
import { expectFlowReader, flowReaderCamera, flowReaderGeometry, flowReaderTransform, hideNextDevIndicator, panFlowReader } from '@/playwright/flow-viewer';

const browserDiagnostics = new WeakMap<Page, string[]>();
test.afterEach(async ({ page }, testInfo) => {
  if (testInfo.status !== testInfo.expectedStatus) await testInfo.attach('flow-browser-diagnostics', {
    body: JSON.stringify(browserDiagnostics.get(page) ?? [], null, 2), contentType: 'application/json',
  });
});

// All Flow metadata, layout, captures, manual edges and PNG responses use the
// running daemon. Only unrelated agent/app configuration uses standard mocks.
test('[P1] Native Flow groups 50 PNG states, preserves layout and manually refreshes changed content within its daily budget', async ({ page }, testInfo) => {
  test.setTimeout(T.xlong * 4);
  const diagnostics: string[] = []; browserDiagnostics.set(page, diagnostics);
  const record = (value: string) => { diagnostics.push(value); if (diagnostics.length > 200) diagnostics.shift(); };
  page.on('pageerror', error => record(`page error: ${error.message}`));
  page.on('requestfailed', request => record(`failed ${request.method()} ${new URL(request.url()).pathname}: ${request.failure()?.errorText}`));
  page.on('response', response => {
    const path = new URL(response.url()).pathname;
    if (path.startsWith('/api/')) record(`${response.request().method()} ${path} ${response.status()}`);
  });
  page.on('framenavigated', frame => { if (frame === page.mainFrame()) record(`main navigation ${new URL(frame.url()).pathname}`); });
  await applyStandardMocks(page);
  await page.setViewportSize({ width: 1700, height: 1100 });
  const id = `flow-${randomUUID()}`;
  const create = await page.request.post('/api/projects', { data: { id, name: 'Flow canvas witness', skillId: null, designSystemId: null, metadata: { kind: 'prototype' } } });
  expect(create.ok(), await create.text()).toBeTruthy();
  const declarations = `<nav hidden>${Array.from({ length: 47 }, (_, index) => `<div data-od-state="state-${index}"><a href="?od-state=${index === 46 ? '' : `state-${index + 1}`}">Next step</a></div>`).join('')}</nav><a href="?od-state=state-0">Open first state</a>`;
  await writeHtml(page, id, 'orders.html', prototypeHtml().replace('</body>', `${declarations}</body>`));
  await writeHtml(page, id, 'status.html', statusHtml('Status'));
  await writeHtml(page, id, 'flow-proof.html', '<!doctype html><html><body><figure data-od-snapshot="state-0" data-src="orders.html" data-state="state-0" data-viewport="960x640"><figcaption>Orders compact state</figcaption></figure></body></html>');
  const scanned = await page.request.get(`/api/projects/${id}/flow`);
  expect(scanned.ok(), await scanned.text()).toBeTruthy();
  const initial = await scanned.json() as ProjectFlowResponse;
  expect(initial.captureAvailable, 'The real shared browser capturer must be available').toBe(true);
  expect(initial.nodes).toHaveLength(50);
  expect(initial.edges).toHaveLength(48);
  expect(initial.nodes.every(node => node.capture.status === 'missing')).toBe(true);
  const selected = normalizePrototypeStateReference({ file: 'orders.html', state: 'state-0', viewport: { width: 960, height: 640 } });
  const status = initial.nodes.find(node => node.file === 'status.html')!;
  const layoutWrites: unknown[] = [];
  page.on('request', request => {
    if (request.method() === 'PUT' && new URL(request.url()).pathname === `/api/projects/${id}/flow/layout`) layoutWrites.push(request.postDataJSON());
  });
  await page.goto(`/projects/${id}`, { waitUntil: 'domcontentloaded' });
  const flowTab = page.getByTestId('project-flow-tab'); await expect(flowTab).toBeVisible({ timeout: T.long });
  const firstCapture = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === `/api/projects/${id}/flow/sync`, { timeout: T.xlong * 2 });
  void firstCapture.catch(() => {});
  await flowTab.click();
  await expect(page.getByTestId('project-flow'), `The mounted Flow canvas must survive boot: ${diagnostics.join(' | ')}`).toBeVisible({ timeout: T.long });
  const capturedResponse = await firstCapture; expect(capturedResponse.ok(), await capturedResponse.text()).toBeTruthy();
  const captured = await capturedResponse.json() as ProjectFlowSyncResponse;
  await testInfo.attach('flow-50-capture-response', { body: JSON.stringify(captured, null, 2), contentType: 'application/json' });
  expect(captured.failed).toEqual([]); expect(captured.captured).toHaveLength(50);
  expect(captured.nodes.every(node => node.capture.imageUrl?.startsWith(`/api/projects/${id}/flow/images/`))).toBe(true);
  const flow = page.getByTestId('project-flow');
  const reader = flow.getByTestId('flow-diagram-viewer');
  const diagram = page.frameLocator('[data-testid="flow-diagram-viewer"]');
  await expect(reader).toHaveAttribute('sandbox', 'allow-scripts allow-downloads');
  await expect(flow.locator('[data-flow-state]')).toHaveCount(49);
  await expectFlowReader(diagram, 49, testInfo);
  await hideNextDevIndicator(page);
  const fittedGeometry = await flowReaderGeometry(diagram);
  await testInfo.attach('flow-50-reader-geometry', { body: JSON.stringify(fittedGeometry, null, 2), contentType: 'application/json' });
  for (const card of fittedGeometry.cards) {
    expect(card.left).toBeGreaterThanOrEqual(fittedGeometry.container.left - 1);
    expect(card.right).toBeLessThanOrEqual(fittedGeometry.container.right + 1);
    expect(card.top).toBeGreaterThanOrEqual(fittedGeometry.container.top - 1);
    expect(card.bottom).toBeLessThanOrEqual(fittedGeometry.container.bottom + 1);
  }
  await expect(diagram.locator('path.loom-edge')).toHaveCount(48);
  const allStates = testInfo.outputPath('flow-50-native-snapshots.png'); await page.screenshot({ path: allStates }); await testInfo.attach('flow-50-native-snapshots', { path: allStates, contentType: 'image/png' });
  for (let step = 0; step < 8; step++) await diagram.locator('[data-view="in"]').click();
  await expect.poll(async () => (await flowReaderCamera(diagram)).scale).toBe(3);
  const maximumGeometry = await flowReaderGeometry(diagram);
  expect(Math.min(...maximumGeometry.cards.map(card => card.right - card.left))).toBeGreaterThan(150);
  await testInfo.attach('flow-50-max-zoom-geometry', { body: JSON.stringify(maximumGeometry, null, 2), contentType: 'application/json' });
  const maximum = testInfo.outputPath('flow-50-max-zoom.png'); await page.screenshot({ path: maximum }); await testInfo.attach('flow-50-max-zoom', { path: maximum, contentType: 'image/png' });
  await diagram.locator('[data-view="reset"]').click();
  await flow.getByRole('button', { name: 'Daily snapshots', exact: true }).click();
  const stateRow = flow.getByRole('button', { name: / · state-0$/u });
  const selectCompact = async () => {
    await stateRow.click();
    await flow.getByTestId('flow-viewport-select').selectOption(selected.id);
    await expect(flow.getByTestId('flow-viewport-select')).toHaveValue(selected.id);
    expect(await flow.getByTestId('flow-viewport-select').locator('option').allTextContents()).toEqual(expect.arrayContaining(['960 × 640', '1280 × 960']));
  };
  await selectCompact();
  const displayId = await stateRow.getAttribute('data-flow-state'); expect(displayId).toMatch(/^flow-state-\d+$/u);
  const node = diagram.locator(`.diagram-container > svg > g[data-node-id="${displayId}"]`);
  await expect(node).toHaveAttribute('aria-pressed', 'true');
  const selectedCapture = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === `/api/projects/${id}/flow/sync`, { timeout: T.long });
  await flow.getByRole('button', { name: 'Refresh selected snapshot', exact: true }).click();
  const selectedResponse = await selectedCapture; expect(selectedResponse.ok(), await selectedResponse.text()).toBeTruthy();
  expect((await selectedResponse.json() as ProjectFlowSyncResponse).captured).toEqual([selected.id]);
  expect(selectedResponse.request().postDataJSON()).toMatchObject({ ids: [selected.id], force: true });
  await expect(flow.getByRole('button', { name: 'Refresh selected snapshot', exact: true })).toBeEnabled({ timeout: T.long });
  await expectFlowReader(diagram, 49, testInfo);
  await diagram.locator('[data-view="reset"]').click();
  const fitted = await flowReaderTransform(diagram);
  await diagram.locator('[data-view="in"]').click();
  await expect.poll(() => flowReaderTransform(diagram)).not.toBe(fitted);
  await panFlowReader(page, diagram, reader);
  const panned = await flowReaderCamera(diagram);
  await testInfo.attach('flow-camera-before-reload', { body: JSON.stringify(await flowReaderGeometry(diagram), null, 2), contentType: 'application/json' });
  await page.screenshot({ path: testInfo.outputPath('flow-camera-before-reload.png') });
  await page.reload({ waitUntil: 'domcontentloaded' }); await expect(flow).toBeVisible({ timeout: T.long });
  await expect(diagram.locator('[data-view="in"]')).toBeVisible();
  await expect.poll(() => flowReaderCamera(diagram)).toEqual({
    x: expect.closeTo(panned.x, 2), y: expect.closeTo(panned.y, 2), scale: expect.closeTo(panned.scale, 6),
  });
  await testInfo.attach('flow-camera-after-reload', { body: JSON.stringify(await flowReaderGeometry(diagram), null, 2), contentType: 'application/json' });
  await page.screenshot({ path: testInfo.outputPath('flow-camera-after-reload.png') });
  await selectCompact(); await diagram.locator('[data-view="reset"]').click();
  const card = await node.boundingBox(); expect(card).not.toBeNull();
  const stored = await node.locator('rect').first().evaluate(element => ({ x: Number(element.getAttribute('x')), y: Number(element.getAttribute('y')) }));
  const scale = await node.evaluate(element => {
    const matrix = (element as SVGGraphicsElement).ownerSVGElement!.getScreenCTM()!;
    return { x: matrix.a, y: matrix.d };
  });
  const layoutSaved = page.waitForResponse(response => response.request().method() === 'PUT' && new URL(response.url()).pathname === `/api/projects/${id}/flow/layout`, { timeout: T.long });
  await page.mouse.move(card!.x + card!.width * .3, card!.y + card!.height * .16); await page.mouse.down();
  await page.mouse.move(card!.x + card!.width * .3 + 60, card!.y + card!.height * .16 + 40); await page.mouse.up();
  const layoutResponse = await layoutSaved; expect(layoutResponse.ok(), await layoutResponse.text()).toBeTruthy();
  expect(layoutWrites).toHaveLength(1);
  const written = layoutWrites[0] as { expectedRevision: number; positions: ProjectFlowResponse['layout']['positions'] };
  expect(written.expectedRevision).toBe(0);
  const position = written.positions[selected.id]!;
  expect(position.x).toBeCloseTo(stored.x + 60 / scale.x, 3); expect(position.y).toBeCloseTo(stored.y + 40 / scale.y, 3);
  const members = captured.nodes.filter(member => member.file === selected.file && member.state === selected.state);
  expect(members).toHaveLength(2);
  for (const member of members) expect(written.positions[member.id]).toEqual(position);
  await page.reload({ waitUntil: 'domcontentloaded' }); await expect(flow).toBeVisible({ timeout: T.long });
  await expect(node.locator('rect').first()).toHaveAttribute('x', String(position.x));
  await expect(node.locator('rect').first()).toHaveAttribute('y', String(position.y));
  await selectCompact();
  await flow.getByLabel('Destination state').selectOption(status.id);
  await flow.getByLabel('Connection label (optional)').fill('Open status');
  const edgeSaved = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === `/api/projects/${id}/flow/edges`);
  await flow.getByRole('button', { name: 'Add connection', exact: true }).click();
  const edgeResponse = await edgeSaved; expect(edgeResponse.ok(), await edgeResponse.text()).toBeTruthy();
  const connected = await edgeResponse.json() as ProjectFlowResponse;
  expect(connected.edges.some(edge => edge.from === selected.id && edge.to === status.id && edge.provenance === 'manual' && edge.label === 'Open status')).toBe(true);
  await expect(diagram.locator('path.loom-edge')).toHaveCount(49);
  const unchanged = connected.nodes.find(value => value.id === selected.id)!;
  const unchangedPng = await page.request.get(unchanged.capture.imageUrl!); expect(unchangedPng.ok()).toBe(true);
  const unchangedHash = createHash('sha256').update(await unchangedPng.body()).digest('hex');
  const oldStatus = captured.nodes.find(value => value.id === status.id)!;
  const oldPng = await page.request.get(oldStatus.capture.imageUrl!); expect(oldPng.ok()).toBe(true);
  const oldHash = createHash('sha256').update(await oldPng.body()).digest('hex');
  const automatic = flow.getByRole('button', { name: 'Daily snapshots', exact: true });
  if (await automatic.getAttribute('aria-pressed') !== 'true') await automatic.click();
  await expect(automatic).toHaveAttribute('aria-pressed', 'true');
  const recent = Math.max(...connected.nodes.map(node => node.capture.capturedAt ?? 0));
  expect(recent).toBeGreaterThan(0);
  expect(Date.now() - recent).toBeLessThan(24 * 60 * 60 * 1000);
  const automaticWrites: unknown[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === `/api/projects/${id}/flow/sync`) automaticWrites.push(request.postDataJSON());
  });
  await writeHtml(page, id, 'status.html', statusHtml('Status updated'));
  await flow.getByRole('button', { name: /^Status updated · /u }).click();
  await expect(flow.getByText('Changed', { exact: true })).toBeVisible({ timeout: T.long });
  // Another real metadata poll and committed browser frame must leave the
  // existing PNG intact while today's automatic capture budget is consumed.
  await page.waitForResponse(response => response.request().method() === 'GET' && new URL(response.url()).pathname === `/api/projects/${id}/flow`, { timeout: T.long });
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const staleResponse = await page.request.get(`/api/projects/${id}/flow`); expect(staleResponse.ok()).toBe(true);
  const stale = (await staleResponse.json() as ProjectFlowResponse).nodes.find(node => node.id === status.id)!;
  expect(stale.capture.status).toBe('stale');
  const retainedPng = await page.request.get(stale.capture.imageUrl!); expect(retainedPng.ok()).toBe(true);
  expect(createHash('sha256').update(await retainedPng.body()).digest('hex')).toBe(oldHash);
  expect(automaticWrites).toEqual([]);
  const manualCapture = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === `/api/projects/${id}/flow/sync`, { timeout: T.long });
  await flow.getByRole('button', { name: 'Refresh selected snapshot', exact: true }).click();
  const liveResponse = await manualCapture; expect(liveResponse.ok(), await liveResponse.text()).toBeTruthy();
  const live = await liveResponse.json() as ProjectFlowSyncResponse;
  expect(live.failed).toEqual([]); expect(live.captured).toEqual([status.id]);
  expect(liveResponse.request().postDataJSON()).toMatchObject({ ids: [status.id], force: true });
  expect(automaticWrites).toHaveLength(1);
  const newStatus = live.nodes.find(value => value.id === status.id)!;
  const newPng = await page.request.get(newStatus.capture.imageUrl!); expect(newPng.ok()).toBe(true);
  expect(createHash('sha256').update(await newPng.body()).digest('hex')).not.toBe(oldHash);
  const unchangedAfter = live.nodes.find(value => value.id === selected.id)!;
  const unchangedAfterPng = await page.request.get(unchangedAfter.capture.imageUrl!); expect(unchangedAfterPng.ok()).toBe(true);
  expect(createHash('sha256').update(await unchangedAfterPng.body()).digest('hex')).toBe(unchangedHash);
  expect(newStatus.capture.status).toBe('fresh');
  await expectFlowReader(diagram, 49, testInfo);
  await selectCompact();
  const detail = testInfo.outputPath('flow-native-layout-manual-live.png'); await page.screenshot({ path: detail }); await testInfo.attach('flow-native-layout-manual-live', { path: detail, contentType: 'image/png' });
  await flow.getByRole('button', { name: 'Open page state', exact: true }).click();
  const preview = page.locator('[data-testid="artifact-preview-frame"][data-od-active="true"][title="orders.html"]');
  await expect(preview).toHaveAttribute('src', /od-state=state-0/);
  await expect(preview.contentFrame().getByRole('heading', { name: 'Orders / state-0' })).toBeVisible();
  await expect(page.getByTestId('prototype-state-viewport').filter({ visible: true })).toHaveText('960 × 640');
  await expect(page.getByTestId('manual-edit-mode-toggle').filter({ visible: true })).toBeEnabled();
  expect(await preview.contentFrame().locator('body').evaluate(() => ({ width: innerWidth, height: innerHeight }))).toEqual({ width: 960, height: 640 });
  const statePreview = testInfo.outputPath('flow-native-named-state.png'); await page.screenshot({ path: statePreview }); await testInfo.attach('flow-native-named-state', { path: statePreview, contentType: 'image/png' });
});

test('[P1] Flow Reader accepts its current member bridge and rejects foreign sources, stale channels and wrong tuples', async ({ page }, testInfo) => {
  test.setTimeout(T.xlong);
  await applyStandardMocks(page);
  const id = `flow-bridge-${randomUUID()}`;
  const created = await page.request.post('/api/projects', { data: { id, name: 'Flow bridge witness', skillId: null, designSystemId: null, metadata: { kind: 'prototype' } } });
  expect(created.ok(), await created.text()).toBeTruthy();
  await writeHtml(page, id, 'orders.html', prototypeHtml().replace('</body>', '<div hidden data-od-state="state-0"></div><a href="?od-state=state-0">Open state</a></body>'));
  await writeHtml(page, id, 'proof.html', '<!doctype html><html><body><figure data-od-snapshot="compact" data-src="orders.html" data-state="state-0" data-viewport="960x640"></figure></body></html>');
  const scanned = await page.request.get(`/api/projects/${id}/flow`); expect(scanned.ok()).toBe(true);
  const canonical = await scanned.json() as ProjectFlowResponse;
  const compact = canonical.nodes.find(node => node.state === 'state-0' && node.viewport.width === 960)!;
  const otherGroup = canonical.nodes.find(node => node.state === null)!;
  expect(compact).toBeDefined(); expect(otherGroup).toBeDefined();
  const captured = await page.request.post(`/api/projects/${id}/flow/sync`, { data: { ids: canonical.nodes.map(node => node.id), expectedRevision: canonical.revision } });
  expect(captured.ok(), await captured.text()).toBeTruthy();
  const capture = await captured.json() as ProjectFlowSyncResponse;
  await testInfo.attach('flow-reader-capture', { body: JSON.stringify(capture, null, 2), contentType: 'application/json' });
  expect(capture.failed).toEqual([]);
  expect(capture.captured).toHaveLength(3);
  const layoutWrites: unknown[] = [];
  page.on('request', request => { if (request.method() === 'PUT' && new URL(request.url()).pathname === `/api/projects/${id}/flow/layout`) layoutWrites.push(request.postDataJSON()); });
  await page.goto(`/projects/${id}`);
  await page.getByTestId('project-flow-tab').click();
  const flow = page.getByTestId('project-flow');
  const reader = page.frameLocator('[data-testid="flow-diagram-viewer"]');
  await expect(reader.locator('.diagram-container > svg > g[data-node-id]')).toHaveCount(2);
  const geometry = await flowReaderGeometry(reader);
  await testInfo.attach('flow-reader-geometry', { body: JSON.stringify(geometry, null, 2), contentType: 'application/json' });
  const screenshot = testInfo.outputPath('flow-reader-stage.png');
  await page.screenshot({ path: screenshot });
  await testInfo.attach('flow-reader-stage', { path: screenshot, contentType: 'image/png' });
  for (const card of geometry.cards) {
    expect(card.left).toBeGreaterThanOrEqual(geometry.container.left - 1);
    expect(card.right).toBeLessThanOrEqual(geometry.container.right + 1);
    expect(card.top).toBeGreaterThanOrEqual(geometry.container.top - 1);
    expect(card.bottom).toBeLessThanOrEqual(geometry.container.bottom + 1);
  }
  await expectFlowReader(reader, 2, testInfo);
  await flow.getByRole('button', { name: / · state-0$/u }).click();
  await flow.getByTestId('flow-viewport-select').selectOption(compact.id);
  await expect(reader.locator('[data-loom-viewport]')).toHaveValue(compact.id);
  const bridge = await reader.locator('[data-design-loom-flow-data]').evaluate(element => {
    const config = JSON.parse(element.textContent!);
    const group = config.nodes.find((node: { state: string | null }) => node.state === 'state-0');
    const other = config.nodes.find((node: { state: string | null }) => node.state === null);
    return { channel: config.channel as string, id: group.id as string, otherId: other.id as string };
  });
  const open = { type: 'design-loom-flow:open', channel: bridge.channel, id: bridge.id, memberId: compact.id };
  const layout = { type: 'design-loom-flow:layout', channel: bridge.channel, id: bridge.id, position: { x: 900, y: 900 } };
  const settled = () => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  // Same-origin parent-page messages are not messages from the owned Reader.
  await page.evaluate(messages => messages.forEach(message => window.postMessage(message, '*')), [open, layout]);
  await settled();
  await expect(page.getByTestId('project-flow-tab')).toHaveAttribute('aria-selected', 'true'); expect(layoutWrites).toEqual([]);
  // A real child source still needs the current unguessable channel and tuple.
  await reader.locator('html').evaluate((element, messages) => messages.forEach(message => element.ownerDocument.defaultView!.parent.postMessage(message, '*')),
    [{ ...open, channel: `${bridge.channel}-stale` }, { ...layout, channel: `${bridge.channel}-stale` }, { ...open, memberId: otherGroup.id }]);
  await settled();
  await expect(page.getByTestId('project-flow-tab')).toHaveAttribute('aria-selected', 'true'); expect(layoutWrites).toEqual([]);
  await expect(flow.getByTestId('flow-viewport-select')).toHaveValue(compact.id);
  const expectedPngHashes: Record<string, string> = {};
  for (const [displayId, canonicalId] of [[bridge.id, compact.id], [bridge.otherId, otherGroup.id]]) {
    const reference = capture.nodes.find(node => node.id === canonicalId)!;
    const png = await page.request.get(reference.capture.imageUrl!); expect(png.ok()).toBe(true);
    expectedPngHashes[displayId!] = createHash('sha256').update(await png.body()).digest('hex');
  }
  await expect.poll(async () => {
    const href = await reader.locator(`image[data-loom-image="${bridge.id}"]`).getAttribute('href');
    return href?.startsWith('data:image/png;base64,') ? createHash('sha256').update(Buffer.from(href.slice('data:image/png;base64,'.length), 'base64')).digest('hex') : null;
  }).toBe(expectedPngHashes[bridge.id]);
  await reader.locator('#btn-export').click();
  const downloaded = page.waitForEvent('download');
  await reader.locator('[data-format="svg"]').click();
  const download = await downloaded;
  const svgPath = testInfo.outputPath('flow-reader-export.svg');
  await download.saveAs(svgPath);
  const svg = await readFile(svgPath, 'utf8');
  const exportedImages = await page.evaluate(source => Array.from(new DOMParser().parseFromString(source, 'image/svg+xml').querySelectorAll('image')).map(image => ({ id: image.getAttribute('data-loom-image')!, href: image.getAttribute('href')! })), svg);
  expect(exportedImages).toHaveLength(2);
  for (const image of exportedImages) {
    expect(image.href.startsWith('data:image/png;base64,')).toBe(true);
    expect(createHash('sha256').update(Buffer.from(image.href.slice('data:image/png;base64,'.length), 'base64')).digest('hex')).toBe(expectedPngHashes[image.id]);
  }
  const offline = await page.evaluate(async source => {
    const document = new DOMParser().parseFromString(source, 'image/svg+xml');
    const load = async (url: string) => { const image = new Image(); image.src = url; await image.decode(); return image; };
    const url = URL.createObjectURL(new Blob([source], { type: 'image/svg+xml' }));
    try {
      const image = await load(url), canvas = window.document.createElement('canvas');
      canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
      const context = canvas.getContext('2d')!; context.drawImage(image, 0, 0);
      const [vx, vy, vw, vh] = document.documentElement.getAttribute('viewBox')!.split(/\s+/u).map(Number) as [number, number, number, number];
      const samples = [];
      for (const node of document.querySelectorAll('image')) {
        const png = await load(node.getAttribute('href')!);
        const x = Number(node.getAttribute('x')), y = Number(node.getAttribute('y')), w = Number(node.getAttribute('width')), h = Number(node.getAttribute('height'));
        const scale = Math.min(w / png.naturalWidth, h / png.naturalHeight);
        const sx = 80, sy = png.naturalHeight / 2;
        const expectedCanvas = window.document.createElement('canvas'); expectedCanvas.width = png.naturalWidth; expectedCanvas.height = png.naturalHeight;
        const expectedContext = expectedCanvas.getContext('2d')!; expectedContext.drawImage(png, 0, 0);
        const expected = [...expectedContext.getImageData(sx, sy, 1, 1).data];
        const px = (x + (w - png.naturalWidth * scale) / 2 + sx * scale - vx) * canvas.width / vw;
        const py = (y + (h - png.naturalHeight * scale) / 2 + sy * scale - vy) * canvas.height / vh;
        samples.push({ id: node.getAttribute('data-loom-image'), actual: [...context.getImageData(px, py, 1, 1).data], expected });
      }
      return { width: canvas.width, height: canvas.height, samples };
    } finally { URL.revokeObjectURL(url); }
  }, svg);
  expect(offline.width).toBeGreaterThan(0); expect(offline.height).toBeGreaterThan(0);
  for (const sample of offline.samples) for (const [index, value] of sample.actual.entries()) expect(Math.abs(value - sample.expected[index]!)).toBeLessThanOrEqual(2);
  await testInfo.attach('flow-reader-export', { path: svgPath, contentType: 'image/svg+xml' });
  await testInfo.attach('flow-reader-export-images', { body: JSON.stringify({ embedded: exportedImages.length, hashes: expectedPngHashes, offline }), contentType: 'application/json' });
  await reader.locator('[data-loom-open]').click();
  const preview = page.locator('[data-testid="artifact-preview-frame"][data-od-active="true"][title="orders.html"]');
  await expect(preview).toHaveAttribute('src', /od-state=state-0/u);
  await expect(preview.contentFrame().getByRole('heading', { name: 'Orders / state-0' })).toBeVisible();
  await expect(page.getByTestId('prototype-state-viewport').filter({ visible: true })).toHaveText('960 × 640');
  expect(layoutWrites).toEqual([]);
});

function statusHtml(title: string) {
  return `<!doctype html><html><head><title>${title}</title><style>body{margin:0;padding:72px;background:#edf3f8;color:#24334e;font:18px Arial}h1{font-size:52px}p{line-height:1.7}</style></head><body><h1>${title}</h1><p>Every order is confirmed and the workspace is ready.</p></body></html>`;
}

async function writeHtml(page: Page, projectId: string, name: string, content: string) {
  const response = await page.request.post(`/api/projects/${projectId}/files`, { data: { name, content, artifactManifest: { version: 1, kind: 'html', title: name, entry: name, renderer: 'html', exports: ['html'] } } });
  expect(response.ok(), await response.text()).toBeTruthy();
}
function prototypeHtml() {
  return `<!doctype html><html><head><meta charset="utf-8"><style>*{box-sizing:border-box}body{margin:0;background:#f4f3ef;color:#292924;font:14px Arial,sans-serif}aside{position:absolute;width:170px;height:100%;background:#252b25;color:#ecf1e8;padding:28px 20px}aside strong{font-size:20px}aside p{margin-top:32px;opacity:.7}main{margin-left:170px;padding:35px}small{letter-spacing:2px;color:#74766c}h1{font-size:30px;font-weight:500;margin:14px 0 30px}.cards{display:flex;gap:14px}.card{background:white;border:1px solid #dddcd4;padding:20px;flex:1;border-radius:8px}.card b{display:block;font-size:30px;margin-top:12px}table{width:100%;margin-top:26px;background:white;border-collapse:collapse}td,th{text-align:left;padding:15px;border-bottom:1px solid #e5e4dc}th{font-size:11px;color:#70766b}.tag{color:#496347;background:#edf3e8;padding:5px 8px;border-radius:4px}</style></head><body><aside><strong>Acme Studio</strong><p>Overview</p><p>Orders</p><p>Customers</p><p>Settings</p></aside><main><small>WORKSPACE / ORDERS</small><h1 id="state">Orders</h1><div class="cards"><section class="card">Total orders<b>248</b></section><section class="card">In progress<b>36</b></section><section class="card">Completed<b>212</b></section></div><table><thead><tr><th>ORDER</th><th>CUSTOMER</th><th>STATUS</th><th>TOTAL</th></tr></thead><tbody>${Array.from({ length: 5 }, (_, index) => `<tr><td>#LOOM-10${index}</td><td>Studio ${index + 1}</td><td><span class="tag">Confirmed</span></td><td>$${120 + index * 25}.00</td></tr>`).join('')}</tbody></table></main><script>document.getElementById('state').textContent = 'Orders / ' + (new URLSearchParams(location.search).get('od-state') || 'default');</script></body></html>`;
}
