// H4 acceptance 2 — a hand-written sections-mode draft with one bad section
// runs through the daemon merger: the good section replaces its slot, the bad
// one is rejected and its previous object kept, and every other section's
// fingerprint and rendered HTML fragment are byte-identical before and after.

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  PROJECT_DOCUMENT_PATH,
  PROJECT_SPEC_DRAFT_PATH,
  PROJECT_SPEC_PATH,
  extractProjectSpecSectionHtml,
  renderProjectSpecHtml,
  type ProjectFlowResponse,
  type ProjectSpec,
  type ProjectSpecDraft,
} from '@open-design/contracts';

import { deleteProjectFile, readProjectFile, resolveProjectDir, writeProjectFile } from '../../src/projects.js';
import { createProjectSpecService } from '../../src/services/project-spec/index.js';
import { APPROVE_PAGE, APPROVE_PAGE_HTML, ORDER_PAGE, ORDER_PAGE_HTML, buildDaemonFixtureSpec } from './fixture.js';

const PROJECT = 'proj-spec-merge';
const ORDER_NODE = 'page=pages%2Forder-list.html&state=&viewport=1440x900';
const APPROVE_NODE = 'page=pages%2Fapprove.html&state=&viewport=1440x900';
const V1 = 'a'.repeat(40);
const V2 = 'b'.repeat(40);

const FLOW: ProjectFlowResponse = {
  version: 1, revision: 'r1', sourceDigest: 'flow-digest-1', captureAvailable: false, entry: null,
  observation: { status: 'none', observedAt: null, pages: [] },
  layout: { revision: 0, positions: {} },
  nodes: [
    { id: ORDER_NODE, file: ORDER_PAGE, state: null, viewport: { width: 1440, height: 900 }, title: '订单列表', sourceDigest: 'x', capture: { status: 'missing', imageUrl: null, capturedDigest: null, capturedAt: null, error: null } },
    { id: APPROVE_NODE, file: APPROVE_PAGE, state: null, viewport: { width: 1440, height: 900 }, title: '审批结果', sourceDigest: 'y', capture: { status: 'missing', imageUrl: null, capturedDigest: null, capturedAt: null, error: null } },
  ],
  edges: [],
};

describe('requirement spec merger (daemon)', () => {
  let root: string;
  const ctx = { projectId: PROJECT, metadata: null, actor: null, workspace: null };

  const service = () => createProjectSpecService({
    projectsRoot: root,
    readProjectFile: readProjectFile as never,
    writeProjectFile: writeProjectFile as never,
    deleteProjectFile: deleteProjectFile as never,
    resolveProjectDir: resolveProjectDir as never,
    flow: { status: async () => FLOW },
    projectHistory: null,
    componentCatalog: async () => ({
      brandId: 'dce6', libs: [{ id: 'core', displayName: 'dao-style' }],
      entries: [{ ref: 'core/select', lib: 'core', name: 'select', displayName: '下拉选择', selectors: [], hintSelectors: [], source: 'components' }],
    }),
    clock: () => Date.parse('2026-11-03T00:00:00.000Z'),
  });

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'od-spec-merge-'));
    await mkdir(path.join(root, PROJECT, 'pages'), { recursive: true });
    await mkdir(path.join(root, PROJECT, 'docs'), { recursive: true });
    await mkdir(path.join(root, PROJECT, 'od-spec'), { recursive: true });
    await writeFile(path.join(root, PROJECT, ORDER_PAGE), ORDER_PAGE_HTML);
    await writeFile(path.join(root, PROJECT, APPROVE_PAGE), APPROVE_PAGE_HTML);
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  async function install(): Promise<ProjectSpec> {
    const spec = buildDaemonFixtureSpec({ projectId: PROJECT, versionId: V1, flowSourceDigest: 'flow-digest-1', orderNodeId: ORDER_NODE, approveNodeId: APPROVE_NODE });
    await writeFile(path.join(root, PROJECT, PROJECT_SPEC_PATH), `${JSON.stringify(spec, null, 2)}\n`);
    await writeFile(path.join(root, PROJECT, PROJECT_DOCUMENT_PATH), renderProjectSpecHtml({ spec, snapshotLock: null, diagrams: {}, lang: 'zh-CN' }));
    return spec;
  }

  it('replaces the valid section, keeps the rejected one, leaves every other section byte-identical, and removes the draft', async () => {
    const before = await install();
    const htmlBefore = await readFile(path.join(root, PROJECT, PROJECT_DOCUMENT_PATH), 'utf8');
    const draft: ProjectSpecDraft = {
      version: 2, mode: 'sections', baseFingerprint: before.fingerprint,
      sections: [
        { id: 'screen.order-list.fields', kind: 'fields', sourceRefs: [{ file: ORDER_PAGE, elementIds: ['approve-note-input', 'status-filter'] }], body: {
          fields: [
            { id: 'approve-note', label: '审批意见', source: 'user-input', required: true, format: '文本，≤500 字', elementId: 'approve-note-input' },
            { id: 'order-status', label: '订单状态', source: 'system', required: true, elementId: 'status-filter', component: { lib: 'made', name: 'up' } },
          ],
        } },
        { id: 'screen.order-list.rules', kind: 'rules', sourceRefs: [{ file: ORDER_PAGE, elementIds: ['ghost-btn'] }], body: {
          rules: [{ id: 'r1', text: '幽灵规则', kind: 'business', elementIds: ['ghost-btn'] }],
        } },
      ],
    };
    // Slice B: a draft on disk is merged only by the run that holds the project's draft lock.
    const svc = service();
    await svc.acquireLock(ctx, 'run_02', () => false);
    await writeFile(path.join(root, PROJECT, PROJECT_SPEC_DRAFT_PATH), JSON.stringify(draft));

    const result = await svc.mergeDraft(ctx, {
      request: { mode: 'sections', sectionIds: ['screen.order-list.fields', 'screen.order-list.rules'], baseFingerprint: before.fingerprint },
      run: { id: 'run_02', agentId: 'claude', startVersionId: V2 },
    });
    expect(result.status).toBe('partial');
    expect(result.issues).toEqual(['section_rejected', 'dangling_element_ref']);
    expect(result.written).toEqual([PROJECT_SPEC_PATH, PROJECT_DOCUMENT_PATH]);
    expect(result.sections).toEqual([
      { id: 'screen.order-list.fields', outcome: 'replaced' },
      expect.objectContaining({ id: 'screen.order-list.rules', outcome: 'rejected', issue: 'dangling_element_ref' }),
    ]);

    const after = JSON.parse(await readFile(path.join(root, PROJECT, PROJECT_SPEC_PATH), 'utf8')) as ProjectSpec;
    const htmlAfter = await readFile(path.join(root, PROJECT, PROJECT_DOCUMENT_PATH), 'utf8');
    const order = after.screens[0]!;
    // Replaced: new content, daemon-filled version, fingerprint and H2 component (never the model's guess).
    const fields = order.sections.fields!;
    expect(fields.body.fields[0]!.format).toBe('文本，≤500 字');
    expect(fields.body.fields[1]!.component).toEqual({ lib: 'core', name: 'select', displayName: '下拉选择', libDisplayName: 'dao-style' });
    expect(fields.sourceRefs[0]).toMatchObject({ file: ORDER_PAGE, versionId: V2, elementIds: ['approve-note-input', 'status-filter'] });
    expect(fields.sourceRefs[0]!.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(fields.generatedAt).toBe('2026-11-03T00:00:00.000Z');
    expect(fields.generatedBy).toEqual({ runId: 'run_02', agentId: 'claude' });
    // Rejected: the previous object, bit for bit.
    expect(order.sections.rules).toEqual(before.screens[0]!.sections.rules);
    // Everything else: same fingerprint and same HTML fragment.
    const untouched = ['flow.order-approval', 'feature.overview', 'screen.order-list.purpose', 'screen.order-list.entryExit', 'screen.order-list.annotations',
      'screen.order-list.stateMachine', 'screen.order-list.rules', 'screen.order-list.acceptance', 'screen.order-list.questions',
      'screen.approve.purpose', 'screen.approve.annotations', 'questions'];
    const fingerprintOf = (spec: ProjectSpec, id: string) => JSON.stringify(spec).match(new RegExp(`"id": "${id.replace(/\./g, '\\.')}",[\\s\\S]*?"fingerprint": "([0-9a-f]{64})"`))?.[1];
    for (const id of untouched) {
      expect(fingerprintOf(after, id), id).toBe(fingerprintOf(before, id));
      expect(extractProjectSpecSectionHtml(htmlAfter, id), id).toBe(extractProjectSpecSectionHtml(htmlBefore, id));
    }
    expect(extractProjectSpecSectionHtml(htmlAfter, 'screen.order-list.fields')).not.toBe(extractProjectSpecSectionHtml(htmlBefore, 'screen.order-list.fields'));
    expect(htmlAfter).toContain('文本，≤500 字');
    expect(after.fingerprint).not.toBe(before.fingerprint);
    expect(after.updatedAt).toBe('2026-11-03T00:00:00.000Z');
    // The draft is consumed; the outdated cache (if any) is dropped.
    await expect(readFile(path.join(root, PROJECT, PROJECT_SPEC_DRAFT_PATH))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses a draft whose base fingerprint is not the current spec, leaving every file untouched', async () => {
    const before = await install();
    const bytes = await readFile(path.join(root, PROJECT, PROJECT_SPEC_PATH), 'utf8');
    const draft: ProjectSpecDraft = { version: 2, mode: 'sections', baseFingerprint: 'c'.repeat(64), sections: [{ id: 'screen.order-list.purpose', kind: 'purpose', sourceRefs: [], body: { text: 'x', userGoal: 'y' } }] };
    const svc = service();
    // Without this run's lock the draft is nobody's: not merged, reported missing.
    await writeFile(path.join(root, PROJECT, PROJECT_SPEC_DRAFT_PATH), JSON.stringify(draft));
    const unowned = await svc.mergeDraft(ctx, { request: { mode: 'sections', sectionIds: ['screen.order-list.purpose'], baseFingerprint: before.fingerprint }, run: { id: 'run_03', agentId: 'claude', startVersionId: null } });
    expect(unowned).toMatchObject({ status: 'incomplete', issues: ['missing_draft'], written: [] });
    await svc.acquireLock(ctx, 'run_03', () => false);
    await writeFile(path.join(root, PROJECT, PROJECT_SPEC_DRAFT_PATH), JSON.stringify(draft));
    const result = await svc.mergeDraft(ctx, { request: { mode: 'sections', sectionIds: ['screen.order-list.purpose'], baseFingerprint: before.fingerprint }, run: { id: 'run_03', agentId: 'claude', startVersionId: null } });
    expect(result).toMatchObject({ status: 'incomplete', issues: ['spec_conflict'], written: [] });
    expect(await readFile(path.join(root, PROJECT, PROJECT_SPEC_PATH), 'utf8')).toBe(bytes);
    const missing = await service().mergeDraft(ctx, { request: { mode: 'sections', sectionIds: [], baseFingerprint: before.fingerprint }, run: { id: 'run_04', agentId: 'claude', startVersionId: null }, draftText: null });
    expect(missing).toMatchObject({ status: 'incomplete', issues: ['missing_draft'] });
    const broken = await service().mergeDraft(ctx, { request: { mode: 'sections', sectionIds: [], baseFingerprint: before.fingerprint }, run: { id: 'run_05', agentId: 'claude', startVersionId: null }, draftText: '{not json' });
    expect(broken).toMatchObject({ status: 'incomplete', issues: ['invalid_draft'] });
  });

  it('reverts a spec file an agent wrote directly, and leaves a merge-written one alone', async () => {
    await install();
    const svc = service();
    const tampered = '{"version":2,"hacked":true}';
    await writeFile(path.join(root, PROJECT, PROJECT_SPEC_PATH), tampered);
    // No history here: the write cannot be put back, and that is reported rather than swallowed.
    const result = await svc.revertUnmanagedWrites(ctx, { touchedPaths: [PROJECT_SPEC_PATH, 'pages/other.html'] });
    expect(result).toEqual({ reverted: [], unmanaged: [PROJECT_SPEC_PATH] });
    const allowed = await svc.revertUnmanagedWrites(ctx, { touchedPaths: [PROJECT_SPEC_PATH], allow: [PROJECT_SPEC_PATH] });
    expect(allowed).toEqual({ reverted: [], unmanaged: [] });
  });
});
