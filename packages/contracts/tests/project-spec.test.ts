import { describe, expect, it } from 'vitest';

import {
  canonicalJson,
  computeSpecOutdated,
  mergeProjectSpecDraft,
  pageSkeletonForPrompt,
  screenSlugFromTitle,
  sectionFingerprint,
  specFingerprint,
  suggestedSectionIds,
  validateProjectSpec,
  type MergeContext,
  type OutdatedFacts,
  type ProjectSpecDraft,
} from '../src/index.js';
import { sha256Hex } from '../src/runtime/sha256.js';
import {
  APPROVE_PAGE,
  APPROVE_PAGE_HTML,
  FLOW_FACTS,
  ORDER_PAGE,
  ORDER_PAGE_HTML,
  V1,
  buildFixtureSpec,
  elementIdsFor,
} from './fixtures/project-spec.js';

const PAGES = { [ORDER_PAGE]: ORDER_PAGE_HTML, [APPROVE_PAGE]: APPROVE_PAGE_HTML };
const V2 = 'b'.repeat(40);

describe('requirement spec identity', () => {
  it('hashes like SHA-256', () => {
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Hex('订单')).toBe(sha256Hex(new TextEncoder().encode('订单')));
  });

  it('canonical JSON ignores key order and drops undefined members', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: undefined } })).toBe('{"a":{"d":[1,{"y":2,"z":1}]},"b":1}');
  });

  it('section fingerprints ignore generation time and run id; document fingerprint follows the sections', () => {
    const spec = buildFixtureSpec();
    const fields = spec.screens[0]!.sections.fields!;
    expect(sectionFingerprint({ ...fields, generatedAt: '1999-01-01T00:00:00.000Z', generatedBy: { manual: true } } as never)).toBe(fields.fingerprint);
    expect(specFingerprint(spec)).toBe(spec.fingerprint);
    const changed = { ...spec, screens: [{ ...spec.screens[0]!, sections: { ...spec.screens[0]!.sections, fields: { ...fields, fingerprint: 'f'.repeat(64) } } }, spec.screens[1]!] };
    expect(specFingerprint(changed)).not.toBe(spec.fingerprint);
  });

  it('derives screen slugs from titles, then the page name, and never collides', () => {
    const taken = new Set<string>();
    expect(screenSlugFromTitle('Order List', taken)).toBe('order-list');
    taken.add('order-list');
    expect(screenSlugFromTitle('Order  List!', taken)).toBe('order-list-2');
    expect(screenSlugFromTitle('订单列表', taken, 'pages/order-list.html')).toBe('order-list-2');
    expect(screenSlugFromTitle('订单列表', new Set())).toBe('screen');
  });

  it('validates the fixture against its pages and Flow, and reports a moved id', () => {
    const spec = buildFixtureSpec();
    const ok = validateProjectSpec(spec, { flow: FLOW_FACTS, elementIdsByFile: elementIdsFor(PAGES) });
    expect(ok.ok).toBe(true);
    const renamed = validateProjectSpec(spec, { flow: FLOW_FACTS, elementIdsByFile: elementIdsFor({ ...PAGES, [ORDER_PAGE]: ORDER_PAGE_HTML.replace('data-od-id="approve-note-input"', 'data-od-id="note-input"') }) });
    expect(renamed.ok).toBe(false);
    if (!renamed.ok) {
      const sections = new Set(renamed.issues.filter((i) => i.code === 'dangling_element_ref').map((i) => i.sectionId));
      expect([...sections].sort()).toEqual(['screen.order-list.annotations', 'screen.order-list.fields', 'screen.order-list.rules']);
    }
  });
});

function mergeContext(overrides: Partial<MergeContext> = {}): MergeContext {
  return {
    projectId: 'p_fixture',
    flow: FLOW_FACTS,
    elementIdsByFile: elementIdsFor(PAGES),
    request: { mode: 'sections', sectionIds: [], baseFingerprint: null },
    now: '2026-11-03T00:00:00.000Z',
    generatedBy: { runId: 'run_02', agentId: 'claude' },
    versionId: V2,
    pageFingerprints: new Map([[ORDER_PAGE, 'fp-order-2'], [APPROVE_PAGE, 'fp-approve-1']]),
    componentFor: (_file, elementId) => (elementId === 'status-filter' ? { lib: 'core', name: 'select', displayName: '下拉选择', libDisplayName: 'dao-style' } : null),
    ...overrides,
  };
}

describe('mergeProjectSpecDraft', () => {
  it('replaces the good section, keeps the bad one and carries every other section over by reference', () => {
    const current = buildFixtureSpec();
    const order = current.screens[0]!;
    const draft: ProjectSpecDraft = {
      version: 2, mode: 'sections', baseFingerprint: current.fingerprint,
      sections: [
        { id: 'screen.order-list.fields', kind: 'fields', sourceRefs: [{ file: ORDER_PAGE, state: 'drawer-open', elementIds: ['approve-note-input', 'status-filter'] }], body: {
          fields: [
            { id: 'approve-note', label: '审批意见', source: 'user-input', required: true, format: '文本，≤500 字', elementId: 'approve-note-input', component: { lib: 'wrong', name: 'guess' } },
            { id: 'order-status', label: '订单状态', source: 'system', required: true, elementId: 'status-filter' },
          ],
        } },
        // Bad: refers to an element the page does not have.
        { id: 'screen.order-list.rules', kind: 'rules', sourceRefs: [{ file: ORDER_PAGE, elementIds: ['ghost'] }], body: {
          rules: [{ id: 'r1', text: '新规则', kind: 'business', elementIds: ['ghost'] }],
        } },
        // Not requested: refused without touching the current section.
        { id: 'screen.order-list.purpose', kind: 'purpose', sourceRefs: [], body: { text: 'x', userGoal: 'y' } },
      ],
    };
    const result = mergeProjectSpecDraft(current, draft, mergeContext({ request: { mode: 'sections', sectionIds: ['screen.order-list.fields', 'screen.order-list.rules'], baseFingerprint: current.fingerprint } }));
    expect(result.status).toBe('partial');
    expect(result.spec).not.toBeNull();
    expect(result.sections).toEqual([
      { id: 'screen.order-list.fields', outcome: 'replaced' },
      expect.objectContaining({ id: 'screen.order-list.rules', outcome: 'rejected', issue: 'dangling_element_ref' }),
      { id: 'screen.order-list.purpose', outcome: 'rejected', issue: 'unrequested' },
    ]);
    expect(result.issues).toEqual(['section_rejected', 'dangling_element_ref']);
    const next = result.spec!;
    const nextOrder = next.screens[0]!;
    // The rejected section and every unrequested section are the same objects.
    expect(nextOrder.sections.rules).toBe(order.sections.rules);
    expect(nextOrder.sections.purpose).toBe(order.sections.purpose);
    expect(nextOrder.sections.annotations).toBe(order.sections.annotations);
    expect(next.flow).toBe(current.flow);
    expect(next.questions).toBe(current.questions);
    expect(next.screens[1]).toEqual(current.screens[1]);
    // The replaced section carries the daemon-filled facts, not the model's guesses.
    const fields = nextOrder.sections.fields!;
    expect(fields).not.toBe(order.sections.fields);
    expect(fields.sourceRefs).toEqual([{ file: ORDER_PAGE, state: 'drawer-open', versionId: V2, fingerprint: 'fp-order-2', elementIds: ['approve-note-input', 'status-filter'] }]);
    expect(fields.body.fields[0]!.component).toBeUndefined();
    expect(fields.body.fields[1]!.component).toEqual({ lib: 'core', name: 'select', displayName: '下拉选择', libDisplayName: 'dao-style' });
    expect(fields.generatedAt).toBe('2026-11-03T00:00:00.000Z');
    expect(fields.fingerprint).toBe(sectionFingerprint(fields));
    expect(next.fingerprint).toBe(specFingerprint(next));
    expect(next.fingerprint).not.toBe(current.fingerprint);
    expect(result.changed).toEqual(['screen.order-list.fields']);
  });

  it('rejects a section whose source page does not exist, even when it references no element, and never emits a spec the schema refuses', () => {
    const current = buildFixtureSpec();
    const draft: ProjectSpecDraft = {
      version: 2, mode: 'sections', baseFingerprint: current.fingerprint,
      sections: [{ id: 'screen.order-list.purpose', kind: 'purpose', sourceRefs: [{ file: 'pages/gone.html' }], body: { text: '…', userGoal: '…' } }],
    };
    const result = mergeProjectSpecDraft(current, draft, mergeContext({ request: { mode: 'sections', sectionIds: ['screen.order-list.purpose'], baseFingerprint: current.fingerprint } }));
    expect(result.status).toBe('incomplete');
    expect(result.spec).toBeNull();
    expect(result.sections).toEqual([expect.objectContaining({ id: 'screen.order-list.purpose', outcome: 'rejected', issue: 'page_missing' })]);
    // A full draft from a missing page is refused the same way (the fingerprint would be empty).
    const full: ProjectSpecDraft = {
      version: 2, mode: 'full', baseFingerprint: null,
      meta: { title: 't', summary: 's', status: 'draft', lang: 'zh-CN', facts: [] },
      screens: [{ proposedSlug: 'x', title: 'X', file: 'pages/gone.html', nodeIds: [] }],
      sections: [{ id: 'flow.x', kind: 'flow', sourceRefs: [{ file: 'pages/gone.html' }], body: { flowSourceDigest: 'flow-digest-1', steps: [] } }],
    };
    const first = mergeProjectSpecDraft(null, full, mergeContext({ request: { mode: 'full', baseFingerprint: null } }));
    expect(first.spec).toBeNull();
    expect(first.status).toBe('incomplete');
  });

  it('in sections mode ignores screen edits for existing screens and new screens the request did not ask for', () => {
    const current = buildFixtureSpec();
    const draft: ProjectSpecDraft = {
      version: 2, mode: 'sections', baseFingerprint: current.fingerprint,
      screens: [
        { id: 'screen.order-list', title: '改名了', file: '../../x.html', nodeIds: [] },
        { proposedSlug: 'settings', title: '设置', file: 'pages/settings.html', nodeIds: [] },
        { proposedSlug: 'wanted', title: '想要的', file: 'pages/wanted.html', nodeIds: [] },
      ],
      sections: [{ id: 'screen.order-list.purpose', kind: 'purpose', sourceRefs: [{ file: ORDER_PAGE }], body: { text: '新', userGoal: '新' } }],
    };
    const result = mergeProjectSpecDraft(current, draft, mergeContext({
      request: { mode: 'sections', sectionIds: ['screen.order-list.purpose'], baseFingerprint: current.fingerprint, newScreens: [{ file: 'pages/wanted.html', nodeIds: [], title: '想要的' }] },
      elementIdsByFile: new Map([...elementIdsFor(PAGES), ['pages/wanted.html', new Set<string>()]]),
    }));
    expect(result.spec).not.toBeNull();
    const order = result.spec!.screens.find((s) => s.id === 'screen.order-list')!;
    expect(order.title).toBe('订单列表');
    expect(order.file).toBe(ORDER_PAGE);
    expect(result.spec!.screens.map((s) => s.id)).toEqual(['screen.order-list', 'screen.approve', 'screen.wanted']);
    // Untouched sections are the same objects, so their HTML cannot move.
    expect(result.spec!.flow).toBe(current.flow);
    expect(order.sections.annotations).toBe(current.screens[0]!.sections.annotations);
  });

  it('refuses everything when the base fingerprint moved', () => {
    const current = buildFixtureSpec();
    const draft: ProjectSpecDraft = { version: 2, mode: 'sections', baseFingerprint: 'c'.repeat(64), sections: [{ id: 'screen.order-list.purpose', kind: 'purpose', sourceRefs: [], body: { text: 'x', userGoal: 'y' } }] };
    const result = mergeProjectSpecDraft(current, draft, mergeContext({ request: { mode: 'sections', sectionIds: ['screen.order-list.purpose'], baseFingerprint: 'c'.repeat(64) } }));
    expect(result.spec).toBeNull();
    expect(result.status).toBe('incomplete');
    expect(result.issues).toEqual(['spec_conflict']);
    expect(result.sections).toEqual([{ id: 'screen.order-list.purpose', outcome: 'rejected', issue: 'spec_conflict' }]);
  });

  it('refuses a draft whose mode is not the request\'s (a full draft cannot answer a sections request)', () => {
    const current = buildFixtureSpec();
    const draft: ProjectSpecDraft = { version: 2, mode: 'full', baseFingerprint: current.fingerprint, meta: current.meta, sections: [{ id: 'screen.order-list.purpose', kind: 'purpose', sourceRefs: [], body: { text: 'x', userGoal: 'y' } }] };
    const result = mergeProjectSpecDraft(current, draft, mergeContext({ request: { mode: 'sections', sectionIds: ['screen.order-list.purpose'], baseFingerprint: current.fingerprint } }));
    expect(result.spec).toBeNull();
    expect(result.issues).toEqual(['invalid_draft']);
    expect(result.sections).toEqual([{ id: 'screen.order-list.purpose', outcome: 'rejected', issue: 'mode_mismatch' }]);
  });

  it('builds a first document from a full draft, naming new screens itself', () => {
    const draft: ProjectSpecDraft = {
      version: 2, mode: 'full', baseFingerprint: null,
      meta: { title: '订单审批', summary: '概要', status: 'draft', lang: 'zh-CN', facts: [] },
      screens: [{ proposedSlug: 'Order List', title: '订单列表', file: ORDER_PAGE, nodeIds: [FLOW_FACTS.nodes[0]!.id] }],
      sections: [
        { id: 'flow.order-approval', kind: 'flow', sourceRefs: [{ file: ORDER_PAGE }], body: { flowSourceDigest: 'flow-digest-1', steps: [{ n: 1, title: '进入', summary: '…', nodeId: FLOW_FACTS.nodes[0]!.id, screenId: 'screen.order-list' }] } },
        { id: 'screen.order-list.purpose', kind: 'purpose', sourceRefs: [{ file: ORDER_PAGE }], body: { text: '集中处理', userGoal: '审批' } },
        { id: 'screen.order-list.fields', kind: 'fields', sourceRefs: [{ file: ORDER_PAGE, elementIds: ['status-filter'] }], body: { fields: [{ id: 'status', label: '状态', source: 'system', required: true, elementId: 'status-filter' }] } },
      ],
    };
    const result = mergeProjectSpecDraft(null, draft, mergeContext({ request: { mode: 'full', baseFingerprint: null } }));
    expect(result.status).toBe('delivered');
    expect(result.spec?.screens.map((s) => s.id)).toEqual(['screen.order-list']);
    expect(result.sections.map((s) => s.outcome)).toEqual(['added', 'added', 'added']);
    expect(validateProjectSpec(result.spec, { flow: FLOW_FACTS, elementIdsByFile: elementIdsFor(PAGES) }).ok).toBe(true);
  });
});

function facts(overrides: Partial<OutdatedFacts> = {}): OutdatedFacts {
  return {
    changesByVersion: new Map(),
    currentFingerprints: new Map(),
    elementIdsByFile: elementIdsFor(PAGES),
    flow: FLOW_FACTS,
    workingVersionId: V1,
    computedAt: '2026-11-03T00:00:00.000Z',
    ...overrides,
  };
}

describe('computeSpecOutdated', () => {
  it('is empty while pages, elements and Flow are unchanged', () => {
    const report = computeSpecOutdated(buildFixtureSpec(), facts());
    expect(report.sections).toEqual([]);
    expect(report.newScreens).toEqual([]);
    expect(report.specFingerprint).toBe(buildFixtureSpec().fingerprint);
  });

  it('a removed data-od-id marks only the sections that reference it, as element-missing', () => {
    const edited = ORDER_PAGE_HTML.replace('data-od-id="approve-note-input"', 'data-od-id="note-input"');
    const report = computeSpecOutdated(buildFixtureSpec(), facts({ elementIdsByFile: elementIdsFor({ ...PAGES, [ORDER_PAGE]: edited }) }));
    expect(report.sections.map((row) => row.id).sort()).toEqual(['screen.order-list.annotations', 'screen.order-list.fields', 'screen.order-list.rules']);
    for (const row of report.sections) {
      expect(row.reasons).toEqual([{ kind: 'element-missing', file: ORDER_PAGE, elementIds: ['approve-note-input'] }]);
    }
    expect(report.sections.find((row) => row.id === 'screen.order-list.fields')?.suggestedWith).toEqual(['screen.order-list.acceptance']);
    expect(suggestedSectionIds(report)).toEqual(['screen.order-list.annotations', 'screen.order-list.fields', 'screen.order-list.rules']);
  });

  it('a recorded version marks every section of the changed page as page-changed', () => {
    const report = computeSpecOutdated(buildFixtureSpec(), facts({
      workingVersionId: V2,
      changesByVersion: new Map([[V1, new Map([[ORDER_PAGE, 'modified' as const]])]]),
    }));
    const ids = report.sections.map((row) => row.id).sort();
    expect(ids).toEqual([
      'flow.order-approval',
      'screen.order-list.acceptance', 'screen.order-list.annotations', 'screen.order-list.entryExit', 'screen.order-list.fields',
      'screen.order-list.purpose', 'screen.order-list.questions', 'screen.order-list.rules', 'screen.order-list.stateMachine',
    ]);
    expect(report.sections.find((row) => row.id === 'screen.order-list.purpose')?.reasons).toEqual([{ kind: 'page-changed', file: ORDER_PAGE, fromVersion: V1, toVersion: V2 }]);
    expect(report.sections.some((row) => row.id.startsWith('screen.approve.'))).toBe(false);
  });

  it('reports deleted pages, Flow drift, retired states and new Flow pages', () => {
    const spec = buildFixtureSpec();
    const report = computeSpecOutdated(spec, facts({
      changesByVersion: new Map([[V1, new Map([[APPROVE_PAGE, 'deleted' as const]])]]),
      elementIdsByFile: new Map([[ORDER_PAGE, elementIdsFor(PAGES).get(ORDER_PAGE)!], [APPROVE_PAGE, null]]),
      flow: {
        sourceDigest: 'flow-digest-2',
        nodes: [...FLOW_FACTS.nodes.map((node) => (node.file === APPROVE_PAGE ? { ...node, retired: true as const } : node)),
          { ...FLOW_FACTS.nodes[0]!, id: 'page=pages%2Fsettings.html&state=&viewport=1440x900', file: 'pages/settings.html', title: '设置' }],
        edges: FLOW_FACTS.edges,
      },
    }));
    expect(report.sections.find((row) => row.id === 'flow.order-approval')?.reasons).toEqual([
      { kind: 'page-missing', file: APPROVE_PAGE },
      { kind: 'flow-changed', fromDigest: 'flow-digest-1', toDigest: 'flow-digest-2' },
      { kind: 'state-missing', file: APPROVE_PAGE, state: '' },
    ]);
    // §5.1 step 4: a retired node stales entry/exit and flow, not the screen's purpose.
    expect(report.sections.find((row) => row.id === 'screen.approve.purpose')?.reasons).toEqual([{ kind: 'page-missing', file: APPROVE_PAGE }]);
    expect(report.sections.find((row) => row.id === 'screen.order-list.entryExit')).toBeUndefined();
    expect(report.newScreens).toEqual([{ nodeIds: ['page=pages%2Fsettings.html&state=&viewport=1440x900'], file: 'pages/settings.html', title: '设置' }]);
  });

  it('a Flow digest that moved without a structural change (an element rename) leaves the flow section fresh', () => {
    const spec = buildFixtureSpec();
    const report = computeSpecOutdated(spec, facts({ flow: { ...FLOW_FACTS, sourceDigest: 'flow-digest-after-edit' } }));
    expect(report.sections.find((row) => row.id === 'flow.order-approval')).toBeUndefined();
    expect(report.flowSourceDigest).toBe('flow-digest-after-edit');
    // A cited relation that disappeared is structural.
    const withoutEdges = computeSpecOutdated(spec, facts({ flow: { ...FLOW_FACTS, sourceDigest: 'flow-digest-3', edges: [] } }));
    const cites = spec.flow.body.steps.some((step) => (step.via ?? []).length > 0);
    expect(Boolean(withoutEdges.sections.find((row) => row.id === 'flow.order-approval'))).toBe(cites);
  });

  it('falls back to fingerprints for references without a version', () => {
    const spec = buildFixtureSpec();
    const approve = spec.screens[1]!;
    approve.sections.purpose = { ...approve.sections.purpose!, sourceRefs: [{ file: APPROVE_PAGE, versionId: null, fingerprint: 'fp-approve-1' }] };
    // V1 compared clean; only the version-less reference is judged by fingerprint.
    const report = computeSpecOutdated(spec, facts({ changesByVersion: new Map([[V1, new Map()]]), currentFingerprints: new Map([[APPROVE_PAGE, 'fp-approve-9']]) }));
    expect(report.sections.map((row) => row.id)).toEqual(['screen.approve.purpose']);
    expect(report.sections[0]!.reasons).toEqual([{ kind: 'page-changed', file: APPROVE_PAGE, fromVersion: null, toVersion: V1 }]);
  });
});

describe('pageSkeletonForPrompt', () => {
  it('keeps identified elements, controls and text; drops styles, scripts and decoration', () => {
    const skeleton = pageSkeletonForPrompt(ORDER_PAGE_HTML);
    expect(skeleton).not.toContain('<style');
    expect(skeleton).not.toContain('dataset.ready');
    expect(skeleton).toContain('<select data-od-id="status-filter" data-od-component="core/select">');
    expect(skeleton).toContain('<textarea data-od-id="approve-note-input" placeholder="审批意见">');
    expect(skeleton).toContain('审批');
    expect(skeleton).not.toContain('<head');
  });

  it('truncates at a tag boundary and says so', () => {
    const big = `<main data-od-id="page">${'<button data-od-id="b">按钮</button>'.repeat(5000)}</main>`;
    const skeleton = pageSkeletonForPrompt(big, 2000);
    expect(skeleton.length).toBeLessThan(2100);
    expect(skeleton.endsWith('<!-- truncated -->')).toBe(true);
    expect(skeleton).not.toMatch(/<button[^>]*$/);
  });
});
