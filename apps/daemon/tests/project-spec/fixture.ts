// H4 daemon fixtures: two prototype pages and a spec built against whatever
// Flow/version facts the test learned from the real daemon.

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
} from '@open-design/contracts';

export const ORDER_PAGE = 'pages/order-list.html';
export const APPROVE_PAGE = 'pages/approve.html';
export const GENERATED_AT = '2026-11-02T08:10:00.000Z';

export const ORDER_PAGE_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>订单列表</title><style>body{margin:0;font:14px sans-serif}</style></head>
<body>
<main data-od-id="page" style="padding:40px">
  <select data-od-id="status-filter" data-od-component="core/select" style="display:block;width:200px;height:32px"><option>待审批</option></select>
  <table data-od-id="order-table"><tr><td>#1001</td><td><button data-od-id="approve-btn" data-od-component="core/button">审批</button></td></tr></table>
  <aside data-od-id="detail-drawer" data-od-component="core/drawer">
    <textarea data-od-id="approve-note-input" placeholder="审批意见"></textarea>
    <button data-od-id="agree-btn" data-od-component="core/button">同意</button>
  </aside>
  <a href="approve.html" data-od-id="go-approve">结果</a>
</main>
</body></html>`;

export const APPROVE_PAGE_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>审批结果</title></head>
<body>
<main data-od-id="page">
  <h1 data-od-id="result-title">审批完成</h1>
  <a data-od-id="back-link" href="order-list.html">返回列表</a>
</main>
</body></html>`;

export function envelope<K extends SectionKind>(id: string, kind: K, body: SectionEnvelope<K>['body'], sourceRefs: SectionEnvelope<K>['sourceRefs']): SectionEnvelope<K> {
  const base = { id, kind, body, sourceRefs };
  return { ...base, generatedAt: GENERATED_AT, generatedBy: { runId: 'run_01', agentId: 'claude' }, fingerprint: sectionFingerprint(base as unknown as AnySection) };
}

export interface FixtureFacts {
  projectId: string;
  versionId: string | null;
  flowSourceDigest: string;
  orderNodeId: string;
  approveNodeId: string;
  /** Flow relation from the order page to the approve page, when the Flow found one. */
  edgeId?: string | null;
  fingerprints?: { order?: string; approve?: string };
}

export function buildDaemonFixtureSpec(facts: FixtureFacts): ProjectSpec {
  const order = 'screen.order-list';
  const approve = 'screen.approve';
  const fpOrder = facts.fingerprints?.order ?? 'fp-order-1';
  const fpApprove = facts.fingerprints?.approve ?? 'fp-approve-1';
  const orderRef = (elementIds: string[]) => ({ file: ORDER_PAGE, versionId: facts.versionId, fingerprint: fpOrder, elementIds });
  const approveRef = (elementIds: string[]) => ({ file: APPROVE_PAGE, versionId: facts.versionId, fingerprint: fpApprove, elementIds });
  const spec: Omit<ProjectSpec, 'fingerprint'> = {
    version: PROJECT_SPEC_VERSION,
    projectId: facts.projectId,
    updatedAt: GENERATED_AT,
    meta: { title: '订单审批', summary: '运营在订单列表中筛选并审批待处理订单。', status: 'draft', lang: 'zh-CN', facts: [{ label: '入口', value: '工作台 → 订单' }] },
    flow: envelope('flow.order-approval', 'flow', {
      flowSourceDigest: facts.flowSourceDigest,
      steps: [
        { n: 1, title: '进入订单列表', summary: '默认展示待审批订单。', nodeId: facts.orderNodeId, screenId: order, ...(facts.edgeId ? { via: [facts.edgeId] } : {}) },
        { n: 2, title: '查看结果', summary: '审批完成后看到结果页。', nodeId: facts.approveNodeId, screenId: approve },
      ],
    }, [{ file: ORDER_PAGE, versionId: facts.versionId, fingerprint: fpOrder }, { file: APPROVE_PAGE, versionId: facts.versionId, fingerprint: fpApprove }]),
    overview: envelope(FEATURE_OVERVIEW_SECTION_ID, 'overview', { text: '审批功能让运营在一处完成筛选、查看与决策。' }, []),
    screens: [
      {
        id: order, title: '订单列表', file: ORDER_PAGE, nodeIds: [facts.orderNodeId],
        sections: {
          purpose: envelope(sectionIdFor(order, 'purpose'), 'purpose', { text: '集中处理待审批订单。', userGoal: '快速找到并审批订单' }, [orderRef([])]),
          entryExit: envelope(sectionIdFor(order, 'entryExit'), 'entryExit', {
            entry: [{ text: '从工作台进入', fromNodeId: facts.orderNodeId }],
            exit: [{ text: '同意后进入结果页', toNodeId: facts.approveNodeId, outcome: 'success' }],
          }, [orderRef([])]),
          annotations: envelope(sectionIdFor(order, 'annotations'), 'annotations', {
            snapshot: { id: 'order-list', src: ORDER_PAGE, state: null, selector: null, viewport: { width: 1440, height: 900 } },
            items: [
              { n: 1, elementId: 'status-filter', label: '状态筛选', note: '默认「待审批」。', anchor: 'present' },
              { n: 2, elementId: 'approve-note-input', label: '审批意见', note: '必填。', fieldIds: ['approve-note'], anchor: 'present' },
            ],
          }, [orderRef(['status-filter', 'approve-note-input'])]),
          stateMachine: envelope(sectionIdFor(order, 'stateMachine'), 'stateMachine', {
            entity: '订单',
            states: [{ id: 'pending', label: '待审批', meaning: '等待处理' }, { id: 'approved', label: '已通过', meaning: '通过', terminal: true }],
            events: [{ id: 'agree', label: '同意' }],
            transitions: [{ from: 'pending', event: 'agree', to: 'approved', elementIds: ['agree-btn'] }],
          }, [orderRef(['agree-btn'])]),
          fields: envelope(sectionIdFor(order, 'fields'), 'fields', {
            fields: [{ id: 'approve-note', label: '审批意见', source: 'user-input', required: true, elementId: 'approve-note-input' }],
          }, [orderRef(['approve-note-input'])]),
          rules: envelope(sectionIdFor(order, 'rules'), 'rules', {
            rules: [{ id: 'r1', text: '审批意见为空时不能同意。', kind: 'validation', elementIds: ['approve-note-input', 'agree-btn'], fieldIds: ['approve-note'] }],
          }, [orderRef(['approve-note-input', 'agree-btn'])]),
          acceptance: envelope(sectionIdFor(order, 'acceptance'), 'acceptance', {
            scenarios: [{ id: 'a1', title: '空意见不能同意', given: ['列表已打开'], when: ['点击同意'], then: ['按钮不可点'], ruleIds: ['r1'] }],
          }, [orderRef([])]),
          questions: envelope(sectionIdFor(order, 'questions'), 'questions', { items: [{ id: 'q1', text: '驳回是否需要原因？', status: 'open' }] }, [orderRef([])]),
        },
      },
      {
        id: approve, title: '审批结果', file: APPROVE_PAGE, nodeIds: [facts.approveNodeId],
        sections: {
          purpose: envelope(sectionIdFor(approve, 'purpose'), 'purpose', { text: '告知审批结果。', userGoal: '确认结果并返回' }, [approveRef([])]),
          annotations: envelope(sectionIdFor(approve, 'annotations'), 'annotations', {
            snapshot: { id: 'approve-result', src: APPROVE_PAGE, state: null, selector: null, viewport: { width: 1440, height: 900 } },
            items: [{ n: 1, elementId: 'back-link', label: '返回列表', note: '回到订单列表。', anchor: 'present' }],
          }, [approveRef(['back-link'])]),
        },
      },
    ],
    questions: envelope(GLOBAL_QUESTIONS_SECTION_ID, 'questions', { items: [{ id: 'g1', text: '是否需要批量审批？', status: 'open' }] }, []),
  };
  return { ...spec, fingerprint: specFingerprint(spec) };
}
