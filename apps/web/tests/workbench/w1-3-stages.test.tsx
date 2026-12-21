// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useEffect, useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CompareStage } from '../../src/workbench/components/CompareStage';
import { DocumentStage } from '../../src/workbench/components/DocumentStage';
import { ProductFeatureTree } from '../../src/workbench/components/ProductFeatureTree';
import { ReviewStage } from '../../src/workbench/components/ReviewStage';
import type {
  FeatureGroup,
  FeishuCommentItem,
  LayerPinAnnotation,
  PrdCompletenessResult,
  PrototypeScreen,
  RequirementItem,
} from '../../src/workbench/types';

afterEach(() => {
  cleanup();
});

const groups: FeatureGroup[] = [
  { id: 'grp-core', projectId: 'proj-1', name: { zh: '核心流程', en: 'Core Flow' }, order: 1 },
  { id: 'grp-billing', projectId: 'proj-1', name: { zh: '结算与风控', en: 'Billing & Risk' }, order: 2 },
];

const requirements: RequirementItem[] = [
  {
    id: 'req-checkout',
    projectId: 'proj-1',
    groupId: 'grp-core',
    title: { zh: '统一收银台改版', en: 'Unified Checkout' },
    status: 'drifted',
    currentVersion: 1,
    feishuDocToken: 'docx_abc123',
    feishuUrl: 'https://feishu.example.com/docx/docx_abc123',
    feishuTitle: '统一收银台改版 PRD',
    updatedAt: '2026-12-01T10:00:00Z',
    draftSections: [
      {
        id: 'sec-goal',
        key: '1.1',
        title: { zh: '业务目标', en: 'Business Goal' },
        body: { zh: '提升支付转化率。\n支持组合优惠券。', en: 'Improve checkout conversion.' },
        keywords: ['转化率', '优惠券'],
      },
      {
        id: 'sec-rules',
        key: '1.2',
        title: { zh: '风控规则', en: 'Risk Rules' },
        body: { zh: '大额订单需二次短信验证。', en: 'High value orders require 2FA.' },
      },
      {
        id: 'sec-edge',
        key: '1.3',
        title: { zh: '超时兜底', en: 'Timeout Fallback' },
        body: { zh: '支付渠道超时 5s 自动切换备用通道。', en: 'Fallback after 5s timeout.' },
      },
    ],
    draftPrototypeData: {},
    versions: [
      {
        version: 1,
        status: 'confirmed',
        confirmedAt: '2026-11-28T09:00:00Z',
        confirmedBy: 'Alice',
        sections: [
          {
            id: 'sec-goal',
            key: '1.1',
            title: { zh: '业务目标', en: 'Business Goal' },
            body: { zh: '提升支付转化率。', en: 'Improve checkout conversion.' },
          },
          {
            id: 'sec-old',
            key: '1.9',
            title: { zh: '旧版说明', en: 'Legacy Note' },
            body: { zh: '仅支持单张优惠券。', en: 'Single coupon only.' },
          },
        ],
      },
    ],
  },
  {
    id: 'req-invoice',
    projectId: 'proj-1',
    groupId: 'grp-billing',
    title: { zh: '电子发票开具', en: 'E-Invoice' },
    status: 'confirmed',
    currentVersion: 1,
    feishuDocToken: null,
    feishuUrl: null,
    feishuTitle: null,
    updatedAt: '2026-11-30T10:00:00Z',
    draftSections: [
      {
        id: 'sec-inv-1',
        key: '2.1',
        title: { zh: '发票抬头', en: 'Invoice Title' },
        body: { zh: '支持个人与企业税号校验。', en: 'Validate tax ID.' },
      },
    ],
    draftPrototypeData: {},
    versions: [
      {
        version: 1,
        status: 'confirmed',
        confirmedAt: '2026-11-29T10:00:00Z',
        confirmedBy: 'Bob',
        sections: [
          {
            id: 'sec-inv-1',
            key: '2.1',
            title: { zh: '发票抬头', en: 'Invoice Title' },
            body: { zh: '支持个人与企业税号校验。', en: 'Validate tax ID.' },
          },
        ],
      },
    ],
  },
];

const screens: PrototypeScreen[] = [
  {
    id: 'scr-checkout-main',
    projectId: 'proj-1',
    reqId: 'req-checkout',
    parentId: null,
    name: { zh: '收银台主页', en: 'Checkout Home' },
    description: { zh: '主支付页', en: 'Main checkout screen' },
    status: 'outdated',
    kind: 'screen',
    dependencies: [{ reqId: 'req-checkout', appliedVersion: 1, sectionIds: ['sec-goal'] }],
    dataSchema: {
      columns: [{ zh: '字段', en: 'Field' }, { zh: '状态', en: 'State' }, { zh: '说明', en: 'Detail' }],
      rows: [],
    },
  },
  {
    id: 'scr-coupon-drawer',
    projectId: 'proj-1',
    reqId: 'req-checkout',
    parentId: 'scr-checkout-main',
    name: { zh: '优惠券抽屉', en: 'Coupon Drawer' },
    description: { zh: '选券弹窗', en: 'Coupon selector drawer' },
    status: 'aligned',
    kind: 'drawer',
    dependencies: [{ reqId: 'req-checkout', appliedVersion: 1, sectionIds: ['sec-goal'] }],
    dataSchema: {
      columns: [{ zh: '字段', en: 'Field' }, { zh: '状态', en: 'State' }, { zh: '说明', en: 'Detail' }],
      rows: [],
    },
  },
  {
    id: 'scr-invoice-main',
    projectId: 'proj-1',
    reqId: 'req-invoice',
    parentId: null,
    name: { zh: '发票申请页', en: 'Invoice Form' },
    description: { zh: '开票表单', en: 'Invoice request form' },
    status: 'aligned',
    kind: 'screen',
    dependencies: [{ reqId: 'req-invoice', appliedVersion: 1, sectionIds: ['sec-inv-1'] }],
    dataSchema: {
      columns: [{ zh: '字段', en: 'Field' }, { zh: '状态', en: 'State' }, { zh: '说明', en: 'Detail' }],
      rows: [],
    },
  },
];

const annotations: LayerPinAnnotation[] = [
  {
    id: 'ann-1',
    pinNumber: 1,
    projectId: 'proj-1',
    screenId: 'scr-checkout-main',
    reqId: 'req-checkout',
    groupName: { zh: '核心流程', en: 'Core Flow' },
    screenName: { zh: '收银台主页', en: 'Checkout Home' },
    layerLabel: { zh: '支付按钮', en: 'Pay CTA' },
    uiState: { tab: 'list', openRowIndex: null, variantOpen: false },
    xPct: 50,
    yPct: 80,
    body: '按钮文案需对齐最新折扣规则',
    author: 'Charlie',
    createdAt: '2026-12-01T11:00:00Z',
    resolved: false,
  },
  {
    id: 'ann-2',
    pinNumber: 2,
    projectId: 'proj-1',
    screenId: 'scr-checkout-main',
    reqId: 'req-checkout',
    groupName: { zh: '核心流程', en: 'Core Flow' },
    screenName: { zh: '收银台主页', en: 'Checkout Home' },
    layerLabel: { zh: '标题', en: 'Header' },
    uiState: { tab: 'list', openRowIndex: null, variantOpen: false },
    xPct: 10,
    yPct: 10,
    body: '已解决的历史批注',
    author: 'Charlie',
    createdAt: '2026-11-30T11:00:00Z',
    resolved: true,
  },
];

const comments: FeishuCommentItem[] = [
  {
    id: 'cmt-1',
    reqId: 'req-checkout',
    sectionId: 'sec-rules',
    quote: '大额订单需二次短信验证',
    author: 'Alice',
    body: '请补充 5000 元以上的阈值配置入口',
    createdAt: '2026-12-01T12:00:00Z',
    resolved: false,
    replies: [{ id: 'r-1', author: 'Bob', body: '已记录', createdAt: '2026-12-01T12:05:00Z' }],
  },
];

const incompletePrd: PrdCompletenessResult = {
  score: 75,
  passed: false,
  missingChecks: [
    { key: 'acceptance', label: { zh: '验收标准 (AC)', en: 'Acceptance Criteria' } },
  ],
};

describe('W1.3 Unified Workspace Stage Components', () => {
  it('ProductFeatureTree filters outdated items, nests versions/screens, and renders slim locator banner', () => {
    const onSelectRequirement = vi.fn();
    const onSelectVersion = vi.fn();
    const onSelectScreen = vi.fn();
    const onJumpToDocument = vi.fn();
    const onClearLinkedHighlight = vi.fn();

    const { container } = render(
      <ProductFeatureTree
        groups={groups}
        requirements={requirements}
        screens={screens}
        annotations={annotations}
        selectedReqId="req-checkout"
        selectedVersion="draft"
        selectedScreenId="scr-checkout-main"
        linkedHighlight={{
          reqId: 'req-checkout',
          screenId: 'scr-checkout-main',
          sectionId: 'sec-goal',
          sourceLabel: '来自收银台主页控件定位',
        }}
        onSelectRequirement={onSelectRequirement}
        onSelectVersion={onSelectVersion}
        onSelectScreen={onSelectScreen}
        onJumpToDocument={onJumpToDocument}
        onClearLinkedHighlight={onClearLinkedHighlight}
      />,
    );

    const banner = container.querySelector('.wb-link-banner');
    expect(banner).toBeTruthy();
    expect(banner?.textContent).toContain('统一收银台改版');
    expect(banner?.textContent).toContain('当前草稿');

    fireEvent.click(screen.getByRole('button', { name: '跳到文档' }));
    expect(onJumpToDocument).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '清除定位' }));
    expect(onClearLinkedHighlight).toHaveBeenCalledTimes(1);

    expect(screen.getByText('优惠券抽屉')).toBeTruthy();
    expect(screen.getByText('抽屉')).toBeTruthy();
    expect(screen.getByText('待同步', { selector: '.wb-status-pill.is-outdated' })).toBeTruthy();
    expect(screen.getByText('1', { selector: '.wb-badge-count' })).toBeTruthy();

    expect(container.querySelectorAll('.is-linked-highlight .wb-link-dot').length).toBeGreaterThanOrEqual(2);

    const checkoutBlock = container.querySelector('[data-req-id="req-checkout"]');
    expect(checkoutBlock).toBeTruthy();
    const v1Button = checkoutBlock?.querySelectorAll('.wb-tree-version-item')[1];
    expect(v1Button?.textContent).toBe('v1');
    fireEvent.click(v1Button!);
    expect(onSelectVersion).toHaveBeenCalledWith('req-checkout', 1);

    fireEvent.click(screen.getByRole('button', { name: /优惠券抽屉/i }));
    expect(onSelectScreen).toHaveBeenCalledWith('req-checkout', 'scr-coupon-drawer');

    fireEvent.click(screen.getByRole('button', { name: /原型待同步/i }));
    expect(screen.queryByText('电子发票开具')).toBeNull();
    expect(screen.getByText('统一收银台改版')).toBeTruthy();
  });

  it('keeps lock and generation unavailable during Feishu readback without claiming FIG generation', () => {
    const onLock = vi.fn();
    const onGenerate = vi.fn();
    render(
      <DocumentStage
        requirement={requirements[0]!} version="draft" completeness={incompletePrd}
        linkedScreens={[]} comments={[]} onSyncFeishu={vi.fn()} feishuSyncBusy
        onLockRequirement={onLock} onGeneratePrototype={onGenerate}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '锁定需求' }));
    fireEvent.click(screen.getByRole('button', { name: 'AI 生成 FIG' }));
    expect(onLock).not.toHaveBeenCalled();
    expect(onGenerate).not.toHaveBeenCalled();
    expect(screen.queryByText(/正在生成原型/)).toBeNull();
  });

  it('DocumentStage renders read-only Feishu PRD, completeness CTA, quick chips, and comment anchors', () => {
    const onAiCompletePrd = vi.fn();
    const onOpenCompare = vi.fn();
    const onSelectPrototypeScreen = vi.fn();
    const onSelectComment = vi.fn();
    const onFocusSection = vi.fn();

    const { container } = render(
      <DocumentStage
        requirement={requirements[0]!}
        version="draft"
        completeness={incompletePrd}
        linkedScreens={screens.slice(0, 2)}
        comments={comments}
        highlightedSectionId="sec-goal"
        onAiCompletePrd={onAiCompletePrd}
        onOpenCompare={onOpenCompare}
        onSelectPrototypeScreen={onSelectPrototypeScreen}
        onSelectComment={onSelectComment}
        onFocusSection={onFocusSection}
      />,
    );

    expect(container.querySelector('textarea')).toBeNull();
    expect(container.querySelector('input')).toBeNull();
    expect(container.querySelector('[contenteditable="true"]')).toBeNull();

    const link = screen.getByRole('link', { name: '在飞书中打开' });
    expect(link.getAttribute('href')).toBe('https://feishu.example.com/docx/docx_abc123');

    fireEvent.click(screen.getByRole('button', { name: '让 AI 补全' }));
    expect(onAiCompletePrd).toHaveBeenCalledWith(['acceptance']);

    fireEvent.click(screen.getByRole('button', { name: '进入图文对照' }));
    expect(onOpenCompare).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /收银台主页/i }));
    expect(onSelectPrototypeScreen).toHaveBeenCalledWith('scr-checkout-main');

    const goalSection = container.querySelector('[data-section-id="sec-goal"]');
    const rulesSection = container.querySelector('[data-section-id="sec-rules"]');
    expect(goalSection?.classList.contains('is-highlighted')).toBe(true);
    expect(rulesSection?.classList.contains('has-comments')).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: /Alice/i }));
    expect(onSelectComment).toHaveBeenCalledWith('cmt-1', 'sec-rules');
    expect(onFocusSection).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /业务目标/i }));
    expect(onFocusSection).toHaveBeenCalledWith('sec-goal');
  });

  it('CompareStage supports bidirectional linkage without remounting either pane', () => {
    const onHighlightFromDoc = vi.fn();
    let mountCount = 0;

    function PrototypePaneStub({ highlightedSectionId }: { highlightedSectionId: string | null }) {
      const mountedRef = useRef(false);
      useEffect(() => {
        if (!mountedRef.current) {
          mountedRef.current = true;
          mountCount += 1;
        }
      }, []);
      return <div data-testid="proto-pane" data-highlighted={highlightedSectionId ?? ''} />;
    }

    const { container, rerender } = render(
      <CompareStage
        requirement={requirements[0]!}
        version={1}
        highlightedSectionId={null}
        onHighlightFromDoc={onHighlightFromDoc}
        renderPrototypePane={<PrototypePaneStub highlightedSectionId={null} />}
      />,
    );

    expect(container.querySelector('.wb-split-compare')?.getAttribute('data-compare-version')).toBe('1');
    expect(screen.getByText('旧版说明')).toBeTruthy();
    expect(mountCount).toBe(1);

    fireEvent.click(screen.getByRole('button', { name: /业务目标/i }));
    expect(onHighlightFromDoc).toHaveBeenCalledWith('sec-goal');

    rerender(
      <CompareStage
        requirement={requirements[0]!}
        version={1}
        highlightedSectionId="sec-goal"
        linkedSourceLabel="收银台控件"
        onHighlightFromDoc={onHighlightFromDoc}
        renderPrototypePane={<PrototypePaneStub highlightedSectionId="sec-goal" />}
      />,
    );

    expect(mountCount).toBe(1);
    expect(
      container.querySelector('[data-section-id="sec-goal"]')?.classList.contains('is-highlighted'),
    ).toBe(true);
  });

  it('ReviewStage renders AI pre-review brief, FeishuWarning retry, and explicit vN lock button', () => {
    const onAiAutoComplete = vi.fn();
    const onJumpToComments = vi.fn();
    const onRetryFeishu = vi.fn();
    const onConfirmLock = vi.fn();

    render(
      <ReviewStage
        requirement={requirements[0]!}
        completeness={incompletePrd}
        linkedScreens={screens.slice(0, 2)}
        comments={comments}
        feishuWarning={{ message: '部分飞书评论拉取超时', retryable: true }}
        mrReviewAvailable
        onAiAutoComplete={onAiAutoComplete}
        onJumpToComments={onJumpToComments}
        onRetryFeishu={onRetryFeishu}
        onConfirmLock={onConfirmLock}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '重试同步' }));
    expect(onRetryFeishu).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '让 AI 自动补齐' }));
    expect(onAiAutoComplete).toHaveBeenCalledWith(['acceptance']);

    fireEvent.click(screen.getByRole('button', { name: '跳转查看飞书评论' }));
    expect(onJumpToComments).toHaveBeenCalledWith(comments[0]);

    expect(screen.getByText('风控规则')).toBeTruthy();
    expect(screen.getByText('旧版说明')).toBeTruthy();

    fireEvent.change(screen.getByRole('textbox'), { target: { value: '冻结 v2 范围' } });
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: '确认并锁定 v2（文档 + 原型共同冻结）' }));

    expect(onConfirmLock).toHaveBeenCalledWith({
      version: 2,
      note: '冻结 v2 范围',
      mrReviewMode: true,
    });
  });
});
