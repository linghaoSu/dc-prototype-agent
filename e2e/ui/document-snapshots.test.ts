// D1a/D1b: real Hub/API/Chromium document embeds, author navigation and explicit Frozen capture.
// Expiry/renew/remint use the separate component clock seam, not a shortened
// product TTL. Only the external OAuth provider is synthetic in this workflow.
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { normalizePrototypeStateReference, parseSpecSnapshotLock, specSnapshotLockPath, type ProjectTabsState, type SpecSnapshotStatusResponse, type SpecSnapshotSyncResponse, type ProjectFileHistoryResponse, type WorkspaceDirectoryResponse } from '@open-design/contracts';
import { startFakeGitLab } from '@/collab-hub-core/fake-gitlab';
import { signInThroughNativeGitLab, startNativeGitLabRuntime } from '@/playwright/native-gitlab-runtime';
import { clusterTest as test, expect } from '@/playwright/suite';
import { T } from '@/timeouts';

test.describe.configure({ timeout: T.xlong * 8 });

const docName = 'spec.html';
const ids = ['orders-state', 'overview-default'];
const activeFrame = '[data-testid="artifact-preview-frame"][data-od-active="true"][title="spec.html"]';
const hash = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
const ordersPage = (title: string) => `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="site.css"></head><body><h1>${title}</h1><section id="drawer" data-od-state="drawer-open" hidden><h2>审批抽屉</h2><p>待审批订单</p></section><script>if(new URLSearchParams(location.search).get('od-state')==='drawer-open')document.getElementById('drawer').hidden=false;</script></body></html>`;
const overviewPage = '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="site.css"></head><body><h1>概览 A</h1><p>总览页面</p></body></html>';
const docHtml = `<!doctype html><html><head><meta charset="utf-8"><title>订单说明</title><style>body{margin:0;padding:24px;font:16px sans-serif;background:#fafafa;color:#222}figure{margin:20px 0}figcaption{padding:8px 0}h1{font-size:26px}</style></head><body><h1>订单说明</h1><figure data-od-snapshot="orders-state" data-src="orders.html" data-state="drawer-open" data-viewport="960x640"><figcaption>订单审批抽屉</figcaption></figure><figure data-od-snapshot="overview-default" data-src="overview.html" data-viewport="960x640"><figcaption>概览页面</figcaption></figure></body></html>`;
const style = (color: string) => `html{height:100%}body{margin:0;padding:32px;box-sizing:border-box;min-height:640px;font:24px sans-serif;background:${color};color:#172134}#drawer{margin-top:24px;padding:24px;border:4px solid #375fba;background:white}h1{margin:0 0 24px}`;

test('[P1] document Frozen → Live follows prototype edits → selected explicit sync persists across reload', async ({ browser }, testInfo) => {
  const providerRoot = testInfo.outputPath('external-gitlab');
  await mkdir(providerRoot, { recursive: true });
  let oauthUser = 4501;
  const provider = await startFakeGitLab({ root: join(providerRoot, 'repos'), validTokens: () => null,
    oauth: { users: [{ memberId: 'mem-u', userId: 4501, username: 'ursula', name: 'Ursula', email: 'ursula@example.test', scope: 'api read_user write_repository openid profile email' }, { memberId: 'mem-v', userId: 4502, username: 'vera', name: 'Vera', email: 'vera@example.test', scope: 'api read_user write_repository openid profile email' }], browserUser: () => oauthUser },
  });
  let native: Awaited<ReturnType<typeof startNativeGitLabRuntime>> | undefined;
  let succeeded = false;
  try {
    native = await startNativeGitLabRuntime(browser, testInfo, provider.url, { locale: 'zh-CN' });
    const { page } = native;
    await signInThroughNativeGitLab(page, testInfo, 4501);
    const directoryResponse = await page.request.get('/api/workspace/directory');
    expect(directoryResponse.status(), await directoryResponse.text()).toBe(200);
    const directory = await directoryResponse.json() as WorkspaceDirectoryResponse;
    const source = directory.items.find((item) => item.workspaceId === 'u4501');
    if (!source) throw new Error('The expected Hub user must have a fresh personal workspace');
    expect(source.workspaceType).toBe('personal');
    const headers = { origin: new URL(native.webUrl).origin, 'x-od-workspace-id': source.workspaceId, 'x-od-workspace-member-id': source.workspaceMemberId };
    const projectId = `document-snapshots-${Date.now()}`;
    const create = await page.request.post('/api/projects', { headers, data: { id: projectId, name: '订单说明验收', skillId: null, designSystemId: null, metadata: { kind: 'prototype' } } });
    expect(create.status(), await create.text()).toBe(200);
    const save = async (name: string, content: string) => {
      const response = await page.request.post(`/api/projects/${projectId}/files`, { headers, data: { name, content } });
      expect(response.status(), await response.text()).toBe(200);
    };
    const readRaw = async (name: string) => {
      const path = name.split('/').map(encodeURIComponent).join('/');
      const response = await page.request.get(`/api/projects/${projectId}/raw/${path}`, { headers });
      expect(response.status(), `project raw read ${name} returned ${response.status()}`).toBe(200);
      return response.body();
    };
    const status = async () => {
      const response = await page.request.get(`/api/projects/${projectId}/spec-snapshots`, { headers, params: { doc: docName } });
      expect(response.status(), await response.text()).toBe(200);
      return response.json() as Promise<SpecSnapshotStatusResponse>;
    };
    const readLock = async () => {
      const lock = parseSpecSnapshotLock((await readRaw(specSnapshotLockPath(docName))).toString('utf8'), docName);
      if (!lock) throw new Error('The real capture must persist a valid official snapshot lock');
      expect(lock.entries).toHaveLength(2);
      return lock;
    };
    const checkpoint = (phase: string, facts: unknown) => writeFile(testInfo.outputPath(`document-${phase}.json`), JSON.stringify({ phase, projectId, workspaceId: source.workspaceId, workspaceMemberId: source.workspaceMemberId, nativeHub: true, externalOAuth: 'fixture', productApiRoutesMocked: false, ...{ facts } }, null, 2));
    await save('orders.html', ordersPage('订单 A'));
    await save('overview.html', overviewPage);
    await save('site.css', style('rgb(226, 240, 255)'));
    await save(docName, docHtml);
    const missing = await status();
    expect(missing.captureAvailable).toBe(true);
    expect(missing.rows.map((row) => row.ref.id).sort()).toEqual([...ids].sort());
    expect(missing.rows.map((row) => row.status)).toEqual(['missing', 'missing']);
    const initialSyncResponse = await page.request.post(`/api/projects/${projectId}/spec-snapshots/sync`, { headers, data: { doc: docName, ids } });
    expect(initialSyncResponse.status(), await initialSyncResponse.text()).toBe(200);
    const initialSync = await initialSyncResponse.json() as SpecSnapshotSyncResponse;
    expect(initialSync.captured.sort()).toEqual([...ids].sort());
    expect(initialSync.failed).toEqual([]);
    expect(initialSync.rows.map((row) => row.status)).toEqual(['fresh', 'fresh']);
    const firstLock = await readLock();
    const frozenImages = new Map<string, { path: string; sha256: string }>();
    for (const entry of firstLock.entries) {
      const bytes = await readRaw(entry.image);
      expect(bytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
      expect(bytes.readUInt32BE(16)).toBe(1920);
      expect(bytes.readUInt32BE(20)).toBe(1280);
      frozenImages.set(entry.id, { path: entry.image, sha256: hash(bytes) });
      await writeFile(testInfo.outputPath(`document-initial-${entry.id}.png`), bytes);
    }
    const firstDoc = await readRaw(docName);
    await checkpoint('initial-capture', { status: initialSync, lock: firstLock, docSha256: hash(firstDoc), pngs: Object.fromEntries(frozenImages) });

    const navigationRequests: Array<{ method: string; operation: 'flow-read' | 'write' }> = [];
    const tabWrites: Array<{ at: number; state: unknown; workspaceId: string | null; workspaceMemberId: string | null }> = [];
    const readTabs = async () => {
      const response = await page.request.get(`/api/projects/${projectId}/tabs`, { headers });
      expect(response.status(), await response.text()).toBe(200);
      return response.json() as Promise<ProjectTabsState>;
    };
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (request.method() === 'PUT' && path === `/api/projects/${projectId}/tabs`) tabWrites.push({ at: Date.now(), state: request.postDataJSON(), workspaceId: request.headers()['x-od-workspace-id'] ?? null, workspaceMemberId: request.headers()['x-od-workspace-member-id'] ?? null });
      if (request.method() === 'GET' && path === `/api/projects/${projectId}/flow`) navigationRequests.push({ method: 'GET', operation: 'flow-read' });
      if (['POST', 'PUT', 'DELETE'].includes(request.method()) && new RegExp(`^/api/projects/${projectId}/(?:flow/(?:edges|sync|layout)|spec-snapshots/sync|files)$`).test(path)) navigationRequests.push({ method: request.method(), operation: 'write' });
    });
    const snapshotResourceReads: Array<{ at: number; phase: 'request' | 'response'; resourcePath: string; status?: number }> = [];
    const snapshotResourcePath = (href: string) => {
      const path = new URL(href).pathname;
      const prefix = `/api/projects/${projectId}/`;
      if (path === `${prefix}spec-snapshots`) return 'spec-snapshots';
      if (!path.startsWith(prefix)) return null;
      const resource = path.slice(prefix.length).replace(/^preview\/[^/]+\//u, '').replace(/^raw\//u, '');
      return resource.startsWith('od-snapshots/') ? resource : null;
    };
    page.on('request', (request) => {
      const resourcePath = snapshotResourcePath(request.url());
      if (request.method() === 'GET' && resourcePath) snapshotResourceReads.push({ at: Date.now(), phase: 'request', resourcePath });
    });
    page.on('response', (response) => {
      const resourcePath = snapshotResourcePath(response.url());
      if (response.request().method() === 'GET' && resourcePath) snapshotResourceReads.push({ at: Date.now(), phase: 'response', resourcePath, status: response.status() });
    });
    let documentOpenSequence = 0;
    const openDoc = async () => {
      const sequence = ++documentOpenSequence;
      await checkpoint(`open-${sequence}-before`, { route: page.url(), daemonTabs: await readTabs(), tabWrites });
      try {
        const designFilesTab = page.getByRole('tab', { name: '设计文件', exact: true });
        await designFilesTab.click({ timeout: T.long });
        await expect(designFilesTab).toHaveAttribute('aria-selected', 'true', { timeout: T.long });
        await page.getByTestId(`design-file-row-${docName}`).locator('.df-row-name-btn').click({ timeout: T.long });
        await expect(page.locator(activeFrame)).toHaveCount(1, { timeout: T.long });
        await expect(page.frameLocator(activeFrame).getByRole('heading', { name: '订单说明', exact: true })).toBeVisible({ timeout: T.long });
        await expect(page.getByTestId('spec-snapshot-bar')).toBeVisible();
      } finally {
        const selectedTabs = await page.evaluate(() => Array.from(document.querySelectorAll('[role="tab"][aria-selected="true"]')).map(tab => tab.textContent));
        await checkpoint(`open-${sequence}-after`, { route: page.url(), selectedTabs, daemonTabs: await readTabs(), tabWrites });
      }
    };
    await page.goto(`/projects/${projectId}`);
    await openDoc();
    const documentFrame = page.frameLocator(activeFrame);
    const ordersIframe = documentFrame.locator('[data-od-snapshot="orders-state"] iframe');
    const overviewIframe = documentFrame.locator('[data-od-snapshot="overview-default"] iframe');
    const orders = documentFrame.frameLocator('[data-od-snapshot="orders-state"] iframe');
    const overview = documentFrame.frameLocator('[data-od-snapshot="overview-default"] iframe');
    const selectMode = async (mode: 'live' | 'frozen') => {
      const radio = page.getByTestId('spec-snapshot-bar').getByRole('radio', { name: mode === 'live' ? '实时' : '定格', exact: true });
      await radio.click();
      await expect(radio).toHaveAttribute('aria-checked', 'true');
    };
    let frozenReadySequence = 0;
    const assertFrozenVisible = async (lock = firstLock) => {
      const sequence = ++frozenReadySequence;
      const images: Record<string, unknown> = {};
      let ready = false;
      try {
        await expect(page.getByTestId('spec-snapshot-bar').getByRole('radio', { name: '定格', exact: true })).toHaveAttribute('aria-checked', 'true');
        await expect(page.locator(activeFrame)).toHaveCount(1, { timeout: T.long });
        await expect(documentFrame.locator('[data-od-snapshot] iframe')).toHaveCount(0);
        for (const id of ids) {
          const entry = lock.entries.find((candidate) => candidate.id === id);
          if (!entry) throw new Error(`The expected Frozen lock has no entry for ${id}`);
          const image = documentFrame.locator(`[data-od-snapshot="${id}"] img[data-od-snapshot-img]`);
          // Sync rewrites the document and reloads its preview. Read and scroll
          // one current DOM node atomically after its full image identity matches.
          await expect.poll(async () => {
            const current = await image.evaluateAll((elements, input) => {
              const node = elements.length === 1 ? elements[0] : null;
              if (!(node instanceof HTMLImageElement)) return null;
              const path = new URL(node.currentSrc || node.src, node.ownerDocument.baseURI).pathname;
              const prefix = `/api/projects/${input.projectId}/`;
              const resource = path.startsWith(prefix)
                ? path.slice(prefix.length).replace(/^preview\/[^/]+\//u, '').replace(/^raw\//u, '') : null;
              const resourcePath = resource?.startsWith('od-snapshots/') ? resource : null;
              if (resourcePath === input.image && node.isConnected) node.scrollIntoView({ block: 'center' });
              const bounds = node.getBoundingClientRect();
              return { resourcePath, connected: node.isConnected, complete: node.complete,
                naturalWidth: node.naturalWidth, naturalHeight: node.naturalHeight, width: bounds.width, height: bounds.height };
            }, { projectId, image: entry.image });
            images[id] = current;
            return current?.resourcePath === entry.image && current.connected && current.complete
              && current.naturalWidth === 1920 && current.naturalHeight === 1280 && current.width > 0 && current.height > 0;
          }, { timeout: T.long }).toBe(true);
          await expect(image).toBeVisible();
        }
        await expect(documentFrame.locator('[data-od-snapshot] iframe')).toHaveCount(0);
        await expect(page.getByTestId('spec-snapshot-bar').getByRole('alert')).toHaveCount(0);
        ready = true;
      } finally {
        // Preserve the UI and network evidence before outer cleanup closes GitLab.
        await checkpoint(`frozen-ready-${sequence}`, { at: Date.now(), ready, expectedImages: lock.entries.map(({ id, image }) => ({ id, image })), images, snapshotResourceReads });
        if (!ready) await page.screenshot({ path: testInfo.outputPath(`document-frozen-ready-${sequence}-failed.png`) });
      }
    };
    await selectMode('frozen');
    await assertFrozenVisible();
    await page.screenshot({ path: testInfo.outputPath('document-frozen.png') });
    await selectMode('live');
    await ordersIframe.scrollIntoViewIfNeeded();
    await expect(orders.getByRole('heading', { name: '订单 A', exact: true })).toBeVisible({ timeout: T.long });
    await expect(orders.getByRole('heading', { name: '审批抽屉', exact: true })).toBeVisible();
    await expect(ordersIframe).toHaveCSS('width', '960px');
    await expect(ordersIframe).toHaveCSS('height', '640px');
    const ordersViewport = await orders.locator('html').evaluate((node) => ({ width: node.ownerDocument.defaultView?.innerWidth, height: node.ownerDocument.defaultView?.innerHeight }));
    expect(ordersViewport).toEqual({ width: 960, height: 640 });
    await overviewIframe.scrollIntoViewIfNeeded();
    await expect(overview.getByRole('heading', { name: '概览 A', exact: true })).toBeVisible({ timeout: T.long });
    const base = await documentFrame.locator('base[data-od-project-preview-base]').getAttribute('href');
    if (!base) throw new Error('The active spec document needs the formal managed preview base');
    const baseUrl = new URL(base);
    expect(baseUrl.origin).toBe(new URL(native.webUrl).origin);
    expect(baseUrl.pathname.startsWith(`/api/projects/${projectId}/preview/`)).toBe(true);
    const liveWitness = [];
    for (const [id, frame] of [['orders-state', ordersIframe], ['overview-default', overviewIframe]] as const) {
      const src = await frame.getAttribute('src');
      if (!src) throw new Error('The actual nested Live iframe needs a scoped URL');
      const url = new URL(src);
      expect(url.origin === baseUrl.origin && url.pathname.startsWith(baseUrl.pathname)).toBe(true);
      liveWitness.push({ id, state: url.searchParams.get('od-state'), sameFormalScopeAsDocument: true, width: await frame.evaluate((node) => node.style.width), height: await frame.evaluate((node) => node.style.height) });
    }
    expect(liveWitness[0]?.state).toBe('drawer-open');
    await checkpoint('live', { liveWitness, ordersViewport, naturalOneHourExpiryObserved: false });
    await ordersIframe.scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath('document-live.png') });

    // Reuse this same real document/capture setup for the cross-layer D1b
    // boundary. Narrow component tests own canceled settlement and late actors.
    const navigateFigure = async (mode: 'live' | 'frozen', persist: boolean) => {
      await selectMode(mode);
      const start = navigationRequests.length;
      const responsePending = page.waitForResponse(response => response.request().method() === 'GET' && new URL(response.url()).pathname === `/api/projects/${projectId}/flow`, { timeout: T.long });
      void responsePending.catch(() => {});
      if (mode === 'live') await documentFrame.locator('[data-od-snapshot="orders-state"]').getByRole('button', { name: '打开当前原型', exact: true }).click();
      else await documentFrame.locator('[data-od-snapshot="orders-state"] img[data-od-snapshot-img]').click();
      const response = await responsePending;
      expect(response.status()).toBe(200);
      const prototypeFrame = page.locator('[data-testid="artifact-preview-frame"][data-od-active="true"][title="orders.html"]');
      await expect(prototypeFrame).toHaveCount(1, { timeout: T.long });
      const prototype = page.frameLocator('[data-testid="artifact-preview-frame"][data-od-active="true"][title="orders.html"]');
      await expect(prototype.getByRole('heading', { name: '审批抽屉', exact: true })).toBeVisible({ timeout: T.long });
      await expect.poll(async () => {
        return prototypeFrame.evaluate((node, expected) => {
          if (!(node instanceof HTMLIFrameElement) || node.dataset.odRenderMode !== 'url-load'
            || node.hasAttribute('srcdoc')) return false;
          try {
            const url = new URL(node.src);
            return url.origin === expected.origin && url.pathname === expected.path
              && url.searchParams.get('od-state') === 'drawer-open';
          } catch { return false; }
        }, { origin: new URL(native!.webUrl).origin, path: `/api/projects/${projectId}/raw/orders.html` });
      }, { timeout: T.long, message: 'the same active named-state iframe must settle on the actual authorized raw transport and exact state' }).toBe(true);
      const address = new URL(await prototypeFrame.evaluate(node => (node as HTMLIFrameElement).src));
      expect(address.searchParams.get('od-state')).toBe('drawer-open');
      await expect(page.getByTestId('prototype-state-viewport').filter({ visible: true })).toHaveText('960 × 640');
      expect(await prototype.locator('html').evaluate(node => ({ width: node.ownerDocument.defaultView?.innerWidth, height: node.ownerDocument.defaultView?.innerHeight }))).toEqual({ width: 960, height: 640 });
      const docTab = page.getByRole('tab', { name: /^spec\.html/u });
      await expect(docTab).toBeVisible();
      expect(navigationRequests.slice(start)).toEqual([{ method: 'GET', operation: 'flow-read' }]);
      if (persist) {
        const cache = await page.evaluate(id => Object.fromEntries(Object.entries(localStorage).filter(([key]) => key.startsWith(`open-design:project-tabs:v2:${id}`)).map(([key, value]) => [key, JSON.parse(value)])), projectId);
        await checkpoint('navigation-reload-before', { route: page.url(), daemonTabs: await readTabs(), cache, tabWrites });
        await page.reload();
        await expect(prototypeFrame).toHaveCount(1, { timeout: T.long });
        await expect(prototype.getByRole('heading', { name: '审批抽屉', exact: true })).toBeVisible({ timeout: T.long });
        await expect(page.getByTestId('prototype-state-viewport').filter({ visible: true })).toHaveText('960 × 640');
        await expect(docTab).toBeVisible();
        const restoredTabs = await readTabs();
        expect(restoredTabs.tabs).toEqual(expect.arrayContaining([docName, 'orders.html']));
        expect(restoredTabs.active).toBe('orders.html');
        expect(restoredTabs.prototypeStates).toContainEqual(normalizePrototypeStateReference({ file: 'orders.html', state: 'drawer-open', viewport: { width: 960, height: 640 } }));
        await checkpoint('navigation-reload-after', { route: page.url(), daemonTabs: restoredTabs, tabWrites });
      }
      await page.screenshot({ path: testInfo.outputPath(`document-navigation-${mode}.png`) });
      await docTab.click();
      await expect(documentFrame.getByRole('heading', { name: '订单说明', exact: true })).toBeVisible({ timeout: T.long });
      expect(hash(await readRaw(docName))).toBe(hash(firstDoc));
      expect(await readLock()).toEqual(firstLock);
      for (const image of frozenImages.values()) expect(hash(await readRaw(image.path))).toBe(image.sha256);
      expect(navigationRequests.slice(start).filter(request => request.operation === 'write')).toEqual([]);
      await checkpoint(`navigation-${mode}`, { exactNamedTuple: true, state: 'drawer-open', viewport: { width: 960, height: 640 }, documentTabRetained: true, returnedToDocument: true, reloadPersisted: persist, flowGetsForGesture: 1, writes: 0, documentLockAndPngBytesUnchanged: true });
    };
    await navigateFigure('live', false);
    await navigateFigure('frozen', true);
    await selectMode('live');

    const syncRequests: Array<{ doc?: unknown; ids?: unknown }> = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === `/api/projects/${projectId}/spec-snapshots/sync`) syncRequests.push(request.postDataJSON() as { doc?: unknown; ids?: unknown });
    });
    await save('orders.html', ordersPage('订单 B'));
    await save('site.css', style('rgb(255, 240, 210)'));
    await ordersIframe.scrollIntoViewIfNeeded();
    await expect(orders.getByRole('heading', { name: '订单 B', exact: true })).toBeVisible({ timeout: T.long });
    await expect(orders.locator('body')).toHaveCSS('background-color', 'rgb(255, 240, 210)', { timeout: T.long });
    await expect(orders.getByRole('heading', { name: '审批抽屉', exact: true })).toBeVisible();
    await expect.poll(async () => (await status()).rows.map((row) => row.status), { timeout: T.long }).toEqual(['stale', 'stale']);
    expect(hash(await readRaw(docName))).toBe(hash(firstDoc));
    expect(await readLock()).toEqual(firstLock);
    for (const image of frozenImages.values()) expect(hash(await readRaw(image.path))).toBe(image.sha256);
    expect(syncRequests).toEqual([]);
    await checkpoint('live-updated', { htmlAndCssObservedInRealNestedFrame: true, frozenBytesUnchanged: true, automaticSyncRequests: syncRequests.length });
    await page.screenshot({ path: testInfo.outputPath('document-live-updated.png') });

    await selectMode('frozen');
    await assertFrozenVisible();
    await page.getByTestId('spec-snapshot-review').click();
    const review = page.getByTestId('spec-snapshot-bar');
    await expect(review.getByRole('checkbox', { name: /orders-state/u })).toBeChecked();
    await review.getByRole('checkbox', { name: /overview-default/u }).uncheck();
    const syncedResponse = page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === `/api/projects/${projectId}/spec-snapshots/sync`, { timeout: T.long });
    await page.getByTestId('spec-snapshot-sync').click();
    const response = await syncedResponse;
    expect(response.status(), await response.text()).toBe(200);
    expect(response.request().headers()['x-od-workspace-id']).toBe(source.workspaceId);
    expect(response.request().headers()['x-od-workspace-member-id']).toBe(source.workspaceMemberId);
    expect(response.request().postDataJSON()).toEqual({ doc: docName, ids: ['orders-state'] });
    const selectedSync = await response.json() as SpecSnapshotSyncResponse;
    expect(selectedSync.captured).toEqual(['orders-state']);
    expect(selectedSync.failed).toEqual([]);
    const nextLock = await readLock();
    expect(nextLock.entries.find((entry) => entry.id === 'overview-default')).toEqual(firstLock.entries.find((entry) => entry.id === 'overview-default'));
    const nextOrders = nextLock.entries.find((entry) => entry.id === 'orders-state');
    if (!nextOrders) throw new Error('Selected sync must retain the orders lock entry');
    expect(nextOrders.sourceHash).not.toBe(firstLock.entries.find((entry) => entry.id === 'orders-state')?.sourceHash);
    const selectedImage = await readRaw(nextOrders.image);
    expect(hash(selectedImage)).not.toBe(frozenImages.get('orders-state')?.sha256);
    expect(hash(await readRaw(frozenImages.get('overview-default')!.path))).toBe(frozenImages.get('overview-default')?.sha256);
    expect(syncRequests).toEqual([{ doc: docName, ids: ['orders-state'] }]);
    await writeFile(testInfo.outputPath('document-selected-orders-state.png'), selectedImage);
    await assertFrozenVisible(nextLock);
    await page.screenshot({ path: testInfo.outputPath('document-selected-sync.png') });
    await checkpoint('selected-sync', { status: selectedSync, lock: nextLock, ordersPngSha256: hash(selectedImage), overviewPngSha256: frozenImages.get('overview-default')?.sha256, explicitSyncRequests: syncRequests });

    await page.reload();
    await openDoc();
    await selectMode('frozen');
    await assertFrozenVisible(nextLock);
    expect(await readLock()).toEqual(nextLock);
    expect(hash(await readRaw(nextOrders.image))).toBe(hash(selectedImage));
    expect(hash(await readRaw(frozenImages.get('overview-default')!.path))).toBe(frozenImages.get('overview-default')?.sha256);
    expect(syncRequests).toEqual([{ doc: docName, ids: ['orders-state'] }]);
    await page.screenshot({ path: testInfo.outputPath('document-reloaded-frozen.png') });
    await checkpoint('reloaded', { persistedSelectedCapture: true, otherCaptureUnchanged: true, frozenModeSelectedExplicitly: true, automaticSyncRequests: syncRequests.length - 1, naturalOneHourExpiryObserved: false });
    // A genuine persisted version is a read-only author boundary. Its saved
    // document may render, but it must not acquire current-state controls.
    let pinnedVersion: string | undefined;
    await expect.poll(async () => {
      const response = await page.request.get(`/api/projects/${projectId}/files/${docName}/history`, { headers });
      expect(response.status()).toBe(200);
      const history = await response.json() as ProjectFileHistoryResponse;
      pinnedVersion = history.versions[0]?.versionId;
      return Boolean(pinnedVersion);
    }, { timeout: T.long }).toBe(true);
    const pinnedFileResponse = await page.request.get(`/api/projects/${projectId}/history/${pinnedVersion}/file?path=${encodeURIComponent(docName)}`, { headers });
    expect(pinnedFileResponse.status(), await pinnedFileResponse.text()).toBe(200);
    const pinnedFile = await pinnedFileResponse.text();
    expect(hash(pinnedFile)).toBe(hash(docHtml));
    const pinnedRawPath = `/api/projects/${projectId}/history/${pinnedVersion}/raw/${docName}`;
    const pinnedRawReplies: Array<{ path: string; method: string; status: number }> = [];
    page.on('response', (response) => {
      const path = new URL(response.url()).pathname;
      if (path === pinnedRawPath) pinnedRawReplies.push({ path, method: response.request().method(), status: response.status() });
    });
    await page.goto(`/projects/${projectId}/files/${docName}?version=${pinnedVersion}`);
    const pinnedHost = page.getByTestId('retained-version-viewer');
    await expect(pinnedHost).toBeVisible({ timeout: T.long });
    const pinnedFrame = pinnedHost.getByTestId('project-version-frame');
    const pinnedDocument = pinnedHost.frameLocator('[data-testid="project-version-frame"]');
    try {
      await expect(pinnedFrame).toHaveCount(1, { timeout: T.long });
      await expect(pinnedFrame).toBeVisible({ timeout: T.long });
      const bounds = await pinnedFrame.boundingBox();
      expect(bounds?.width).toBeGreaterThan(0);
      expect(bounds?.height).toBeGreaterThan(0);
      await expect(pinnedDocument.getByRole('heading', { name: '订单说明', exact: true })).toBeVisible({ timeout: T.long });
      expect(pinnedRawReplies).toContainEqual({ path: pinnedRawPath, method: 'GET', status: 200 });
    } finally {
      const frames = await pinnedFrame.evaluateAll((elements) => elements.map((element) => {
        const frame = element as HTMLIFrameElement;
        const viewer = frame.closest('[data-testid="project-version-viewer"]');
        const wrap = frame.parentElement;
        const bounds = frame.getBoundingClientRect();
        return {
          testId: frame.dataset.testid, title: frame.title, src: frame.getAttribute('src'), sandbox: frame.getAttribute('sandbox'),
          bounds: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height },
          viewerGridRows: viewer ? getComputedStyle(viewer).gridTemplateRows : null,
          wrapHeight: wrap?.getBoundingClientRect().height ?? null,
        };
      }));
      await checkpoint('navigation-history-frame', { version: pinnedVersion, fileContentSha256: hash(pinnedFile), pinnedRawReplies, frames });
    }
    await expect(pinnedDocument.locator('[data-od-spec-open]')).toHaveCount(0);
    const beforePinnedClick = navigationRequests.length;
    await pinnedDocument.locator('[data-od-snapshot="orders-state"] figcaption').click();
    await expect(pinnedHost).toBeVisible();
    expect(navigationRequests.slice(beforePinnedClick)).toEqual([]);
    expect(await readLock()).toEqual(nextLock);
    await page.screenshot({ path: testInfo.outputPath('document-navigation-history-disabled.png') });
    await checkpoint('navigation-history-disabled', { genuineVersion: true, authorControlsAbsent: true, clickedFigureDidNotReadFlowOrOpenCurrentState: true, frozenLockUnchanged: true });

    // Change the real OAuth actor, then prove Alice's workspace headers cannot
    // borrow her current-document authority. No product route is intercepted.
    oauthUser = 4502;
    const logout = await page.request.post('/api/auth/logout', { headers: { origin: new URL(native.webUrl).origin } });
    expect(logout.ok()).toBe(true);
    await signInThroughNativeGitLab(page, testInfo, 4502);
    const foreignFlow = await page.request.get(`/api/projects/${projectId}/flow`, { headers });
    expect(foreignFlow.status()).toBe(403);
    await page.goto(`/projects/${projectId}`);
    await expect(page.locator('[data-testid="artifact-preview-frame"][data-od-active="true"]')).toHaveCount(0);
    await checkpoint('navigation-foreign-denied', { verifiedOtherActor: true, foreignWorkspaceFlowStatus: foreignFlow.status(), activeAuthorPreviewAbsent: true, productRoutesMocked: false });
    succeeded = true;
  } finally {
    const closed = await Promise.allSettled([native?.close(!succeeded), provider.close()]);
    const failure = closed.find((result) => result.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
  }
});
