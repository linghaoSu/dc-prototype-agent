import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceCollabContext } from '@open-design/contracts';
import { formatWorkbenchChatText } from '../../src/workbench/components/ContextPanel';
import { matchesFeishuWrite } from '../../src/workbench/requirement-draft';

import {
  FeishuWorkbenchError,
  checkRequirementFeishuDrift,
  fetchFeishuGate,
  fetchProjectFeishuTarget,
  fetchRequirementComments,
  fetchRequirementFeishuDoc,
  fetchRequirementFeishuRefs,
  postRequirementComment,
  previewRequirementFeishuWrite,
  resolveRequirementComment,
  updateProjectFeishuTarget,
  writeRequirementFeishuDoc,
} from '../../src/providers/feishu-workbench';
import { loadWorkbenchCheckpoints } from '../../src/providers/requirements-doc';
import {
  MAX_CHECKPOINTS_PER_REQ,
  WORKBENCH_PREFS_STORAGE_KEY,
  buildIntakeProposal,
  createCheckpoint,
  loadPersistedWorkbenchPrefs,
  matchSmartReferences,
  rollbackToCheckpoint,
  savePersistedWorkbenchPrefs,
  syncPrototypeDataFromSections,
  tr,
  validatePrdCompleteness,
  type CheckpointStore,
} from '../../src/workbench/checkpoint-store';
import type {
  FeatureGroup,
  ProjectSummary,
  PrototypeScreen,
  RequirementItem,
  RequirementSection,
  WorkbenchRoute,
} from '../../src/workbench/types';
import {
  buildWorkbenchPath,
  parseWorkbenchRoute,
} from '../../src/workbench/workbench-router';

function makeSections(): RequirementSection[] {
  return [
    {
      id: 'sec-goal',
      key: 'goal',
      title: { zh: '业务目标', en: 'Business Goal' },
      body: {
        zh: '统一管理多集群配额审批与容量告警。',
        en: 'Unify multi-cluster quota approval and capacity alerting.',
      },
      keywords: ['goal', 'quota'],
    },
    {
      id: 'sec-rules',
      key: 'rules',
      title: { zh: '核心业务规则', en: 'Business Rules' },
      body: {
        zh: '列表每页展示 50 条记录；单次最大导出 2000 条；超限阈值 85%。',
        en: 'Show 50 items per page; max export 2000 rows; alert threshold 85%.',
      },
      keywords: ['rules', 'pagination'],
    },
    {
      id: 'sec-edge',
      key: 'edge_cases',
      title: { zh: '边界条件与异常', en: 'Edge Cases' },
      body: {
        zh: '请求超时 5000 ms 自动降级展示缓存，并允许用户手动重试。',
        en: 'Timeout after 5000 ms falls back to cached state with manual retry.',
      },
    },
    {
      id: 'sec-perm',
      key: 'permissions',
      title: { zh: '角色权限控制', en: 'Permissions' },
      body: {
        zh: '管理员可审批与修改配额；只读成员仅能查看与评论。',
        en: 'Admins approve and edit quotas; readonly members can view and comment.',
      },
    },
    {
      id: 'sec-ac',
      key: 'acceptance',
      title: { zh: '验收标准', en: 'Acceptance Criteria' },
      body: {
        zh: '1. 审批响应延迟 < 300 ms。\n2. 通过端到端回归测试。',
        en: '1. Approval latency < 300 ms.\n2. Passes E2E regression tests.',
      },
    },
  ];
}

function makeScreen(overrides: Partial<PrototypeScreen> = {}): PrototypeScreen {
  return {
    id: 'scr-quota-list',
    projectId: 'proj-1',
    reqId: 'req-quota',
    name: { zh: '配额列表与筛选抽屉', en: 'Quota List & Filter Drawer' },
    description: { zh: '支持按集群筛选配额并滑出详情抽屉。', en: 'Filter quotas by cluster with slide-over drawer.' },
    status: 'aligned',
    kind: 'screen',
    dependencies: [{ reqId: 'req-quota', appliedVersion: 1, sectionIds: ['sec-rules'] }],
    dataSchema: {
      columns: [
        { zh: '配置项', en: 'Field' },
        { zh: '约束值', en: 'Constraint' },
        { zh: '说明', en: 'Detail' },
      ],
      rows: [
        {
          id: 'page-size',
          label: { zh: '每页条数', en: 'Page size' },
          value: { zh: '20 条', en: '20 items' },
          reqId: 'req-quota',
          sectionId: 'sec-rules',
          detail: { zh: '列表分页默认值', en: 'Default table page size' },
        },
        {
          id: 'alert-threshold',
          label: { zh: '超限阈值', en: 'Alert threshold' },
          value: { zh: '80 %', en: '80 %' },
          reqId: 'req-quota',
          sectionId: 'sec-rules',
          detail: { zh: '触发容量告警百分比', en: 'Capacity alert percentage' },
        },
      ],
    },
    ...overrides,
  };
}

function makeProject(): ProjectSummary {
  return {
    id: 'proj-1',
    name: { zh: '云原生控制面', en: 'Cloud Control Plane' },
    deptId: 'dept-infra',
    repoSlug: 'infra/control-plane',
    feishuTarget: {
      spaceId: 'spc_123',
      spaceName: '研发文档空间',
      parentNodeToken: 'wikcn_parent',
      folderLabel: '研发文档空间 / 控制面需求',
    },
    reviewingCount: 1,
    outdatedScreensCount: 0,
    generatingCount: 0,
    updatedAt: '2026-12-01T00:00:00Z',
  };
}

describe('checkpoint-store: tr & checkpoints', () => {
  it('resolves localized text with empty fallback', () => {
    expect(tr({ zh: '中文', en: 'English' }, 'zh')).toBe('中文');
    expect(tr({ zh: '中文', en: 'English' }, 'en')).toBe('English');
    expect(tr({ zh: '仅中文', en: '' }, 'en')).toBe('仅中文');
    expect(tr({ zh: '', en: 'English only' }, 'zh')).toBe('English only');
  });

  it('creates immutable deep-cloned checkpoints capped at 30 per requirement', () => {
    let store: CheckpointStore = {};
    const sections = makeSections();
    const protoData = { 'scr-quota-list': { pageSize: 50 } };

    const first = createCheckpoint(store, {
      projectId: 'proj-1',
      reqId: 'req-1',
      label: 'Before AI edit #1',
      sections,
      prototypeData: protoData,
      feishuSynced: true,
    });

    // Mutate inputs after checkpoint creation; stored snapshot must remain untouched.
    sections[0]!.body.zh = 'MUTATED';
    protoData['scr-quota-list']!.pageSize = 999;

    expect(store['req-1']).toBeUndefined();
    expect(first.store['req-1']).toHaveLength(1);
    expect(first.store['req-1']?.[0]?.sections[0]?.body.zh).toBe('统一管理多集群配额审批与容量告警。');
    expect(first.store['req-1']?.[0]?.prototypeData['scr-quota-list']?.pageSize).toBe(50);

    store = first.store;
    for (let i = 2; i <= MAX_CHECKPOINTS_PER_REQ + 5; i += 1) {
      store = createCheckpoint(store, {
        projectId: 'proj-1',
        reqId: 'req-1',
        label: `CP #${i}`,
        sections: makeSections(),
        prototypeData: { 'scr-quota-list': { pageSize: i } },
        feishuSynced: false,
      }).store;
    }

    const list = store['req-1'] ?? [];
    expect(list).toHaveLength(MAX_CHECKPOINTS_PER_REQ);
    expect(list[0]?.label).toBe(`CP #${MAX_CHECKPOINTS_PER_REQ + 5}`);
    expect(list[MAX_CHECKPOINTS_PER_REQ - 1]?.label).toBe('CP #6');
  });

  it('rolls back cleanly, restores deep clones, and marks newer checkpoints without losing history', () => {
    let store: CheckpointStore = {};
    const cp1 = createCheckpoint(store, {
      projectId: 'proj-1',
      reqId: 'req-1',
      label: 'v1 baseline',
      sections: makeSections().slice(0, 2),
      prototypeData: { 'scr-1': { limit: 10 } },
      feishuSynced: true,
    });
    store = cp1.store;

    const cp2 = createCheckpoint(store, {
      projectId: 'proj-1',
      reqId: 'req-1',
      label: 'AI rewrite',
      sections: makeSections().slice(0, 3),
      prototypeData: { 'scr-1': { limit: 25 } },
      feishuSynced: false,
    });
    store = cp2.store;

    const cp3 = createCheckpoint(store, {
      projectId: 'proj-1',
      reqId: 'req-1',
      label: 'Latest edit',
      sections: makeSections(),
      prototypeData: { 'scr-1': { limit: 50 } },
      feishuSynced: false,
    });
    store = cp3.store;

    const rolled = rollbackToCheckpoint(store, 'req-1', cp1.checkpoint.id);
    expect(rolled).not.toBeNull();
    if (!rolled) return;

    expect(rolled.sections).toHaveLength(2);
    expect(rolled.prototypeData['scr-1']?.limit).toBe(10);
    expect(rolled.checkpoint.id).toBe(cp1.checkpoint.id);

    const updatedHistory = rolled.store['req-1'] ?? [];
    expect(updatedHistory).toHaveLength(3);
    expect(updatedHistory[0]?.rolledBack).toBe(true);
    expect(updatedHistory[1]?.rolledBack).toBe(true);
    expect(updatedHistory[2]?.rolledBack).toBe(false);

    // Mutating restored payload must not alter stored history.
    rolled.sections[0]!.body.zh = 'TAMPERED';
    expect(rolled.store['req-1']?.[2]?.sections[0]?.body.zh).toBe('统一管理多集群配额审批与容量告警。');

    expect(rollbackToCheckpoint(store, 'req-1', 'missing-id')).toBeNull();
    expect(rollbackToCheckpoint(store, 'unknown-req', cp1.checkpoint.id)).toBeNull();
  });
});

describe('checkpoint-store: PRD completeness & data-driven sync', () => {
  it('validates 5 PRD completeness dimensions accurately', () => {
    const full = validatePrdCompleteness(makeSections());
    expect(full.score).toBe(100);
    expect(full.passed).toBe(true);
    expect(full.missingChecks).toEqual([]);

    const partial = validatePrdCompleteness(makeSections().slice(0, 3));
    expect(partial.score).toBe(60);
    expect(partial.passed).toBe(false);
    expect(partial.missingChecks.map((m) => m.key)).toEqual(['permissions', 'acceptance']);

    const empty = validatePrdCompleteness([
      { id: 's1', key: 'goal', title: { zh: '目标', en: 'Goal' }, body: { zh: '  ', en: '' } },
    ]);
    expect(empty.score).toBe(0);
    expect(empty.passed).toBe(false);
    expect(empty.missingChecks).toHaveLength(5);
  });

  it('extracts numeric thresholds and field rules into screen fixture overrides without template edits', () => {
    const screen = makeScreen();
    const sections = makeSections();
    const overrides = syncPrototypeDataFromSections(screen, sections);

    expect(overrides.screenId).toBe('scr-quota-list');
    expect(overrides['page-size']).toBe(50);
    expect(overrides['alert-threshold']).toBe(85);
    expect(overrides.thresholds).toBeTypeOf('object');
    expect(overrides.rules).toBeTypeOf('object');

    const rows = overrides.rows as Record<string, { value: string; numericValue?: number }>;
    expect(rows['page-size']?.value).toBe('50 条');
    expect(rows['page-size']?.numericValue).toBe(50);
    expect(rows['alert-threshold']?.value).toBe('85 %');
    expect(rows['alert-threshold']?.numericValue).toBe(85);
  });
});

describe('checkpoint-store: smart references & intake proposal', () => {
  it('scores and returns top 2-4 SmartReferenceItems across existing screens and built-in patterns', () => {
    const screens = [
      makeScreen({ id: 'scr-list', reqId: 'req-other' }),
      makeScreen({
        id: 'scr-metrics',
        reqId: 'req-obs',
        name: { zh: 'SLO 监控指标大盘', en: 'SLO Metrics Dashboard' },
        description: { zh: '展示趋势图表与下钻告警明细。', en: 'Trend charts and alert drilldown.' },
      }),
    ];

    const refs = matchSmartReferences('配置配额列表筛选与详情抽屉', screens, 'req-current');
    expect(refs.length).toBeGreaterThanOrEqual(2);
    expect(refs.length).toBeLessThanOrEqual(4);
    expect(refs[0]?.kind).toBe('existing_screen');
    expect(refs[0]?.screenId).toBe('scr-list');
    expect(refs.some((r) => r.selected)).toBe(true);

    const tplOnly = matchSmartReferences('版本对比 diff 回滚确认弹窗', [], undefined, [
      {
        id: 'tpl-version-compare-modal',
        kind: 'template',
        title: { zh: '版本对比弹窗', en: 'Version Compare Modal' },
        description: { zh: '', en: '' },
        matchReason: { zh: '', en: '' },
        layoutHint: 'version-compare-modal',
        selected: true,
      },
    ]);
    expect(tplOnly.length).toBe(4);
    expect(tplOnly[0]?.id).toBe('tpl-version-compare-modal');
    expect(tplOnly[0]?.selected).toBe(true);
  });

  it('builds intake proposals recommending merge_existing, new_in_group, or new_group', () => {
    const project = makeProject();
    const groups: FeatureGroup[] = [
      { id: 'grp-quota', projectId: 'proj-1', name: { zh: '配额与资源治理', en: 'Quota & Governance' }, order: 1 },
      { id: 'grp-audit', projectId: 'proj-1', name: { zh: '安全审计日志', en: 'Security Audit Log' }, order: 2 },
    ];
    const requirements: RequirementItem[] = [
      {
        id: 'req-quota-approval',
        projectId: 'proj-1',
        groupId: 'grp-quota',
        title: { zh: '多集群配额审批流', en: 'Multi-cluster Quota Approval Flow' },
        status: 'draft',
        currentVersion: null,
        feishuDocToken: null,
        feishuUrl: null,
        feishuTitle: null,
        updatedAt: '2026-12-01T00:00:00Z',
        draftSections: makeSections(),
        draftPrototypeData: {},
        versions: [],
      },
    ];
    const screens = [makeScreen()];

    const mergeProposal = buildIntakeProposal(
      '优化多集群配额审批流的超限阈值与批量驳回规则',
      project,
      groups,
      requirements,
      screens,
    );
    expect(mergeProposal.recommendedStrategy).toBe('merge_existing');
    expect(mergeProposal.targetReqId).toBe('req-quota-approval');
    expect(mergeProposal.targetGroupId).toBe('grp-quota');
    expect(mergeProposal.feishuFolder).toBe('研发文档空间 / 控制面需求');

    const groupProposal = buildIntakeProposal(
      '新增安全审计日志导出与检索能力',
      project,
      groups,
      requirements,
      screens,
    );
    expect(groupProposal.recommendedStrategy).toBe('new_in_group');
    expect(groupProposal.targetGroupId).toBe('grp-audit');
    expect(groupProposal.targetReqId).toBeUndefined();

    const newGroupProposal = buildIntakeProposal(
      'Build billing invoice reconciliation dashboard',
      { ...project, feishuTarget: null },
      groups,
      requirements,
      screens,
    );
    expect(newGroupProposal.recommendedStrategy).toBe('new_group');
    expect(newGroupProposal.newGroupName).toBeDefined();
    expect(newGroupProposal.feishuFolder).toBe('云原生控制面 / 需求草稿');
    expect(newGroupProposal.draftSections).toMatchObject([{
      key: 'goal',
      body: {
        zh: 'Build billing invoice reconciliation dashboard',
        en: 'Build billing invoice reconciliation dashboard',
      },
    }]);
    expect(newGroupProposal.references.length).toBeGreaterThanOrEqual(2);
  });
});

describe('checkpoint-store: persisted workbench prefs', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns defaults safely in SSR (without window) and persists in browser storage', () => {
    vi.stubGlobal('window', undefined);
    expect(loadPersistedWorkbenchPrefs()).toEqual({
      locale: 'en',
      theme: 'light',
      sidebarCollapsed: false,
      contextPanelTab: 'ai',
    });
    expect(savePersistedWorkbenchPrefs({ locale: 'en' }).locale).toBe('en');

    const bag = new Map<string, string>();
    const localStorageMock = {
      getItem: (k: string) => bag.get(k) ?? null,
      setItem: (k: string, v: string) => { bag.set(k, v); },
      removeItem: (k: string) => { bag.delete(k); },
      clear: () => { bag.clear(); },
      key: () => null,
      length: 0,
    };
    vi.stubGlobal('window', { localStorage: localStorageMock });

    const saved = savePersistedWorkbenchPrefs({
      locale: 'en',
      theme: 'dark',
      sidebarCollapsed: true,
      contextPanelTab: 'annotations',
      lastProjectId: 'proj-9',
    });
    expect(saved.theme).toBe('dark');
    expect(loadPersistedWorkbenchPrefs()).toEqual(saved);

    bag.set(WORKBENCH_PREFS_STORAGE_KEY, '{corrupted json');
    expect(loadPersistedWorkbenchPrefs().locale).toBe('en');
  });
});

describe('workbench-router: parseWorkbenchRoute & buildWorkbenchPath', () => {
  it('round-trips all workbench routes cleanly', () => {
    const cases: WorkbenchRoute[] = [
      { page: 'workbench' },
      { page: 'project', projectId: 'proj-alpha' },
      { page: 'project', projectId: 'proj-alpha', view: 'prototype' },
      { page: 'project', projectId: 'proj-alpha', view: 'prototype', screenId: 'flow pages/index.html' },
      { page: 'intake', projectId: 'proj-alpha' },
      { page: 'intake', projectId: 'proj-alpha', initialPrompt: '新增审批流' },
      {
        page: 'requirement',
        projectId: 'proj-alpha',
        reqId: 'req-1',
        mode: 'prototype',
        version: 3,
        screenId: 'scr-list',
        contextTab: 'annotations',
      },
      {
        page: 'requirement',
        projectId: 'proj-alpha',
        reqId: 'req-1',
        mode: 'document',
        version: 'draft',
        contextTab: 'ai',
      },
      { page: 'memory' },
      { page: 'memory', projectId: 'proj-alpha' },
      { page: 'automation', projectId: 'proj-alpha' },
      { page: 'settings', section: 'feishu' },
      { page: 'settings', section: 'feishu', projectId: 'team project' },
    ];

    for (const route of cases) {
      const url = buildWorkbenchPath(route);
      const [pathname = '/', search = ''] = url.split('?');
      expect(parseWorkbenchRoute(pathname, search)).toEqual(route);
    }
  });

  it('normalizes defaults and invalid parameters gracefully', () => {
    expect(parseWorkbenchRoute('/projects/p%201/req/r%202/', '?mode=bad&version=0&tab=bad')).toEqual({
      page: 'requirement',
      projectId: 'p 1',
      reqId: 'r 2',
      mode: 'document',
      version: 'draft',
      contextTab: 'ai',
    });
    expect(parseWorkbenchRoute('/settings', '?section=unknown')).toEqual({ page: 'settings' });
    expect(parseWorkbenchRoute('/unknown/path')).toEqual({ page: 'workbench' });
  });
});

it('preserves an abort while reading a successful checkpoint response', async () => {
  const controller = new AbortController();
  const abortError = new DOMException('Response body aborted', 'AbortError');
  const response = new Response('{}');
  vi.spyOn(response, 'json').mockImplementationOnce(async () => {
    controller.abort(abortError);
    throw abortError;
  });
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response);
  try {
    await expect(loadWorkbenchCheckpoints('project', 'requirement', controller.signal)).rejects.toBe(abortError);
  } finally {
    fetchMock.mockRestore();
  }
});

describe('Feishu draft verification', () => {
  const doc = { docToken: 'requirement' };
  const section = { heading: '列表', level: 2, key: 'list', headingBlockId: 'a', fp: 'content' };
  const write = { revision: 7, feishu: doc, doc, contentSha256: 'draft', sections: [section] };
  const read = { ...write, revision: 8, markdown: '## 列表' };

  it('accepts the same body or a normalized document with unchanged remote sections', () => {
    expect(matchesFeishuWrite(write, read)).toBe(true);
    expect(matchesFeishuWrite(write, { ...read, contentSha256: 'normalized' })).toBe(true);
  });

  it('rejects a stale or different document even when the body matches', () => {
    expect(matchesFeishuWrite(write, { ...read, revision: 6 })).toBe(false);
    expect(matchesFeishuWrite(write, { ...read, doc: { docToken: 'other' } })).toBe(false);
    expect(matchesFeishuWrite(write, { ...read, markdown: '' })).toBe(false);
    expect(matchesFeishuWrite(write, { ...read, contentSha256: 'other', sections: [{ ...section, fp: 'new' }] })).toBe(false);
    expect(matchesFeishuWrite({ ...write, sections: [] }, { ...read, contentSha256: 'other', sections: [] })).toBe(false);
  });
});

describe('feishu-workbench provider: HTTP helpers & error handling', () => {
  const workspaceContext: WorkspaceCollabContext = {
    workspaceId: 'ws-1',
    workspaceType: 'team',
    workspaceMemberId: 'mem-1',
    role: 'member',
    gitlabAccessLevel: 30,
    lifecycleState: 'active',
    memberStatus: 'active',
    permissions: {
      canManageMembers: false,
      canInviteMembers: false,
      canShareProjects: true,
      canWriteSyncedFiles: true,
      canViewWorkspaceSettings: true,
      canManageSharedResources: false,
    },
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('calls every Feishu workbench route with expected path, method, headers, and body', async () => {
    const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
      async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await fetchFeishuGate();
    await fetchFeishuGate('confirm');
    await fetchProjectFeishuTarget('p1', workspaceContext);
    await updateProjectFeishuTarget('p1', { spaceId: 'sp1', parentNodeToken: 'nd1' }, workspaceContext);
    await fetchRequirementFeishuDoc('p1', 'r1');
    await previewRequirementFeishuWrite('p1', 'r1', { fromDraft: true });
    await writeRequirementFeishuDoc('p1', 'r1', { fromDraft: true, writeId: 'w1' });
    await fetchRequirementFeishuRefs('p1', 'r1');
    await checkRequirementFeishuDrift('p1', 'r1', { changedSectionIds: ['sec-1'] });
    await fetchRequirementComments('p1', 'r1', 'all');
    await postRequirementComment('p1', 'r1', { text: 'LGTM' });
    await resolveRequirementComment('p1', 'r1', 'c-1', false);

    const calls = fetchMock.mock.calls.map(([url, init]) => ({
      url: String(url),
      method: init?.method,
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    }));

    expect(calls[0]).toMatchObject({ url: '/api/user/feishu/gate', method: 'GET' });
    expect(calls[1]).toMatchObject({ url: '/api/user/feishu/gate?op=confirm', method: 'GET' });
    expect(calls[2]?.url).toBe('/api/projects/p1/feishu/target?workspaceId=ws-1&workspaceMemberId=mem-1');
    expect(calls[2]?.headers['x-od-workspace-id']).toBe('ws-1');
    expect(calls[2]?.headers['x-od-workspace-member-id']).toBe('mem-1');
    expect(calls[3]).toMatchObject({
      url: '/api/projects/p1/feishu/target?workspaceId=ws-1&workspaceMemberId=mem-1',
      method: 'PUT',
      body: { spaceId: 'sp1', parentNodeToken: 'nd1' },
    });
    expect(calls[4]).toMatchObject({ url: '/api/projects/p1/requirements/r1/feishu/doc', method: 'GET' });
    expect(calls[5]).toMatchObject({
      url: '/api/projects/p1/requirements/r1/feishu/preview',
      method: 'POST',
      body: { fromDraft: true },
    });
    expect(calls[6]).toMatchObject({
      url: '/api/projects/p1/requirements/r1/feishu/write',
      method: 'POST',
      body: { fromDraft: true, writeId: 'w1' },
    });
    expect(calls[7]).toMatchObject({ url: '/api/projects/p1/requirements/r1/feishu/refs', method: 'GET' });
    expect(calls[8]).toMatchObject({
      url: '/api/projects/p1/requirements/r1/feishu/refs/drift',
      method: 'POST',
      body: { changedSectionIds: ['sec-1'] },
    });
    expect(calls[9]).toMatchObject({ url: '/api/projects/p1/requirements/r1/comments?solved=all', method: 'GET' });
    expect(calls[10]).toMatchObject({
      url: '/api/projects/p1/requirements/r1/comments',
      method: 'POST',
      body: { text: 'LGTM' },
    });
    expect(calls[11]).toMatchObject({
      url: '/api/projects/p1/requirements/r1/comments/c-1/resolve',
      method: 'POST',
      body: { solved: false },
    });
  });

  it('throws typed FeishuWorkbenchError with code, status, message, and details on non-OK responses', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            error: {
              code: 'FEISHU_NEEDS_AUTH',
              message: 'Please scan QR code to authorize write scopes',
              details: { missingScopes: ['docx:document:write_only'], reason: 'missing_scope' },
            },
          }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        ),
      ),
    );

    await expect(writeRequirementFeishuDoc('p1', 'r1', { fromDraft: true })).rejects.toMatchObject({
      name: 'FeishuWorkbenchError',
      status: 409,
      code: 'FEISHU_NEEDS_AUTH',
      message: 'Please scan QR code to authorize write scopes',
      details: { missingScopes: ['docx:document:write_only'], reason: 'missing_scope' },
    });

    try {
      await fetchFeishuGate('write');
    } catch (err) {
      expect(err).toBeInstanceOf(FeishuWorkbenchError);
    }

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('upstream gateway down', { status: 502 })),
    );
    await expect(fetchRequirementFeishuDoc('p1', 'r1')).rejects.toMatchObject({
      status: 502,
      code: 'HTTP_502',
      message: 'HTTP 502',
      details: null,
    });
  });

  it('derives real issue title instead of GitLab Issue prefix and formats question-form chat blocks', () => {
    const proposal = buildIntakeProposal(
      '[来自 GitLab Issue #1] test\ntest',
      makeProject(),
      [],
      [],
      [],
    );
    expect(proposal.proposedTitle.zh).toBe('test');
    expect(proposal.proposedTitle.en).toBe('test');
    expect(proposal.newGroupName?.en).toBe('test');

    const formatted = formatWorkbenchChatText(
      'Before\n<question-form><question label="Target layout?"><option>Desktop</option><option>Mobile</option></question></question-form>\nAfter',
    );
    expect(formatted).not.toContain('<question-form');
    expect(formatted).toContain('1. Target layout?');
    expect(formatted).toContain('Desktop / Mobile');
  });
});
