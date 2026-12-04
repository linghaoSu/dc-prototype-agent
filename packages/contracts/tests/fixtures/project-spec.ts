// Shared H4 fixture: one spec with two screens over two prototype pages, and
// the Flow facts that describe them. Fingerprints are computed, never typed.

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
  type SpecFlowFacts,
} from '../../src/index.js';

export const ORDER_PAGE = 'pages/order-list.html';
export const APPROVE_PAGE = 'pages/approve.html';
export const V1 = 'a'.repeat(40);
export const GENERATED_AT = '2026-11-02T08:10:00.000Z';

export const ORDER_NODE = 'page=pages%2Forder-list.html&state=&viewport=1440x900';
export const ORDER_DRAWER_NODE = 'page=pages%2Forder-list.html&state=drawer-open&viewport=1440x900';
export const APPROVE_NODE = 'page=pages%2Fapprove.html&state=&viewport=1440x900';
export const EDGE_OPEN = 'edge-0c4f2a9d1e3b7c6a5f8d9e0b';
export const EDGE_SUBMIT = 'edge-1d5a3b8e2f4c9d7a6b5e8f1c';

export const ORDER_PAGE_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>订单列表</title><style>body{margin:0}</style></head>
<body>
<main data-od-id="page">
  <select data-od-id="status-filter" data-od-component="core/select"><option>待审批</option></select>
  <table data-od-id="order-table"><tr><td>#1001</td><td><button data-od-id="approve-btn" data-od-component="core/button">审批</button></td></tr></table>
  <aside data-od-id="detail-drawer" data-od-component="core/drawer">
    <textarea data-od-id="approve-note-input" placeholder="审批意见"></textarea>
    <button data-od-id="agree-btn" data-od-component="core/button">同意</button>
  </aside>
</main>
<script>document.body.dataset.ready='1'</script>
</body></html>`;

export const APPROVE_PAGE_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>审批结果</title></head>
<body>
<main data-od-id="page">
  <h1 data-od-id="result-title">审批完成</h1>
  <a data-od-id="back-link" href="order-list.html">返回列表</a>
</main>
</body></html>`;

export const FLOW_FACTS: SpecFlowFacts = {
  sourceDigest: 'flow-digest-1',
  nodes: [
    { id: ORDER_NODE, file: ORDER_PAGE, state: null, viewport: { width: 1440, height: 900 }, title: '订单列表', sourceDigest: 'x', capture: { status: 'missing', imageUrl: null, capturedDigest: null, capturedAt: null, error: null } },
    { id: ORDER_DRAWER_NODE, file: ORDER_PAGE, state: 'drawer-open', viewport: { width: 1440, height: 900 }, title: '订单列表 · 审批抽屉', sourceDigest: 'x', capture: { status: 'missing', imageUrl: null, capturedDigest: null, capturedAt: null, error: null } },
    { id: APPROVE_NODE, file: APPROVE_PAGE, state: null, viewport: { width: 1440, height: 900 }, title: '审批结果', sourceDigest: 'y', capture: { status: 'missing', imageUrl: null, capturedDigest: null, capturedAt: null, error: null } },
  ],
  edges: [
    { id: EDGE_OPEN, from: ORDER_NODE, to: ORDER_DRAWER_NODE, externalUrl: null, label: '审批', provenance: 'declared', kind: 'state', count: 1, trigger: '审批' },
    { id: EDGE_SUBMIT, from: ORDER_DRAWER_NODE, to: APPROVE_NODE, externalUrl: null, label: '同意', provenance: 'declared', kind: 'primary', count: 1, trigger: '同意' },
  ],
};

export function envelope<K extends SectionKind>(id: string, kind: K, body: SectionEnvelope<K>['body'], sourceRefs: SectionEnvelope<K>['sourceRefs']): SectionEnvelope<K> {
  const base = { id, kind, body, sourceRefs };
  return { ...base, generatedAt: GENERATED_AT, generatedBy: { runId: 'run_01', agentId: 'claude' }, fingerprint: sectionFingerprint(base as unknown as AnySection) };
}

export function withFingerprint(spec: Omit<ProjectSpec, 'fingerprint'> & { fingerprint?: string }): ProjectSpec {
  return { ...spec, fingerprint: specFingerprint(spec) } as ProjectSpec;
}

/** Two screens: the order list (fields / annotations / rules / acceptance / stateMachine / purpose / entryExit / questions) and the approve result (purpose only). */
export function buildFixtureSpec(): ProjectSpec {
  const order = 'screen.order-list';
  const approve = 'screen.approve';
  const orderRef = (elementIds: string[], state?: string) => ({ file: ORDER_PAGE, ...(state ? { state } : {}), versionId: V1, fingerprint: 'fp-order-1', elementIds });
  return withFingerprint({
    version: PROJECT_SPEC_VERSION,
    projectId: 'p_fixture',
    updatedAt: GENERATED_AT,
    meta: {
      title: '订单审批', summary: '运营在订单列表中筛选并审批待处理订单。', status: 'draft', lang: 'zh-CN', owner: '产品组',
      facts: [{ label: '入口', value: '工作台 → 订单' }, { label: '角色', value: '运营、主管' }],
    },
    flow: envelope('flow.order-approval', 'flow', {
      flowSourceDigest: 'flow-digest-1',
      steps: [
        { n: 1, title: '进入订单列表', summary: '默认展示待审批订单。', nodeId: ORDER_NODE, screenId: order, via: [EDGE_OPEN] },
        { n: 2, title: '打开审批抽屉', summary: '点击「审批」查看详情并决定。', nodeId: ORDER_DRAWER_NODE, screenId: order, via: [EDGE_SUBMIT] },
        { n: 3, title: '查看结果', summary: '审批完成后看到结果页。', nodeId: APPROVE_NODE, screenId: approve },
      ],
      branches: [{ from: 2, to: 1, condition: '取消审批', edgeIds: [] }],
    }, [{ file: ORDER_PAGE, versionId: V1, fingerprint: 'fp-order-1' }, { file: APPROVE_PAGE, versionId: V1, fingerprint: 'fp-approve-1' }]),
    overview: envelope(FEATURE_OVERVIEW_SECTION_ID, 'overview', { text: '审批功能让运营在一处完成筛选、查看与决策。\n\n主管可复核。' }, []),
    screens: [
      {
        id: order, title: '订单列表', file: ORDER_PAGE, nodeIds: [ORDER_NODE, ORDER_DRAWER_NODE],
        sections: {
          purpose: envelope(sectionIdFor(order, 'purpose'), 'purpose', { text: '集中处理待审批订单。', userGoal: '快速找到并审批订单', roles: ['运营'] }, [orderRef([])]),
          entryExit: envelope(sectionIdFor(order, 'entryExit'), 'entryExit', {
            entry: [{ text: '从工作台进入', fromNodeId: ORDER_NODE }],
            exit: [{ text: '同意后进入结果页', toNodeId: APPROVE_NODE, edgeIds: [EDGE_SUBMIT], outcome: 'success' }],
          }, [orderRef([])]),
          annotations: envelope(sectionIdFor(order, 'annotations'), 'annotations', {
            snapshot: { id: 'order-list-drawer', src: ORDER_PAGE, state: 'drawer-open', selector: null, viewport: { width: 1440, height: 900 } },
            items: [
              { n: 1, elementId: 'status-filter', label: '状态筛选', note: '默认「待审批」；切换后列表即时刷新。', component: { lib: 'core', name: 'select', displayName: '下拉选择', libDisplayName: 'dao-style' }, anchor: 'present' },
              { n: 2, elementId: 'approve-note-input', label: '审批意见', note: '必填；为空时「同意」不可点。', fieldIds: ['approve-note'], ruleIds: ['r2'], anchor: 'present' },
            ],
          }, [orderRef(['status-filter', 'approve-note-input'], 'drawer-open')]),
          stateMachine: envelope(sectionIdFor(order, 'stateMachine'), 'stateMachine', {
            entity: '订单',
            states: [
              { id: 'pending', label: '待审批', meaning: '等待运营处理' },
              { id: 'approved', label: '已通过', meaning: '审批通过', terminal: true },
              { id: 'rejected', label: '已驳回', meaning: '审批未通过', terminal: true },
            ],
            events: [{ id: 'agree', label: '同意' }, { id: 'reject', label: '驳回' }],
            transitions: [
              { from: 'pending', event: 'agree', to: 'approved', guard: '意见已填写', elementIds: ['agree-btn'] },
              { from: 'pending', event: 'reject', to: 'rejected' },
            ],
          }, [orderRef(['agree-btn'])]),
          fields: envelope(sectionIdFor(order, 'fields'), 'fields', {
            fields: [
              { id: 'approve-note', label: '审批意见', source: 'user-input', required: true, format: '文本，≤200 字', example: '金额与合同一致，同意。', elementId: 'approve-note-input' },
              { id: 'order-status', label: '订单状态', source: 'system', required: true, elementId: 'status-filter', component: { lib: 'core', name: 'select', displayName: '下拉选择', libDisplayName: 'dao-style' } },
            ],
          }, [orderRef(['approve-note-input', 'status-filter'], 'drawer-open')]),
          rules: envelope(sectionIdFor(order, 'rules'), 'rules', {
            rules: [
              { id: 'r1', text: '只有运营角色可以审批。', kind: 'permission' },
              { id: 'r2', text: '审批意见为空时不能同意。', kind: 'validation', elementIds: ['approve-note-input', 'agree-btn'], fieldIds: ['approve-note'] },
            ],
          }, [orderRef(['approve-note-input', 'agree-btn'])]),
          acceptance: envelope(sectionIdFor(order, 'acceptance'), 'acceptance', {
            scenarios: [{ id: 'a1', title: '空意见不能同意', given: ['抽屉已打开'], when: ['意见为空', '点击同意'], then: ['按钮不可点'], ruleIds: ['r2'], stateIds: ['pending'] }],
          }, [orderRef([])]),
          questions: envelope(sectionIdFor(order, 'questions'), 'questions', {
            items: [{ id: 'q1', text: '驳回是否需要填写原因？', status: 'open' }],
          }, [orderRef([])]),
        },
      },
      {
        id: approve, title: '审批结果', file: APPROVE_PAGE, nodeIds: [APPROVE_NODE],
        sections: {
          purpose: envelope(sectionIdFor(approve, 'purpose'), 'purpose', { text: '告知审批结果。', userGoal: '确认结果并返回' }, [{ file: APPROVE_PAGE, versionId: V1, fingerprint: 'fp-approve-1' }]),
          annotations: envelope(sectionIdFor(approve, 'annotations'), 'annotations', {
            snapshot: { id: 'approve-result', src: APPROVE_PAGE, state: null, selector: null, viewport: { width: 1440, height: 900 } },
            items: [{ n: 1, elementId: 'back-link', label: '返回列表', note: '回到订单列表并保留筛选。', anchor: 'present' }],
          }, [{ file: APPROVE_PAGE, versionId: V1, fingerprint: 'fp-approve-1', elementIds: ['back-link'] }]),
        },
      },
    ],
    questions: envelope(GLOBAL_QUESTIONS_SECTION_ID, 'questions', {
      items: [{ id: 'g1', text: '是否需要批量审批？', status: 'open' }, { id: 'g2', text: '审批超时是否自动驳回？', status: 'answered', answer: '否', answeredVia: 'manual' }],
    }, []),
  });
}

export function elementIdsFor(pages: Record<string, string>): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const [file, html] of Object.entries(pages)) {
    const ids = new Set<string>();
    for (const m of html.matchAll(/data-od-id="([^"]+)"/g)) ids.add(m[1]!);
    out.set(file, ids);
  }
  return out;
}
