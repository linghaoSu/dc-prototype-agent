import { describe, expect, it } from 'vitest';

import {
  PROJECT_DOCUMENT_PATH,
  classifySpecSnapshots,
  deriveArchifyDocuments,
  extractProjectSpecSectionHtml,
  mergeProjectSpecDraft,
  parseSpecSnapshotLock,
  parseSpecSnapshotRefs,
  renderProjectSpecHtml,
  renderProjectSpecSectionHtml,
  specSnapshotAnchorScript,
  type ProjectSpecDraft,
  type SpecSnapshotLock,
} from '../src/index.js';
import { APPROVE_PAGE, APPROVE_PAGE_HTML, FLOW_FACTS, ORDER_PAGE, ORDER_PAGE_HTML, V1, buildFixtureSpec, elementIdsFor } from './fixtures/project-spec.js';

const LOCK: SpecSnapshotLock = {
  version: 1,
  doc: PROJECT_DOCUMENT_PATH,
  entries: [{
    id: 'order-list-drawer', src: ORDER_PAGE, state: 'drawer-open', selector: null, viewport: { width: 1440, height: 900 },
    image: 'od-snapshots/docs__project.spec/order-list-drawer-abc.png', width: 1440, sourceHash: 'h', capturedAt: 1,
    anchors: { 'status-filter': { x: 0.1, y: 0.2, w: 0.2, h: 0.05 }, 'approve-note-input': null },
  }],
};
const DIAGRAMS = { 'flow.order-approval': 'docs/diagrams/spec-flow-order-approval.html', 'screen.order-list.stateMachine': 'docs/diagrams/spec-screen-order-list-stateMachine.html' };

function render(spec = buildFixtureSpec()) {
  return renderProjectSpecHtml({ spec, snapshotLock: LOCK, diagrams: DIAGRAMS, lang: 'zh-CN' });
}

describe('renderProjectSpecHtml', () => {
  it('renders the fixture deterministically and matches the snapshot', async () => {
    const first = render();
    const second = render();
    expect(second).toBe(first);
    expect(first).not.toContain('2026-11-02T08:10:00'); // generatedAt never reaches the HTML
    expect(first).not.toContain('run_01');
    await expect(first).toMatchFileSnapshot('./__snapshots__/project-spec-render.fixture.html');
  });

  it('wraps every section with its id and fingerprint, and the section renderer yields the same bytes', () => {
    const spec = buildFixtureSpec();
    const html = render(spec);
    for (const id of ['flow.order-approval', 'feature.overview', 'screen.order-list.fields', 'screen.approve.annotations', 'questions']) {
      const fragment = extractProjectSpecSectionHtml(html, id);
      expect(fragment, id).not.toBeNull();
      expect(fragment).toBe(renderProjectSpecSectionHtml(spec, id, { snapshotLock: LOCK, diagrams: DIAGRAMS, lang: 'zh-CN' }));
    }
    expect(html).toContain(`data-od-spec-section="screen.order-list.fields" data-od-spec-kind="fields" data-od-spec-fingerprint="${spec.screens[0]!.sections.fields!.fingerprint}"`);
  });

  it('keeps every untouched section byte-identical after a merge changed one section', () => {
    const current = buildFixtureSpec();
    const before = render(current);
    const draft: ProjectSpecDraft = {
      version: 2, mode: 'sections', baseFingerprint: current.fingerprint,
      sections: [{ id: 'screen.order-list.purpose', kind: 'purpose', sourceRefs: [{ file: ORDER_PAGE }], body: { text: '新的目的描述。', userGoal: '更快审批' } }],
    };
    const merged = mergeProjectSpecDraft(current, draft, {
      projectId: 'p_fixture', flow: FLOW_FACTS, elementIdsByFile: elementIdsFor({ [ORDER_PAGE]: ORDER_PAGE_HTML, [APPROVE_PAGE]: APPROVE_PAGE_HTML }),
      request: { mode: 'sections', sectionIds: ['screen.order-list.purpose'], baseFingerprint: current.fingerprint },
      now: '2026-11-03T00:00:00.000Z', generatedBy: { runId: 'run_02', agentId: 'claude' }, versionId: V1, pageFingerprints: new Map([[ORDER_PAGE, 'fp-order-2']]),
    });
    expect(merged.spec).not.toBeNull();
    const after = render(merged.spec!);
    expect(after).not.toBe(before);
    const ids = ['flow.order-approval', 'feature.overview', 'screen.order-list.entryExit', 'screen.order-list.annotations', 'screen.order-list.stateMachine',
      'screen.order-list.fields', 'screen.order-list.rules', 'screen.order-list.acceptance', 'screen.order-list.questions', 'screen.approve.purpose', 'screen.approve.annotations', 'questions'];
    for (const id of ids) expect(extractProjectSpecSectionHtml(after, id), id).toBe(extractProjectSpecSectionHtml(before, id));
    expect(extractProjectSpecSectionHtml(after, 'screen.order-list.purpose')).not.toBe(extractProjectSpecSectionHtml(before, 'screen.order-list.purpose'));
    expect(after).toContain('新的目的描述。');
  });

  it('keeps the untouched sections byte-identical even when a sections draft tries to rename a screen', () => {
    const current = buildFixtureSpec();
    const before = render(current);
    const draft: ProjectSpecDraft = {
      version: 2, mode: 'sections', baseFingerprint: current.fingerprint,
      screens: [{ id: 'screen.order-list', title: '订单列表（改）', file: ORDER_PAGE, nodeIds: [] }],
      sections: [{ id: 'screen.order-list.purpose', kind: 'purpose', sourceRefs: [{ file: ORDER_PAGE }], body: { text: '新', userGoal: '新' } }],
    };
    const merged = mergeProjectSpecDraft(current, draft, {
      projectId: 'p_fixture', flow: FLOW_FACTS, elementIdsByFile: elementIdsFor({ [ORDER_PAGE]: ORDER_PAGE_HTML, [APPROVE_PAGE]: APPROVE_PAGE_HTML }),
      request: { mode: 'sections', sectionIds: ['screen.order-list.purpose'], baseFingerprint: current.fingerprint },
      now: '2026-11-03T00:00:00.000Z', generatedBy: { runId: 'run_02', agentId: 'claude' }, versionId: V1, pageFingerprints: new Map([[ORDER_PAGE, 'fp-order-2']]),
    });
    const after = render(merged.spec!);
    expect(extractProjectSpecSectionHtml(after, 'flow.order-approval')).toBe(extractProjectSpecSectionHtml(before, 'flow.order-approval'));
    expect(extractProjectSpecSectionHtml(after, 'screen.order-list.annotations')).toBe(extractProjectSpecSectionHtml(before, 'screen.order-list.annotations'));
    expect(after).not.toContain('订单列表（改）');
  });

  it('declares the union of item and sourceRef element ids as anchors, and adds a base href on request', () => {
    const html = render();
    const approve = extractProjectSpecSectionHtml(html, 'screen.approve.annotations')!;
    expect(approve).toContain('data-od-anchors="back-link"');
    const spec = buildFixtureSpec();
    spec.screens[1]!.sections.annotations!.sourceRefs[0]!.elementIds = ['back-link', 'result-title'];
    const widened = extractProjectSpecSectionHtml(render(spec), 'screen.approve.annotations')!;
    expect(widened).toContain('data-od-anchors="back-link result-title"');
    const served = renderProjectSpecHtml({ spec, snapshotLock: null, diagrams: {}, lang: 'zh-CN', baseHref: '/api/projects/p1/raw/docs/' });
    expect(served).toContain('<base href="/api/projects/p1/raw/docs/">');
    expect(render(spec)).not.toContain('<base ');
  });

  it('pins only the anchors the lock measured, at their centre as percentages, and marks the rest as not shown', () => {
    const html = render();
    const annotations = extractProjectSpecSectionHtml(html, 'screen.order-list.annotations')!;
    expect(annotations).toContain('<span class="pin" data-od-spec-pin="1" data-od-id-ref="status-filter" style="left:20.00%;top:22.50%">1</span>');
    expect(annotations).not.toContain('data-od-spec-pin="2"');
    expect(annotations).toContain('<img data-od-snapshot-img src="../od-snapshots/docs__project.spec/order-list-drawer-abc.png" width="1440"');
    expect(annotations).toContain('（图中未显示）');
    // Figure carries the live reference plus the anchors the capturer must measure.
    expect(annotations).toContain('data-od-snapshot="order-list-drawer" data-src="../pages/order-list.html" data-state="drawer-open" data-viewport="1440x900" data-od-anchors="status-filter approve-note-input"');
    // Designer-facing component name on the row; ids and refs only in the collapsed developer block.
    expect(annotations).toContain('<span class="comp">dao-style · 下拉选择</span>');
    expect(annotations).toContain('<details class="dev"><summary>开发信息</summary>');
    expect(annotations).toContain('<code>status-filter · core/select</code>');
    // No picture for the approve screen (no lock entry): the figure stays an empty live reference.
    const approve = extractProjectSpecSectionHtml(html, 'screen.approve.annotations')!;
    expect(approve).not.toContain('<img');
    expect(approve).not.toContain('<span class="pin"');
  });

  it('round-trips the anchors attribute through the snapshot reference parser and demands a re-capture until they are measured', () => {
    const html = render();
    const refs = parseSpecSnapshotRefs(html, PROJECT_DOCUMENT_PATH);
    expect(refs.map((ref) => [ref.id, ref.src, ref.anchorIds])).toEqual([
      ['order-list-drawer', ORDER_PAGE, ['status-filter', 'approve-note-input']],
      ['approve-result', APPROVE_PAGE, ['back-link']],
    ]);
    const hashes = new Map([[ORDER_PAGE, 'h'], [APPROVE_PAGE, 'h2']]);
    const fresh = classifySpecSnapshots([refs[0]!], LOCK, hashes, () => true);
    expect(fresh[0]!.status).toBe('fresh');
    const unmeasured = classifySpecSnapshots([refs[0]!], { ...LOCK, entries: [{ ...LOCK.entries[0]!, anchors: { 'status-filter': null } }] }, hashes, () => true);
    expect(unmeasured[0]!.status).toBe('stale');
    const reparsed = parseSpecSnapshotLock(JSON.stringify(LOCK), PROJECT_DOCUMENT_PATH);
    expect(reparsed?.entries[0]!.anchors).toEqual(LOCK.entries[0]!.anchors);
  });

  it('renders English labels for non-Chinese documents', () => {
    const spec = buildFixtureSpec();
    spec.meta = { ...spec.meta, lang: 'en' };
    const html = renderProjectSpecHtml({ spec, snapshotLock: null, diagrams: {}, lang: 'en' });
    expect(html).toContain('<h2>Business flow</h2>');
    expect(html).toContain('<h4>Annotations</h4>');
    expect(html).not.toContain('<iframe');
  });
});

describe('deriveArchifyDocuments', () => {
  it('derives one workflow for the flow and one lifecycle per state machine', () => {
    const docs = deriveArchifyDocuments(buildFixtureSpec());
    expect(docs.map((doc) => [doc.sectionId, doc.type, doc.output])).toEqual([
      ['flow.order-approval', 'workflow', 'docs/diagrams/spec-flow-order-approval.html'],
      ['screen.order-list.stateMachine', 'lifecycle', 'docs/diagrams/spec-screen-order-list-stateMachine.html'],
    ]);
    const workflow = docs[0]!.json as { schema_version: number; lanes: unknown[]; nodes: Array<{ id: string; col: number }>; edges: Array<{ from: string; to: string; variant?: string }>; meta: { output: string } };
    expect(workflow.schema_version).toBe(2);
    expect(workflow.nodes.map((n) => [n.id, n.col])).toEqual([['s1', 0], ['s2', 1], ['s3', 2]]);
    expect(workflow.edges).toEqual([{ from: 's1', to: 's2' }, { from: 's2', to: 's3' }, { from: 's2', to: 's1', label: '取消审批', variant: 'dashed' }]);
    expect(workflow.meta.output).toBe('spec-flow-order-approval.html');
    const lifecycle = docs[1]!.json as { lanes: Array<{ id: string }>; states: Array<{ id: string; lane: string; type: string; col: number }>; transitions: Array<{ from: string; to: string; label: string }> };
    expect(lifecycle.lanes.map((lane) => lane.id)).toEqual(['main', 'terminal']);
    expect(lifecycle.states).toEqual([
      { id: 'pending', type: 'start', label: '待审批', lane: 'main', col: 0 },
      { id: 'approved', type: 'neutral', label: '已通过', lane: 'terminal', col: 1 },
      { id: 'rejected', type: 'neutral', label: '已驳回', lane: 'terminal', col: 2 },
    ]);
    expect(lifecycle.transitions).toEqual([{ from: 'pending', to: 'approved', label: '同意', variant: 'dashed' }, { from: 'pending', to: 'rejected', label: '驳回' }]);
  });
});

describe('specSnapshotAnchorScript', () => {
  it('emits an expression over the requested ids and the frame', () => {
    const script = specSnapshotAnchorScript(['a', 'b'], { x: 10, y: 20, width: 400, height: 200 });
    expect(script).toContain('const ids = ["a","b"];');
    expect(script).toContain('{"x":10,"y":20,"width":400,"height":200}');
    expect(specSnapshotAnchorScript(['a'], null)).toContain('null || { x: window.scrollX');
  });
});
