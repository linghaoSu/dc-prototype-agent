// H4 slice C — the requirement-spec side panel in the document viewer:
// a page edit makes sections outdated (⚠ appears in the sidebar), ticking and
// "Update selected" posts the sections request with the report fingerprint.
// The run-end half (badge disappears once the regeneration run merges) needs
// slice B's POST /spec/update and is skipped until it lands (see the second
// test). Only the daemon's own file/flow/history/spec routes are used; the
// spec JSON is seeded on disk the way the merger writes it.
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import {
  FEATURE_OVERVIEW_SECTION_ID,
  PROJECT_DOCUMENT_PATH,
  PROJECT_SPEC_PATH,
  PROJECT_SPEC_VERSION,
  renderProjectSpecHtml,
  sectionFingerprint,
  sectionIdFor,
  specFingerprint,
  type AnySection,
  type ProjectFlowResponse,
  type ProjectSpec,
  type ProjectSpecUpdateRequest,
  type SectionEnvelope,
  type SectionKind,
} from '@open-design/contracts';
import { expect, test } from '@/playwright/suite';
import { applyStandardMocks } from '@/playwright/mock-factory';
import { T } from '@/timeouts';

test.describe.configure({ timeout: T.xlong * 2 });

const ORDER_PAGE = 'pages/order-list.html';
const APPROVE_PAGE = 'pages/approve.html';
const REPO_ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '../..');
const orderPage = (noteId: string) => `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>订单列表</title></head>
<body><main data-od-id="page" style="padding:40px;font:14px sans-serif">
  <select data-od-id="status-filter"><option>待审批</option></select>
  <aside data-od-id="detail-drawer">
    <textarea data-od-id="${noteId}" placeholder="审批意见"></textarea>
    <button data-od-id="agree-btn">同意</button>
  </aside>
  <a href="approve.html" data-od-id="go-approve">结果</a>
</main></body></html>`;
const approvePage = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>审批结果</title></head>
<body><main data-od-id="page"><h1 data-od-id="result-title">审批完成</h1><a data-od-id="back-link" href="order-list.html">返回列表</a></main></body></html>`;

function envelope<K extends SectionKind>(id: string, kind: K, body: SectionEnvelope<K>['body'], sourceRefs: SectionEnvelope<K>['sourceRefs']): SectionEnvelope<K> {
  const base = { id, kind, body, sourceRefs };
  return { ...base, generatedAt: '2026-11-02T08:10:00.000Z', generatedBy: { runId: 'run_seed', agentId: 'claude' }, fingerprint: sectionFingerprint(base as unknown as AnySection) };
}

function buildSpec(projectId: string, versionId: string, flow: ProjectFlowResponse): ProjectSpec {
  const node = (file: string) => flow.nodes.find((n) => n.file === file && n.state === null)!;
  const order = 'screen.order-list';
  const approve = 'screen.approve';
  const orderRef = (elementIds: string[]) => ({ file: ORDER_PAGE, versionId, fingerprint: 'seeded', elementIds });
  const approveRef = (elementIds: string[]) => ({ file: APPROVE_PAGE, versionId, fingerprint: 'seeded', elementIds });
  const spec: Omit<ProjectSpec, 'fingerprint'> = {
    version: PROJECT_SPEC_VERSION,
    projectId,
    updatedAt: '2026-11-02T08:10:00.000Z',
    meta: { title: '订单审批', summary: '运营在订单列表中筛选并审批待处理订单。', status: 'draft', lang: 'zh-CN', facts: [] },
    flow: envelope('flow.order-approval', 'flow', {
      flowSourceDigest: flow.sourceDigest,
      steps: [
        { n: 1, title: '进入订单列表', summary: '默认展示待审批订单。', nodeId: node(ORDER_PAGE).id, screenId: order },
        { n: 2, title: '查看结果', summary: '审批完成后看到结果页。', nodeId: node(APPROVE_PAGE).id, screenId: approve },
      ],
    }, [orderRef([]), approveRef([])]),
    overview: envelope(FEATURE_OVERVIEW_SECTION_ID, 'overview', { text: '审批功能让运营在一处完成筛选、查看与决策。' }, []),
    screens: [
      {
        id: order, title: '订单列表', file: ORDER_PAGE, nodeIds: [node(ORDER_PAGE).id],
        sections: {
          purpose: envelope(sectionIdFor(order, 'purpose'), 'purpose', { text: '集中处理待审批订单。', userGoal: '快速找到并审批订单' }, [orderRef([])]),
          annotations: envelope(sectionIdFor(order, 'annotations'), 'annotations', {
            // Same reference the regeneration trace writes, so the re-rendered
            // document keeps the Flow's snapshot evidence (and its digest) unchanged.
            snapshot: { id: 'order-list', src: ORDER_PAGE, state: null, selector: null, viewport: { width: 1280, height: 960 } },
            items: [
              { n: 1, elementId: 'status-filter', label: '状态筛选', note: '默认「待审批」。', anchor: 'present' },
              { n: 2, elementId: 'approve-note-input', label: '审批意见', note: '必填。', anchor: 'present' },
            ],
          }, [orderRef(['status-filter', 'approve-note-input'])]),
          fields: envelope(sectionIdFor(order, 'fields'), 'fields', {
            fields: [{ id: 'approve-note', label: '审批意见', source: 'user-input', required: true, elementId: 'approve-note-input' }],
          }, [orderRef(['approve-note-input'])]),
          rules: envelope(sectionIdFor(order, 'rules'), 'rules', {
            rules: [{ id: 'r1', text: '审批意见为空时不能同意。', kind: 'validation', elementIds: ['agree-btn'] }],
          }, [orderRef(['agree-btn'])]),
        },
      },
      {
        id: approve, title: '审批结果', file: APPROVE_PAGE, nodeIds: [node(APPROVE_PAGE).id],
        sections: {
          purpose: envelope(sectionIdFor(approve, 'purpose'), 'purpose', { text: '告知审批结果。', userGoal: '确认结果并返回' }, [approveRef([])]),
        },
      },
    ],
  };
  return { ...spec, fingerprint: specFingerprint(spec) };
}

async function history(page: Page, projectId: string): Promise<{ versions: Array<{ versionId: string }>; current: string | null }> {
  const response = await page.request.get(`/api/projects/${projectId}/history`);
  expect(response.ok(), await response.text()).toBeTruthy();
  return (await response.json()) as { versions: Array<{ versionId: string }>; current: string | null };
}

/** Writes through the file API and waits for the version the daemon records for it. */
async function saveAndRecord(page: Page, projectId: string, name: string, content: string): Promise<string> {
  const before = new Set((await history(page, projectId)).versions.map((v) => v.versionId));
  const response = await page.request.post(`/api/projects/${projectId}/files`, { data: { name, content } });
  expect(response.ok(), await response.text()).toBeTruthy();
  let fresh: string | undefined;
  await expect.poll(async () => {
    fresh = (await history(page, projectId)).versions.find((v) => !before.has(v.versionId))?.versionId;
    return fresh ?? null;
  }, { timeout: T.long }).not.toBeNull();
  return fresh!;
}

async function seedProject(page: Page, projectId: string, dataDir: string) {
  const created = await page.request.post('/api/projects', { data: { id: projectId, name: '需求说明验收', skillId: null, designSystemId: null, metadata: { kind: 'prototype' } } });
  expect(created.ok(), await created.text()).toBeTruthy();
  await saveAndRecord(page, projectId, ORDER_PAGE, orderPage('approve-note-input'));
  const versionId = await saveAndRecord(page, projectId, APPROVE_PAGE, approvePage);
  const readFlow = async () => {
    const response = await page.request.get(`/api/projects/${projectId}/flow`);
    expect(response.ok(), await response.text()).toBeTruthy();
    return (await response.json()) as ProjectFlowResponse;
  };
  const projectDir = join(dataDir, 'projects', projectId);
  await mkdir(join(projectDir, 'docs'), { recursive: true });
  // The document's snapshot figures are Flow evidence (declared edges), so the
  // Flow digest the spec records must be read with the document already on
  // disk: write a provisional rendering first, let the digest settle, then
  // write the spec and the final rendering (same figures, same digest).
  const provisional = buildSpec(projectId, versionId, await readFlow());
  await writeFile(join(projectDir, PROJECT_DOCUMENT_PATH), renderProjectSpecHtml({ spec: provisional, snapshotLock: null, diagrams: {}, lang: provisional.meta.lang }));
  let flow = await readFlow();
  await expect.poll(async () => {
    const next = await readFlow();
    const settled = next.sourceDigest === flow.sourceDigest;
    flow = next;
    return settled;
  }, { timeout: T.long, intervals: [500, 1000, 1500] }).toBe(true);
  expect(flow.nodes.some((n) => n.file === ORDER_PAGE)).toBe(true);
  const spec = buildSpec(projectId, versionId, flow);
  await writeFile(join(projectDir, PROJECT_SPEC_PATH), `${JSON.stringify(spec, null, 2)}\n`);
  await writeFile(join(projectDir, PROJECT_DOCUMENT_PATH), renderProjectSpecHtml({ spec, snapshotLock: null, diagrams: {}, lang: spec.meta.lang }));
  // The read-only route must see the seeded spec as fresh before the UI opens it.
  await expect.poll(async () => {
    const response = await page.request.get(`/api/projects/${projectId}/spec/outdated?refresh=1`);
    if (!response.ok()) return `HTTP ${response.status()}`;
    const report = (await response.json()) as { sections: Array<{ id: string; reasons: unknown[] }> };
    return JSON.stringify(report.sections.filter((row) => row.reasons.length > 0));
  }, { timeout: T.long }).toBe('[]');
  return spec;
}

test.beforeEach(async ({ page }) => {
  await applyStandardMocks(page);
});

test('[P1] requirement-spec panel: a page edit shows ⚠ on the affected sections and Update selected posts the ticked sections with the report fingerprint', async ({ page, toolsDev }) => {
  const projectId = `spec-panel-${Date.now()}`;
  await seedProject(page, projectId, toolsDev.dataDir);

  await page.goto(`/projects/${projectId}/files/docs/project.spec.html`, { waitUntil: 'domcontentloaded' });
  const panel = page.getByTestId('spec-sections-panel');
  await expect(panel).toBeVisible({ timeout: T.long });
  const summary = panel.getByTestId('spec-panel-summary');
  await expect(summary).not.toContainText(/过期|outdated/i, { timeout: T.long });
  await expect(panel.locator('[data-testid="spec-section-row"][data-status="outdated"]')).toHaveCount(0);
  await expect(page.getByTestId('spec-panel-toggle')).toHaveAttribute('data-outdated', '0');

  // Edit the order page: the annotated/field element is renamed and a version is recorded.
  await saveAndRecord(page, projectId, ORDER_PAGE, orderPage('note-input'));

  const outdatedRows = panel.locator('[data-testid="spec-section-row"][data-status="outdated"]');
  await expect.poll(async () => outdatedRows.count(), { timeout: T.long }).toBeGreaterThan(0);
  const fields = panel.locator('[data-testid="spec-section-row"][data-section-id="screen.order-list.fields"]');
  await expect(fields).toHaveAttribute('data-status', 'outdated');
  await expect(fields.getByTestId('spec-section-badge')).toHaveAttribute('data-status', 'outdated');
  await expect(fields.getByTestId('spec-section-reasons')).toContainText('approve-note-input');
  await expect(fields.locator('input[type="checkbox"]')).toBeChecked();
  // A section that only references the page (no element) goes outdated through
  // the recorded version (`history-changed`), not the element scan.
  const orderPurpose = panel.locator('[data-testid="spec-section-row"][data-section-id="screen.order-list.purpose"]');
  await expect(orderPurpose).toHaveAttribute('data-status', 'outdated', { timeout: T.long });
  await expect(orderPurpose.locator('input[type="checkbox"]')).toBeChecked();
  // The untouched approve screen stays fresh and unticked.
  const approvePurpose = panel.locator('[data-testid="spec-section-row"][data-section-id="screen.approve.purpose"]');
  await expect(approvePurpose).toHaveAttribute('data-status', 'fresh');
  await expect(approvePurpose.locator('input[type="checkbox"]')).not.toBeChecked();
  await expect(page.getByTestId('spec-panel-toggle')).not.toHaveAttribute('data-outdated', '0');

  const reportResponse = await page.request.get(`/api/projects/${projectId}/spec/outdated`);
  const report = (await reportResponse.json()) as { specFingerprint: string; sections: Array<{ id: string; reasons: unknown[] }> };
  const expectedIds = report.sections.filter((row) => row.reasons.length > 0).map((row) => row.id).sort();

  const updateRequest = page.waitForRequest((request) => request.method() === 'POST' && new URL(request.url()).pathname === `/api/projects/${projectId}/spec/update`, { timeout: T.long });
  await panel.getByTestId('spec-update-selected').click();
  const body = (await updateRequest).postDataJSON() as ProjectSpecUpdateRequest;
  expect(body.mode).toBe('sections');
  expect(body.baseFingerprint).toBe(report.specFingerprint);
  expect([...(body.sectionIds ?? [])].sort()).toEqual(expectedIds);
  expect(body.sectionIds).toContain('screen.order-list.fields');
  expect(body.sectionIds).not.toContain('screen.approve.purpose');
  // No agent is configured on this worker, so the daemon refuses the run and the panel says so rather than pretending.
  await expect(panel.getByTestId('spec-update-notice')).toBeVisible({ timeout: T.long });
});

/**
 * The run-end half: the regeneration run is a mock `opencode` (no PATH overlay —
 * the daemon's own `OPENCODE_BIN` override) replaying slice B's synthetic trace
 * `h4-spec-sections`, which writes a draft for the fields, annotations
 * and rules sections. Once the daemon merges it the ticked rows return to ✓
 * and no row stays ◌; the flow and purpose rows keep their own page-changed ⚠
 * because the user left them unticked.
 */
test('[P1] requirement-spec panel: after the regeneration run merges, the ticked sections lose their ⚠ and no section stays ◌', async ({ page, toolsDev }, testInfo) => {
  const projectId = `spec-run-${Date.now()}`;
  await seedProject(page, projectId, toolsDev.dataDir);
  // The daemon's default agent becomes the mock opencode replaying the trace.
  // The browser's own (mocked) config must not write it back: swallow the
  // page's app-config PUTs (page.request bypasses routes, so ours lands).
  await page.route('**/api/app-config', async (route) => {
    if (route.request().method() === 'PUT') { await route.fulfill({ status: 200, json: { ok: true } }); return; }
    await route.fallback();
  });
  // `agentCliEnv` only admits OPENCODE_BIN for opencode, so the trace knobs
  // ride in a wrapper script that sets them and execs the mock CLI.
  const wrapperDir = testInfo.outputPath('mock-opencode');
  await mkdir(wrapperDir, { recursive: true });
  const wrapper = join(wrapperDir, 'opencode');
  await writeFile(wrapper, [
    '#!/usr/bin/env bash',
    `export OD_MOCKS_RECORDINGS_DIR=${JSON.stringify(join(REPO_ROOT, 'mocks', 'fixtures', 'spec'))}`,
    'export OD_MOCKS_TRACE=h4-spec-sections',
    'export OD_MOCKS_APPLY_WRITES=1',
    'export OD_MOCKS_NO_DELAY=1',
    `exec ${JSON.stringify(join(REPO_ROOT, 'mocks', 'bin', 'opencode'))} "$@"`,
    '',
  ].join('\n'), { mode: 0o755 });
  const config = await page.request.put('/api/app-config', {
    data: { agentId: 'opencode', onboardingCompleted: true, agentCliEnv: { opencode: { OPENCODE_BIN: wrapper } } },
  });
  expect(config.ok(), await config.text()).toBeTruthy();

  await page.goto(`/projects/${projectId}/files/docs/project.spec.html`, { waitUntil: 'domcontentloaded' });
  const panel = page.getByTestId('spec-sections-panel');
  await expect(panel).toBeVisible({ timeout: T.long });
  await expect(panel.locator('[data-testid="spec-section-row"][data-status="outdated"]')).toHaveCount(0);

  await saveAndRecord(page, projectId, ORDER_PAGE, orderPage('note-input'));
  const row = (id: string) => panel.locator(`[data-testid="spec-section-row"][data-section-id="${id}"]`);
  const regenerated = ['screen.order-list.fields', 'screen.order-list.annotations', 'screen.order-list.rules'];
  const untouched = ['flow.order-approval', 'screen.order-list.purpose'];
  for (const id of [...regenerated, ...untouched]) await expect(row(id)).toHaveAttribute('data-status', 'outdated', { timeout: T.long });
  // The trace only writes the three screen sections; leave the others out of the request.
  for (const id of untouched) await row(id).locator('input[type="checkbox"]').uncheck();

  const accepted = page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === `/api/projects/${projectId}/spec/update`, { timeout: T.long });
  await panel.getByTestId('spec-update-selected').click();
  const response = await accepted;
  expect(response.status(), await response.text()).toBe(202);
  const { runId } = (await response.json()) as { runId: string };
  await expect(panel.getByTestId('spec-update-notice')).toHaveAttribute('data-kind', 'started');

  // The run itself must succeed and deliver — a failed run would leave ⚠ in place for the wrong reason.
  await expect.poll(async () => {
    const run = await (await page.request.get(`/api/runs/${runId}`)).json() as { status?: string; projectDocumentDelivery?: unknown };
    return run.status === 'running' || run.status === 'queued' ? null : JSON.stringify(run);
  }, { timeout: T.xlong }).not.toBeNull();
  const run = await (await page.request.get(`/api/runs/${runId}`)).json() as { status: string; projectDocumentDelivery?: { status: string; issues: string[] } };
  expect(run.status, JSON.stringify(run)).toBe('succeeded');
  expect(run.projectDocumentDelivery?.status, JSON.stringify(run.projectDocumentDelivery)).toBe('delivered');

  // The run merges the draft; the document moves on and the panel re-reads it.
  for (const id of regenerated) await expect(row(id)).toHaveAttribute('data-status', 'fresh', { timeout: T.xlong });
  await expect(panel.locator('[data-testid="spec-section-row"][data-status="generating"]')).toHaveCount(0);
  for (const id of untouched) await expect(row(id)).toHaveAttribute('data-status', 'outdated');
  await expect(panel.getByTestId('spec-panel-summary')).toContainText('2');
  const report = await (await page.request.get(`/api/projects/${projectId}/spec/outdated`)).json() as { sections: Array<{ id: string; reasons: Array<{ kind: string }> }> };
  const stale = report.sections.filter((r) => r.reasons.length > 0);
  expect(stale.map((r) => r.id).sort()).toEqual([...untouched].sort());
  expect(stale.every((r) => r.reasons.every((reason) => reason.kind === 'page-changed'))).toBe(true);
});
