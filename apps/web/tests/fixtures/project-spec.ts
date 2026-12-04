// H4 web fixture: a compact spec (two screens over two pages) and an outdated
// report for it, built from the public contracts helpers so fingerprints are
// computed, never typed.

import {
  FEATURE_OVERVIEW_SECTION_ID,
  GLOBAL_QUESTIONS_SECTION_ID,
  PROJECT_SPEC_VERSION,
  sectionFingerprint,
  sectionIdFor,
  specFingerprint,
  type AnySection,
  type ProjectSpec,
  type SectionEnvelope,
  type SectionKind,
  type SpecOutdatedReport,
} from '@open-design/contracts';

export const ORDER_PAGE = 'pages/order-list.html';
export const APPROVE_PAGE = 'pages/approve.html';
export const V1 = 'a'.repeat(40);
export const V2 = 'b'.repeat(40);
export const ORDER_NODE = 'page=pages%2Forder-list.html&state=&viewport=1440x900';
export const ORDER_DRAWER_NODE = 'page=pages%2Forder-list.html&state=drawer-open&viewport=1440x900';
export const APPROVE_NODE = 'page=pages%2Fapprove.html&state=&viewport=1440x900';
const GENERATED_AT = '2026-11-02T08:10:00.000Z';

export function envelope<K extends SectionKind>(id: string, kind: K, body: SectionEnvelope<K>['body'], sourceRefs: SectionEnvelope<K>['sourceRefs']): SectionEnvelope<K> {
  const base = { id, kind, body, sourceRefs };
  return { ...base, generatedAt: GENERATED_AT, generatedBy: { runId: 'run_01', agentId: 'claude' }, fingerprint: sectionFingerprint(base as unknown as AnySection) };
}

export function buildFixtureSpec(): ProjectSpec {
  const order = 'screen.order-list';
  const approve = 'screen.approve';
  const orderRef = (elementIds: string[], state?: string) => ({ file: ORDER_PAGE, ...(state ? { state } : {}), versionId: V1, fingerprint: 'fp-order-1', elementIds });
  const spec: Omit<ProjectSpec, 'fingerprint'> = {
    version: PROJECT_SPEC_VERSION,
    projectId: 'p_fixture',
    updatedAt: GENERATED_AT,
    meta: { title: '订单审批', summary: '运营在订单列表中筛选并审批待处理订单。', status: 'draft', lang: 'zh-CN', facts: [] },
    flow: envelope('flow.order-approval', 'flow', {
      flowSourceDigest: 'flow-digest-1',
      steps: [
        { n: 1, title: '进入订单列表', summary: '默认展示待审批订单。', nodeId: ORDER_NODE, screenId: order },
        { n: 2, title: '打开审批抽屉', summary: '点击「审批」查看详情并决定。', nodeId: ORDER_DRAWER_NODE, screenId: order },
        { n: 3, title: '查看结果', summary: '审批完成后看到结果页。', nodeId: APPROVE_NODE, screenId: approve },
      ],
    }, [{ file: ORDER_PAGE, versionId: V1, fingerprint: 'fp-order-1' }, { file: APPROVE_PAGE, versionId: V1, fingerprint: 'fp-approve-1' }]),
    overview: envelope(FEATURE_OVERVIEW_SECTION_ID, 'overview', { text: '审批功能让运营在一处完成筛选、查看与决策。' }, []),
    screens: [
      {
        id: order, title: '订单列表', file: ORDER_PAGE, nodeIds: [ORDER_NODE, ORDER_DRAWER_NODE],
        sections: {
          purpose: envelope(sectionIdFor(order, 'purpose'), 'purpose', { text: '集中处理待审批订单。', userGoal: '快速找到并审批订单' }, [orderRef([])]),
          annotations: envelope(sectionIdFor(order, 'annotations'), 'annotations', {
            snapshot: { id: 'order-list-drawer', src: ORDER_PAGE, state: 'drawer-open', selector: null, viewport: { width: 1440, height: 900 } },
            items: [
              { n: 1, elementId: 'status-filter', label: '状态筛选', note: '默认「待审批」。', anchor: 'present' },
              { n: 2, elementId: 'approve-note-input', label: '审批意见', note: '必填。', fieldIds: ['approve-note'], anchor: 'present' },
            ],
          }, [orderRef(['status-filter', 'approve-note-input'], 'drawer-open')]),
          fields: envelope(sectionIdFor(order, 'fields'), 'fields', {
            fields: [{ id: 'approve-note', label: '审批意见', source: 'user-input', required: true, elementId: 'approve-note-input' }],
          }, [orderRef(['approve-note-input'], 'drawer-open')]),
          rules: envelope(sectionIdFor(order, 'rules'), 'rules', {
            rules: [{ id: 'r2', text: '审批意见为空时不能同意。', kind: 'validation', elementIds: ['approve-note-input'], fieldIds: ['approve-note'] }],
          }, [orderRef(['approve-note-input'])]),
          acceptance: envelope(sectionIdFor(order, 'acceptance'), 'acceptance', {
            scenarios: [{ id: 'a1', title: '空意见不能同意', given: ['抽屉已打开'], when: ['点击同意'], then: ['按钮不可点'] }],
          }, [orderRef([])]),
          questions: envelope(sectionIdFor(order, 'questions'), 'questions', {
            items: [{ id: 'q1', text: '驳回是否需要填写原因？', status: 'answered', answer: '需要', answeredVia: 'manual' }],
          }, [orderRef([])]),
        },
      },
      {
        id: approve, title: '审批结果', file: APPROVE_PAGE, nodeIds: [APPROVE_NODE], retired: true,
        sections: {
          purpose: envelope(sectionIdFor(approve, 'purpose'), 'purpose', { text: '告知审批结果。', userGoal: '确认结果并返回' }, [{ file: APPROVE_PAGE, versionId: V1, fingerprint: 'fp-approve-1' }]),
        },
      },
    ],
    questions: envelope(GLOBAL_QUESTIONS_SECTION_ID, 'questions', { items: [{ id: 'g1', text: '是否需要批量审批？', status: 'open' }] }, []),
  };
  return { ...spec, fingerprint: specFingerprint(spec) };
}

/** The order page moved to V2 and lost `approve-note-input`; `fields` suggests `rules`/`acceptance`/`annotations`. */
export function buildFixtureReport(spec: ProjectSpec): SpecOutdatedReport {
  return {
    specFingerprint: spec.fingerprint,
    workingVersionId: V2,
    flowSourceDigest: 'flow-digest-1',
    computedAt: '2026-11-02T09:00:00.000Z',
    newScreens: [{ nodeIds: ['page=pages%2Fsettings.html&state=&viewport=1440x900'], file: 'pages/settings.html', title: '设置' }],
    sections: [
      { id: 'screen.order-list.fields', screenId: 'screen.order-list', kind: 'fields',
        reasons: [
          { kind: 'page-changed', file: ORDER_PAGE, fromVersion: V1, toVersion: V2 },
          { kind: 'element-missing', file: ORDER_PAGE, elementIds: ['approve-note-input'] },
        ],
        suggestedWith: ['screen.order-list.rules', 'screen.order-list.acceptance', 'screen.order-list.annotations'] },
      { id: 'screen.order-list.annotations', screenId: 'screen.order-list', kind: 'annotations',
        reasons: [{ kind: 'element-missing', file: ORDER_PAGE, elementIds: ['approve-note-input'] }] },
      { id: 'screen.order-list.rules', screenId: 'screen.order-list', kind: 'rules', reasons: [] },
      { id: 'screen.order-list.acceptance', screenId: 'screen.order-list', kind: 'acceptance', reasons: [] },
      { id: 'screen.approve.purpose', screenId: 'screen.approve', kind: 'purpose', reasons: [{ kind: 'page-missing', file: APPROVE_PAGE }] },
    ],
  };
}
