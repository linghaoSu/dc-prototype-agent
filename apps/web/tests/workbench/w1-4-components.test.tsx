// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkbenchHomeView } from '../../src/workbench/views/WorkbenchHomeView';
import { ContextPanel } from '../../src/workbench/components/ContextPanel';
import { PrototypeStage } from '../../src/workbench/components/PrototypeStage';
import {
  createUncompressedZipBlob,
  HandoffExportModal,
  ShareLinkModal,
  SketchEditorModal,
} from '../../src/workbench/components/WorkbenchTools';
import type {
  AiChatMessage,
  DraftCheckpoint,
  FeishuCommentItem,
  LayerPinAnnotation,
  ProjectSummary,
  PrototypeScreen,
  PrototypeUiState,
  RequirementItem,
  ShareLinkConfig,
  SmartReferenceItem,
} from '../../src/workbench/types';

afterEach(cleanup);

it('creates an empty project with only a name and no intake submission', async () => {
  const create = vi.fn().mockResolvedValue(undefined);
  const intake = vi.fn();
  render(<WorkbenchHomeView locale="zh" selectedDeptId="" departments={[]} projects={[]} pendingJobs={[]}
    onCreateEmptyProject={create} onOpenJob={vi.fn()} onOpenProject={vi.fn()} onSubmitPrompt={intake} />);
  const dialog = document.querySelector('dialog')!;
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; };
  fireEvent.click(screen.getByRole('button', { name: '新建空项目' }));
  const field = screen.getByLabelText('项目名称');
  const submit = screen.getByRole('button', { name: '创建项目' });
  fireEvent.change(field, { target: { value: '  ' } });
  expect(submit.hasAttribute('disabled')).toBe(true);
  fireEvent.change(field, { target: { value: '  器材登记  ' } });
  fireEvent.click(submit);
  await waitFor(() => expect(dialog.open).toBe(false));
  expect(create).toHaveBeenCalledWith('器材登记');
  expect(intake).not.toHaveBeenCalled();
});

const mockScreen: PrototypeScreen = {
  id: 'approval-flow',
  projectId: 'proj-1',
  reqId: 'req-1',
  name: { zh: '审批流程配置页', en: 'Approval Flow Config' },
  description: { zh: '配置多级审批规则与抽屉预览', en: 'Configure approval rules' },
  status: 'outdated',
  kind: 'drawer',
  dependencies: [{ reqId: 'req-1', appliedVersion: 1, sectionIds: ['sec-1', 'sec-2'] }],
  changedSections: [{ reqId: 'req-1', toVersion: 2, sectionTitles: ['审批节点规则'] }],
  dataSchema: {
    columns: [
      { zh: '规则项', en: 'Rule' },
      { zh: '当前值', en: 'Value' },
      { zh: '关联需求', en: 'Req Ref' },
    ],
    rows: [
      {
        id: 'row-threshold',
        label: { zh: '金额阈值', en: 'Amount Threshold' },
        value: { zh: '>= 10,000 元', en: '>= 10,000 CNY' },
        reqId: 'req-1',
        sectionId: 'sec-1',
        detail: { zh: '超过阈值触发财务总监加签', en: 'Requires CFO approval above threshold' },
      },
      {
        id: 'row-sla',
        label: { zh: '超时提醒', en: 'SLA Escalation' },
        value: { zh: '24 小时', en: '24 Hours' },
        reqId: 'req-1',
        sectionId: 'sec-2',
        detail: { zh: '超时未审批自动发送飞书催办', en: 'Auto notify via Feishu on SLA breach' },
      },
    ],
  },
};

const samplePins: LayerPinAnnotation[] = [
  {
    id: 'pin-1',
    pinNumber: 1,
    projectId: 'proj-1',
    screenId: 'approval-flow',
    reqId: 'req-1',
    groupName: { zh: '审批中心', en: 'Approvals' },
    screenName: { zh: '审批流程配置页', en: 'Approval Flow' },
    layerLabel: { zh: '列表行 · 金额阈值', en: 'Row · Threshold' },
    uiState: { tab: 'list', openRowIndex: null, variantOpen: false },
    xPct: 32,
    yPct: 45,
    body: '请确认金额币种是否支持美元',
    author: 'Product Lead',
    createdAt: '10:15',
    resolved: false,
  },
  {
    id: 'pin-2',
    pinNumber: 2,
    projectId: 'proj-1',
    screenId: 'approval-flow',
    reqId: 'req-1',
    groupName: { zh: '审批中心', en: 'Approvals' },
    screenName: { zh: '审批流程配置页', en: 'Approval Flow' },
    layerLabel: { zh: '抽屉层 · 选项对比', en: 'Drawer Layer' },
    uiState: { tab: 'list', openRowIndex: null, variantOpen: true },
    xPct: 68,
    yPct: 50,
    body: '抽屉内补充锁定版本对比说明',
    author: 'Engineer',
    createdAt: '10:20',
    resolved: false,
  },
];

describe('PrototypeStage', () => {
  it('renders frame chrome, merged bound JSON, and hides tools in compact mode', () => {
    const uiState: PrototypeUiState = { tab: 'list', openRowIndex: null, variantOpen: false };
    const { rerender } = render(
      <PrototypeStage
        screen={mockScreen}
        version={2}
        boundPrototypeData={{ 'approval-flow': { 'row-threshold': '>= 50,000 元' } }}
        uiState={uiState}
        onUiStateChange={vi.fn()}
        onRightAction={vi.fn()}
        onOpenSketch={vi.fn()}
        onOpenHandoff={vi.fn()}
        onOpenShare={vi.fn()}
      />,
    );

    expect(screen.getByText('approval-flow.html')).toBeTruthy();
    expect(screen.getByText('v2 已锁定')).toBeTruthy();
    expect(screen.getByText('>= 50,000 元')).toBeTruthy();
    expect(screen.getByRole('button', { name: '草图' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '查看数据结构 JSON' }));
    const jsonPre = screen.getByTestId('wb-schema-json-panel').querySelector('pre');
    expect(jsonPre?.textContent).toContain('>= 50,000 元');

    rerender(
      <PrototypeStage
        screen={mockScreen}
        version="draft"
        compact
        uiState={uiState}
        onUiStateChange={vi.fn()}
        onRightAction={vi.fn()}
        onOpenSketch={vi.fn()}
      />,
    );

    expect(screen.getByText('当前草稿')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '草图' })).toBeNull();
  });

  it('preserves filter input and DOM nodes when highlight changes, and renders layer-matched pins only', () => {
    const onUiStateChange = vi.fn();
    const onRightAction = vi.fn();
    const onPlacePin = vi.fn();
    const uiState: PrototypeUiState = { tab: 'list', openRowIndex: null, variantOpen: false };

    const { rerender, container } = render(
      <PrototypeStage
        screen={mockScreen}
        version="draft"
        uiState={uiState}
        onUiStateChange={onUiStateChange}
        onRightAction={onRightAction}
        pins={samplePins}
        activePinId="pin-1"
      />,
    );

    // Pin #1 matches list/null/false; Pin #2 does NOT (variantOpen: true)
    const pin1Btn = screen.getByRole('button', { name: /#1/ });
    expect(pin1Btn.className).toContain('wb-pin--active');
    expect(screen.queryByRole('button', { name: /#2/ })).toBeNull();

    // Filter input value must survive highlight prop changes without remounting
    const filterInput = screen.getByLabelText('筛选原型数据行') as HTMLInputElement;
    fireEvent.change(filterInput, { target: { value: '阈值' } });
    const rowElementBefore = container.querySelector('details.wb-wireframe-row');

    rerender(
      <PrototypeStage
        screen={mockScreen}
        version="draft"
        uiState={uiState}
        onUiStateChange={onUiStateChange}
        onRightAction={onRightAction}
        highlight={{ reqId: 'req-1', screenId: 'approval-flow', sectionId: 'sec-1', sourceLabel: '金额阈值' }}
        pins={samplePins}
        activePinId="pin-1"
      />,
    );

    expect((screen.getByLabelText('筛选原型数据行') as HTMLInputElement).value).toBe('阈值');
    const rowElementAfter = container.querySelector('details.wb-wireframe-row');
    expect(rowElementAfter).toBe(rowElementBefore);
    expect(rowElementAfter?.getAttribute('data-highlighted')).toBe('true');

    // Clear filter and click a row summary
    fireEvent.change(filterInput, { target: { value: '' } });
    fireEvent.click(screen.getByText('超时提醒'));
    expect(onUiStateChange).toHaveBeenCalledWith({ tab: 'list', openRowIndex: 1, variantOpen: false });
    expect(onRightAction).toHaveBeenCalledWith({
      reqId: 'req-1',
      screenId: 'approval-flow',
      sectionId: 'sec-2',
      label: '超时提醒',
    });

    // Pin placement mode captures layer info & coordinates
    rerender(
      <PrototypeStage
        screen={mockScreen}
        version="draft"
        uiState={{ tab: 'list', openRowIndex: null, variantOpen: true }}
        onUiStateChange={onUiStateChange}
        onRightAction={onRightAction}
        pins={samplePins}
        pinPlacementMode
        onPlacePin={onPlacePin}
      />,
    );

    expect(screen.getByRole('button', { name: /#2/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /#1/ })).toBeNull();

    fireEvent.click(screen.getByRole('dialog', { name: '审批流程配置页' }));
    expect(onPlacePin).toHaveBeenCalledTimes(1);
    expect(onPlacePin.mock.calls[0]?.[0]).toMatchObject({
      screenId: 'approval-flow',
      reqId: 'req-1',
      uiState: { tab: 'list', openRowIndex: null, variantOpen: true },
    });
  });
});

describe('ContextPanel', () => {
  const refs: SmartReferenceItem[] = [
    {
      id: 'ref-1',
      kind: 'template',
      title: { zh: '标准审批流模板', en: 'Standard Approval Template' },
      description: { zh: '带条件分支与超期催办', en: 'With SLA & branches' },
      matchReason: { zh: '匹配审批规则关键词', en: 'Matches approval keywords' },
      layoutHint: 'Header + FilterTable + DrawerCompare',
      selected: true,
    },
  ];

  const checkpoints: DraftCheckpoint[] = [
    {
      id: 'cp-1',
      projectId: 'proj-1',
      reqId: 'req-1',
      label: '更新金额阈值',
      createdAt: '10:00',
      sections: [],
      prototypeData: {},
      feishuSynced: true,
      rolledBack: false,
    },
  ];

  const messages: AiChatMessage[] = [
    {
      id: 'msg-1',
      role: 'assistant',
      author: 'Codex',
      text: '已更新财务总监加签阈值并同步原型。',
      createdAt: '10:00',
      checkpointId: 'cp-1',
      changeSummary: { added: 1, updated: 2, removed: 0, targetVersion: 'draft' },
      prototypeSynced: true,
      implicitMemoryNote: '记住：大额审批默认接入财务总监节点',
    },
  ];

  const comments: FeishuCommentItem[] = [
    {
      id: 'cmt-1',
      reqId: 'req-1',
      sectionId: 'sec-1',
      sectionTitle: { zh: '金额阈值规则', en: 'Threshold Rule' },
      quote: '超过 10,000 元',
      author: 'PM',
      body: '是否需要区分研发与市场预算？',
      createdAt: '09:50',
      resolved: false,
      replies: [],
    },
  ];

  it('supports AI collaboration receipt, rollback, triage, and unified annotations with inline pin composer', () => {
    const onRollback = vi.fn();
    const onTriage = vi.fn();
    const onSavePendingPin = vi.fn();
    const onJumpToPin = vi.fn();
    const onJumpToComment = vi.fn();
    const onReplyComment = vi.fn();

    const { rerender } = render(
      <ContextPanel
        activeTab="ai"
        onTabChange={vi.fn()}
        references={refs}
        onToggleReference={vi.fn()}
        messages={messages}
        checkpoints={checkpoints}
        agentProvider="codex"
        onAgentProviderChange={vi.fn()}
        onSendMessage={vi.fn()}
        onRollback={onRollback}
        onTriageAnnotations={onTriage}
        comments={comments}
        pins={samplePins}
        scopeFilter="all"
        onScopeFilterChange={vi.fn()}
        statusFilter="open"
        onStatusFilterChange={vi.fn()}
        pinPlacementMode={false}
        onTogglePinPlacementMode={vi.fn()}
        pendingPin={null}
        onSavePendingPin={onSavePendingPin}
        onCancelPendingPin={vi.fn()}
        onJumpToComment={onJumpToComment}
        onJumpToPin={onJumpToPin}
        onToggleResolveComment={vi.fn()}
        onReplyComment={onReplyComment}
        onToggleResolvePin={vi.fn()}
      />,
    );

    expect(screen.getByText('直接写入飞书草稿并同步原型')).toBeTruthy();
    expect(screen.getByText('+1 / ~2')).toBeTruthy();
    expect(screen.getByText('记住：大额审批默认接入财务总监节点')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '回滚此轮' }));
    expect(onRollback).toHaveBeenCalledWith('cp-1');

    fireEvent.click(screen.getByRole('button', { name: 'AI 整理并消化可自动处理的评论/标点' }));
    expect(onTriage).toHaveBeenCalledTimes(1);

    // Switch to annotations tab with pendingPin
    rerender(
      <ContextPanel
        activeTab="annotations"
        onTabChange={vi.fn()}
        references={refs}
        onToggleReference={vi.fn()}
        messages={messages}
        checkpoints={checkpoints}
        agentProvider="codex"
        onAgentProviderChange={vi.fn()}
        onSendMessage={vi.fn()}
        onRollback={onRollback}
        comments={comments}
        pins={samplePins}
        scopeFilter="all"
        onScopeFilterChange={vi.fn()}
        statusFilter="open"
        onStatusFilterChange={vi.fn()}
        pinPlacementMode
        onTogglePinPlacementMode={vi.fn()}
        pendingPin={{
          screenId: 'approval-flow',
          reqId: 'req-1',
          groupName: { zh: '审批中心', en: 'Approvals' },
          screenName: { zh: '审批流程配置页', en: 'Approval Flow' },
          layerLabel: { zh: '列表行 · 金额阈值', en: 'Row · Threshold' },
          uiState: { tab: 'list', openRowIndex: 0, variantOpen: false },
          xPct: 40,
          yPct: 55,
        }}
        onSavePendingPin={onSavePendingPin}
        onCancelPendingPin={vi.fn()}
        onJumpToComment={onJumpToComment}
        onJumpToPin={onJumpToPin}
        onToggleResolveComment={vi.fn()}
        onReplyComment={onReplyComment}
        onToggleResolvePin={vi.fn()}
      />,
    );

    const pinTextarea = screen.getByPlaceholderText('输入针对该原型层级的修改批注…');
    fireEvent.change(pinTextarea, { target: { value: '补充币种下拉选择' } });
    fireEvent.click(screen.getByRole('button', { name: '保存标点' }));
    expect(onSavePendingPin).toHaveBeenCalledWith('补充币种下拉选择');

    fireEvent.click(screen.getByText('请确认金额币种是否支持美元'));
    expect(onJumpToPin).toHaveBeenCalledWith(samplePins[0]);

    fireEvent.click(screen.getByText('是否需要区分研发与市场预算？'));
    expect(onJumpToComment).toHaveBeenCalledWith(comments[0]);
  });
});

describe('WorkbenchTools', () => {
  it('builds a valid uncompressed PKZIP blob with manifest, JSON mock data, and HTML wireframes', async () => {
    const blob = createUncompressedZipBlob([
      { path: 'manifest.json', content: '{"version":2}' },
      { path: 'data/approval-flow.mock.json', content: '{"rows":[]}' },
      { path: 'wireframes/approval-flow.html', content: '<html></html>' },
    ]);

    expect(blob.type).toBe('application/zip');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    // Starts with Local File Header signature PK\x03\x04
    expect(bytes[0]).toBe(0x50);
    expect(bytes[1]).toBe(0x4b);
    expect(bytes[2]).toBe(0x03);
    expect(bytes[3]).toBe(0x04);

    // Ends with EOCD signature PK\x05\x06 at bytes.length - 22
    const eocdOffset = bytes.length - 22;
    expect(bytes[eocdOffset]).toBe(0x50);
    expect(bytes[eocdOffset + 1]).toBe(0x4b);
    expect(bytes[eocdOffset + 2]).toBe(0x05);
    expect(bytes[eocdOffset + 3]).toBe(0x06);
    // Entry count (offset +8 and +10) === 3
    expect(bytes[eocdOffset + 8]).toBe(3);
    expect(bytes[eocdOffset + 10]).toBe(3);
  });

  it('triggers ZIP download in HandoffExportModal, saves sketch in SketchEditorModal, and updates share settings in ShareLinkModal', () => {
    const project: ProjectSummary = {
      id: 'proj-1',
      name: { zh: '企业采购系统', en: 'Enterprise Procurement' },
      deptId: 'dept-1',
      repoSlug: 'org/procurement',
      reviewingCount: 1,
      outdatedScreensCount: 1,
      generatingCount: 0,
      updatedAt: '2026-12-02',
    };
    const requirement: RequirementItem = {
      id: 'req-1',
      projectId: 'proj-1',
      groupId: 'grp-1',
      title: { zh: '大额审批流', en: 'Large Approval Flow' },
      status: 'in_review',
      currentVersion: 2,
      feishuDocToken: 'doc-tok-1',
      feishuUrl: 'https://feishu.cn/docx/doc-tok-1',
      feishuTitle: '大额审批流 PRD',
      updatedAt: '2026-12-02',
      draftSections: [
        {
          id: 'sec-1',
          key: 'goal',
          title: { zh: '需求目标', en: 'Goal' },
          body: { zh: '支持分级审批', en: 'Multi-level approval' },
        },
      ],
      draftPrototypeData: {},
      versions: [],
    };

    const originalCreateObjectUrl = URL.createObjectURL;
    const originalRevokeObjectUrl = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:mock-zip');
    URL.revokeObjectURL = vi.fn();

    const onExportComplete = vi.fn();
    render(
      <HandoffExportModal
        open
        project={project}
        requirement={requirement}
        screens={[mockScreen]}
        version={2}
        onClose={vi.fn()}
        onExportComplete={onExportComplete}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '下载 Handoff ZIP' }));
    expect(onExportComplete).toHaveBeenCalledWith(
      expect.objectContaining({
        filename: 'req-1-v2-handoff.zip',
        fileCount: 4,
      }),
    );

    URL.createObjectURL = originalCreateObjectUrl;
    URL.revokeObjectURL = originalRevokeObjectUrl;

    cleanup();

    const onSketchSave = vi.fn();
    render(
      <SketchEditorModal
        open
        screenName={mockScreen.name}
        onClose={vi.fn()}
        onSave={onSketchSave}
      />,
    );
    fireEvent.change(screen.getByLabelText('草图说明（将随消息发送给 AI）'), {
      target: { value: '顶部增加快捷筛选' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存并附加草图' }));
    expect(onSketchSave).toHaveBeenCalledWith(
      expect.objectContaining({
        summary: '顶部增加快捷筛选',
        strokeCount: 0,
      }),
    );

    cleanup();

    const shareLink: ShareLinkConfig = {
      id: 'share-1',
      projectId: 'proj-1',
      token: 'tok-abc',
      access: 'team',
      expiresAt: '2026-12-31',
      url: 'https://open-design.local/share/tok-abc',
    };
    const onUpdateShareLink = vi.fn();
    render(
      <ShareLinkModal
        open
        shareLink={shareLink}
        projectName={project.name}
        onClose={vi.fn()}
        onUpdateShareLink={onUpdateShareLink}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '持链接公开访问' }));
    expect(onUpdateShareLink).toHaveBeenCalledWith({ access: 'public', expiryDays: 30 });
  });
});
