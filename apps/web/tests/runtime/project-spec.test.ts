// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';

import { en } from '../../src/i18n/locales/en';
import { zhCN } from '../../src/i18n/locales/zh-CN';
import type { Dict } from '../../src/i18n/types';
import {
  _resetProjectSpecIntentsForTests,
  buildSpecTree,
  buildSpecUpdateRequest,
  consumeElementHighlight,
  consumeSpecFocus,
  defaultSpecSelection,
  describeOutdatedReason,
  describeSpecIssue,
  effectiveSelection,
  missingElementsByFile,
  outdatedCountFromReport,
  pagesReadForSelection,
  pinsForScreen,
  requestElementHighlight,
  requestSpecFocus,
  screenForNode,
  screenForNodeId,
  screenStateReference,
  sectionElementTargets,
  subscribeSpecIntents,
  suggestionsByTarget,
} from '../../src/runtime/project-spec';
import { APPROVE_NODE, ORDER_DRAWER_NODE, ORDER_PAGE, V1, V2, buildFixtureReport, buildFixtureSpec } from '../fixtures/project-spec';

const t = (dict: Dict) => (key: keyof Dict, vars: Record<string, string | number> = {}) =>
  dict[key].replace(/\{(\w+)\}/g, (_, name: string) => String(vars[name] ?? `{${name}}`));

describe('project-spec runtime (H4 panel state)', () => {
  afterEach(() => _resetProjectSpecIntentsForTests());

  it('builds the screen → eight-section tree with statuses from the report and lists absent sections disabled', () => {
    const spec = buildFixtureSpec();
    const tree = buildSpecTree(spec, buildFixtureReport(spec));
    expect(tree.top.map((row) => row.id)).toEqual(['flow.order-approval', 'feature.overview', 'questions']);
    expect(tree.screens.map((screen) => screen.id)).toEqual(['screen.order-list', 'screen.approve']);
    const order = tree.screens[0]!;
    expect(order.rows.map((row) => row.kind)).toEqual(['purpose', 'entryExit', 'annotations', 'stateMachine', 'fields', 'rules', 'acceptance', 'questions']);
    const byKind = Object.fromEntries(order.rows.map((row) => [row.kind, row]));
    expect(byKind.fields!.status).toBe('outdated');
    expect(byKind.fields!.reasons).toHaveLength(2);
    expect(byKind.annotations!.status).toBe('outdated');
    expect(byKind.rules!.status).toBe('fresh');
    expect(byKind.rules!.suggestedBy).toEqual(['screen.order-list.fields']);
    expect(byKind.entryExit!.present).toBe(false);
    expect(byKind.entryExit!.status).toBe('fresh');
    expect(byKind.questions!.answeredQuestions).toBe(1);
    expect(order.outdatedCount).toBe(2);
    expect(tree.screens[1]!.retired).toBe(true);
    expect(tree.screens[1]!.rows[0]!.status).toBe('outdated');
    expect(tree.outdatedCount).toBe(3);
    expect(tree.newScreens).toHaveLength(1);
  });

  it('marks generating sections and a rejected section distinctly', () => {
    const spec = buildFixtureSpec();
    const report = buildFixtureReport(spec);
    report.sections[1]!.reasons = [{ kind: 'section-rejected', issue: 'dangling_element_ref' }];
    const tree = buildSpecTree(spec, report, new Set(['screen.order-list.fields']));
    const rows = Object.fromEntries(tree.screens[0]!.rows.map((row) => [row.kind, row]));
    expect(rows.fields!.status).toBe('generating');
    expect(rows.annotations!.status).toBe('rejected');
  });

  it('ticks exactly the sections with reasons by default; suggested-only rows are shown but not ticked', () => {
    const spec = buildFixtureSpec();
    const report = buildFixtureReport(spec);
    const selection = defaultSpecSelection(report);
    expect([...selection].sort()).toEqual(['screen.approve.purpose', 'screen.order-list.annotations', 'screen.order-list.fields']);
    expect(selection.has('screen.order-list.rules')).toBe(false);
    const suggested = suggestionsByTarget(report);
    expect(suggested.get('screen.order-list.rules')).toEqual(['screen.order-list.fields']);
    expect(suggested.get('screen.order-list.annotations')).toEqual(['screen.order-list.fields']);
    expect(outdatedCountFromReport(report)).toBe(3);
    expect(defaultSpecSelection(null).size).toBe(0);
  });

  it('builds the sections update body in document order with the report fingerprint as the CAS baseline', () => {
    const spec = buildFixtureSpec();
    const report = buildFixtureReport(spec);
    const tree = buildSpecTree(spec, report);
    const body = buildSpecUpdateRequest(tree, report, {
      sectionIds: new Set(['screen.order-list.rules', 'screen.order-list.fields', 'screen.approve.purpose']),
      newScreens: new Set([0]),
    });
    expect(body).toEqual({
      mode: 'sections',
      sectionIds: ['screen.order-list.fields', 'screen.order-list.rules', 'screen.approve.purpose'],
      newScreens: [{ nodeIds: ['page=pages%2Fsettings.html&state=&viewport=1440x900'], file: 'pages/settings.html', title: '设置' }],
      baseFingerprint: spec.fingerprint,
      reason: [
        { sectionId: 'screen.order-list.fields', reasons: report.sections[0]!.reasons },
        { sectionId: 'screen.approve.purpose', reasons: report.sections[4]!.reasons },
      ],
    });
    expect(buildSpecUpdateRequest(tree, report, { sectionIds: new Set(), newScreens: new Set() })).toBeNull();
    // Absent, generating and unknown ids never enter the body.
    const generating = buildSpecTree(spec, report, new Set(['screen.order-list.fields']));
    expect(effectiveSelection(generating, new Set(['screen.order-list.fields', 'screen.order-list.entryExit', 'nope', 'screen.order-list.rules']))).toEqual(['screen.order-list.rules']);
    expect(buildSpecUpdateRequest(generating, report, { sectionIds: new Set(['screen.order-list.fields', 'screen.order-list.entryExit']), newScreens: new Set() })).toBeNull();
  });

  it('lists the pages (and recorded versions) an update would re-read', () => {
    const spec = buildFixtureSpec();
    expect(pagesReadForSelection(spec, new Set(['screen.order-list.fields']))).toEqual([{ file: ORDER_PAGE, versionId: V1 }]);
    expect(pagesReadForSelection(spec, new Set(['flow.order-approval']))).toHaveLength(2);
    expect(pagesReadForSelection(spec, new Set(['feature.overview']))).toEqual([]);
  });

  it('words every reason for designers in zh-CN and en without code terms', () => {
    const zh = t(zhCN);
    const english = t(en);
    const pageChanged = describeOutdatedReason({ kind: 'page-changed', file: ORDER_PAGE, fromVersion: V1, toVersion: V2 }, zh);
    expect(pageChanged).toBe('pages/order-list.html 自撰写后有改动');
    expect(pageChanged).not.toMatch(/aaaaaaa|bbbbbbb/);
    expect(describeOutdatedReason({ kind: 'element-missing', file: ORDER_PAGE, elementIds: ['approve-note-input'] }, zh)).toContain('已不在页面中');
    expect(describeOutdatedReason({ kind: 'page-missing', file: ORDER_PAGE }, english)).toBe('The page pages/order-list.html has been deleted');
    expect(describeOutdatedReason({ kind: 'flow-changed', fromDigest: 'a', toDigest: 'b' }, english)).toContain('Flow canvas');
    expect(describeOutdatedReason({ kind: 'state-missing', file: ORDER_PAGE, state: 'drawer-open' }, zh)).toContain('drawer-open');
    const rejected = describeOutdatedReason({ kind: 'section-rejected', issue: 'dangling_element_ref' }, english);
    expect(rejected).toBe('The last update of this section was not accepted: it refers to an element that is not on the page');
    expect(rejected).not.toContain('dangling_element_ref');
    expect(describeSpecIssue('unrequested', zh)).toBe('生成了未请求的内容');
    expect(describeSpecIssue('spec_conflict', english)).toContain('changed while the update was running');
    expect(describeSpecIssue('something_new', zh)).toBe('未通过检查');
    // Rendered wording never carries an internal code or id.
    for (const issue of ['dangling_element_ref', 'unknown_flow_ref', 'spec_too_large', 'unrequested', 'spec_conflict', 'invalid_schema', 'id_mismatch', 'unknown_screen', 'page_missing', 'unsafe_path', 'missing_meta', 'render_failed']) {
      for (const tr of [zh, english]) expect(describeOutdatedReason({ kind: 'section-rejected', issue }, tr)).not.toMatch(/_|[0-9a-f]{40}/);
    }
    expect(describeOutdatedReason({ kind: 'question-answered', questionIds: ['q1', 'q2'] }, zh)).toBe('对话中已回答 2 个问题');
    for (const dict of [zhCN, en]) {
      for (const [key, value] of Object.entries(dict)) {
        if (key.startsWith('projectSpec.')) expect(value, key).not.toMatch(/data-od-id|\bsha\b|fingerprint|JSON|_/);
      }
    }
  });

  it('resolves screens, pins, element targets, missing elements and the page reference', () => {
    const spec = buildFixtureSpec();
    const report = buildFixtureReport(spec);
    const order = screenForNodeId(spec, ORDER_DRAWER_NODE)!;
    expect(order.id).toBe('screen.order-list');
    expect(screenForNodeId(spec, APPROVE_NODE)!.id).toBe('screen.approve');
    // A variant node the spec did not list resolves through its page; an unknown page does not.
    expect(screenForNode(spec, 'page=pages%2Forder-list.html&state=empty&viewport=1440x900', ORDER_PAGE)!.id).toBe('screen.order-list');
    expect(screenForNode(spec, 'page=pages%2Fsettings.html&state=&viewport=1440x900', 'pages/settings.html')).toBeNull();
    expect(pinsForScreen(order)).toEqual([
      { n: 1, elementId: 'status-filter', label: '状态筛选', lost: false },
      { n: 2, elementId: 'approve-note-input', label: '审批意见', lost: false },
    ]);
    expect(pinsForScreen(spec.screens[1]!)).toEqual([]);
    expect(sectionElementTargets(order.sections.rules!)).toEqual([{ elementId: 'approve-note-input', label: '审批意见为空时不能同意。' }]);
    expect(sectionElementTargets(order.sections.fields!)).toEqual([{ elementId: 'approve-note-input', label: '审批意见' }]);
    expect(sectionElementTargets(order.sections.purpose!)).toEqual([]);
    expect(missingElementsByFile(report).get(ORDER_PAGE)).toEqual(new Set(['approve-note-input']));
    expect(screenStateReference(order)).toEqual({ file: ORDER_PAGE, state: null, viewport: { width: 1440, height: 900 } });
  });

  it('hands one-shot intents between viewers and tells subscribers', () => {
    let notified = 0;
    const unsubscribe = subscribeSpecIntents(() => { notified += 1; });
    requestSpecFocus('p1', { nodeId: ORDER_DRAWER_NODE });
    expect(notified).toBe(1);
    expect(consumeSpecFocus('p1')).toEqual({ nodeId: ORDER_DRAWER_NODE });
    expect(consumeSpecFocus('p1')).toBeNull();
    requestElementHighlight('p1', ORDER_PAGE, { odId: 'status-filter', pins: [] });
    expect(consumeElementHighlight('p1', 'other.html')).toBeNull();
    expect(consumeElementHighlight('p1', ORDER_PAGE)).toEqual({ odId: 'status-filter', pins: [] });
    unsubscribe();
    requestSpecFocus('p1', { screenId: 'screen.approve' });
    expect(notified).toBe(2);
  });
});
