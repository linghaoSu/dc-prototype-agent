import React, { useEffect, useMemo, useRef, useState } from 'react';
import { DEFAULT_SKETCH_OVERRIDE } from '../wave3-engines';
import { WorkbenchDropdown } from './WorkbenchDropdown';
import type {
  LayerPinAnnotation,
  LinkedHighlightState,
  LocalizedText,
  PrototypeScreen,
  PrototypeScreenStatus,
  PrototypeUiState,
  SketchStyleOverride,
  VersionSelector,
  WorkbenchLocale,
} from '../types';

export interface PrototypeRightActionPayload {
  reqId: string;
  screenId: string;
  sectionId: string;
  label: string;
}

export interface PrototypePlacePinPayload {
  screenId: string;
  reqId: string;
  layerLabel: LocalizedText;
  uiState: PrototypeUiState;
  xPct: number;
  yPct: number;
}

export interface PrototypeStageProps {
  screen: PrototypeScreen | null;
  version: VersionSelector;
  locale?: WorkbenchLocale;
  boundPrototypeData?: Record<string, Record<string, unknown>>;
  uiState: PrototypeUiState;
  onUiStateChange: (next: PrototypeUiState) => void;
  highlight?: LinkedHighlightState | null;
  onRightAction: (payload: PrototypeRightActionPayload) => void;
  pins?: LayerPinAnnotation[];
  pinPlacementMode?: boolean;
  onTogglePinPlacementMode?: () => void;
  activePinId?: string | null;
  pendingPin?: PrototypePlacePinPayload | null;
  onPlacePin?: (payload: PrototypePlacePinPayload) => void;
  onSavePendingPin?: (body: string) => void;
  onCancelPendingPin?: () => void;
  onSelectPin?: (pin: LayerPinAnnotation) => void;
  onToggleResolvePin?: (pinId: string) => void;
  onCloseActivePin?: () => void;
  compact?: boolean;
  onOpenSketch?: () => void;
  onOpenHandoff?: () => void;
  onOpenShare?: () => void;
  onAlignScreen?: (screenId: string) => void;
  onRegenerateScreen?: (screenId: string) => void;
  sketchOverride?: SketchStyleOverride;
  onSketchOverrideChange?: (screenId: string, next: SketchStyleOverride) => void;
  onPromoteToDesignSystem?: (screen: PrototypeScreen, override: SketchStyleOverride, customName?: string) => void;
}

interface MergedRow {
  id: string;
  label: LocalizedText;
  value: LocalizedText;
  reqId: string;
  sectionId: string;
  detail: LocalizedText;
}

function tr(text: LocalizedText, locale: WorkbenchLocale): string {
  return locale === 'en' ? text.en : text.zh;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toLocalizedText(value: unknown, fallback: LocalizedText): LocalizedText {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    const str = String(value);
    return { zh: str, en: str };
  }
  if (isPlainRecord(value)) {
    const zh = typeof value.zh === 'string' ? value.zh : fallback.zh;
    const en = typeof value.en === 'string' ? value.en : fallback.en;
    return { zh, en };
  }
  return fallback;
}

function clamp(num: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, num));
}

function mergeScreenRows(
  screen: PrototypeScreen,
  boundPrototypeData?: Record<string, Record<string, unknown>>,
): { rows: MergedRow[]; extras: Record<string, unknown> } {
  const screenBound = boundPrototypeData?.[screen.id];
  if (!screenBound) {
    return { rows: screen.dataSchema.rows, extras: {} };
  }

  const boundRowsById = new Map<string, Record<string, unknown>>();
  const extraBoundRows: MergedRow[] = [];
  const baseIds = new Set(screen.dataSchema.rows.map((r) => r.id));

  if (Array.isArray(screenBound.rows)) {
    for (const candidate of screenBound.rows) {
      if (!isPlainRecord(candidate) || typeof candidate.id !== 'string') continue;
      if (baseIds.has(candidate.id)) {
        boundRowsById.set(candidate.id, candidate);
      } else {
        extraBoundRows.push({
          id: candidate.id,
          label: toLocalizedText(candidate.label, { zh: candidate.id, en: candidate.id }),
          value: toLocalizedText(candidate.value, { zh: '-', en: '-' }),
          reqId: typeof candidate.reqId === 'string' ? candidate.reqId : screen.reqId,
          sectionId: typeof candidate.sectionId === 'string' ? candidate.sectionId : 'sec-1',
          detail: toLocalizedText(candidate.detail, { zh: '', en: '' }),
        });
      }
    }
  } else if (isPlainRecord(screenBound.rows)) {
    for (const [rowId, candidate] of Object.entries(screenBound.rows)) {
      if (!isPlainRecord(candidate)) continue;
      if (baseIds.has(rowId)) {
        boundRowsById.set(rowId, candidate);
      } else {
        extraBoundRows.push({
          id: rowId,
          label: toLocalizedText(candidate.label, { zh: rowId, en: rowId }),
          value: toLocalizedText(candidate.value, { zh: '-', en: '-' }),
          reqId: typeof candidate.reqId === 'string' ? candidate.reqId : screen.reqId,
          sectionId: typeof candidate.sectionId === 'string' ? candidate.sectionId : 'sec-1',
          detail: toLocalizedText(candidate.detail, { zh: '', en: '' }),
        });
      }
    }
  }

  const mergedBase = screen.dataSchema.rows.map((row): MergedRow => {
    const rowFromList = boundRowsById.get(row.id);
    const rowFromMap = screenBound[row.id];
    const override = rowFromList ?? (isPlainRecord(rowFromMap) ? rowFromMap : undefined);

    if (override) {
      return {
        ...row,
        label: override.label !== undefined ? toLocalizedText(override.label, row.label) : row.label,
        value: override.value !== undefined ? toLocalizedText(override.value, row.value) : row.value,
        detail: override.detail !== undefined ? toLocalizedText(override.detail, row.detail) : row.detail,
        reqId: typeof override.reqId === 'string' ? override.reqId : row.reqId,
        sectionId: typeof override.sectionId === 'string' ? override.sectionId : row.sectionId,
      };
    }

    if (
      typeof rowFromMap === 'string' ||
      typeof rowFromMap === 'number' ||
      typeof rowFromMap === 'boolean'
    ) {
      return {
        ...row,
        value: toLocalizedText(rowFromMap, row.value),
      };
    }

    return row;
  });

  const extras: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(screenBound)) {
    if (key !== 'rows' && !baseIds.has(key)) {
      extras[key] = val;
    }
  }

  return { rows: [...mergedBase, ...extraBoundRows], extras };
}

function isPinVisibleInLayer(
  pin: LayerPinAnnotation,
  screenId: string,
  uiState: PrototypeUiState,
): boolean {
  return (
    pin.screenId === screenId &&
    pin.uiState.tab === uiState.tab &&
    pin.uiState.openRowIndex === uiState.openRowIndex &&
    pin.uiState.variantOpen === uiState.variantOpen
  );
}

function getStatusLabel(status: PrototypeScreenStatus, locale: WorkbenchLocale): string {
  switch (status) {
    case 'aligned':
      return locale === 'en' ? 'Aligned' : '已对齐';
    case 'outdated':
      return locale === 'en' ? 'Needs Align' : '待对齐';
    case 'pending':
      return locale === 'en' ? 'Pending' : '待生成';
    case 'generating':
      return locale === 'en' ? 'Generating' : '生成中';
  }
}

export const PrototypeStage: React.FC<PrototypeStageProps> = ({
  screen,
  version,
  locale = 'zh',
  boundPrototypeData,
  uiState,
  onUiStateChange,
  highlight = null,
  onRightAction,
  pins = [],
  pinPlacementMode = false,
  onTogglePinPlacementMode,
  activePinId = null,
  pendingPin = null,
  onPlacePin,
  onSavePendingPin,
  onCancelPendingPin,
  onSelectPin,
  onToggleResolvePin,
  onCloseActivePin,
  compact = false,
  onOpenSketch,
  onOpenHandoff,
  onOpenShare,
  onAlignScreen,
  onRegenerateScreen,
  sketchOverride,
  onSketchOverrideChange,
  onPromoteToDesignSystem,
}) => {
  const [filterText, setFilterText] = useState('');
  const [showSchemaJson, setShowSchemaJson] = useState(false);
  const [showInspectPanel, setShowInspectPanel] = useState(false);
  const [showSketchInspector, setShowSketchInspector] = useState(false);
  const [promotedToast, setPromotedToast] = useState(false);
  const [localSketchOverride, setLocalSketchOverride] = useState<SketchStyleOverride>(DEFAULT_SKETCH_OVERRIDE);
  const [inspectTab, setInspectTab] = useState<'tokens' | 'mock' | 'components'>('tokens');
  const [jsonCopied, setJsonCopied] = useState(false);
  const activeSketchOverride = sketchOverride ?? localSketchOverride;
  const updateSketchOverride = (patch: Partial<SketchStyleOverride>) => {
    const next = { ...activeSketchOverride, ...patch };
    setLocalSketchOverride(next);
    if (screen) {
      onSketchOverrideChange?.(screen.id, next);
    }
  };
  const [selectedRevisionOption, setSelectedRevisionOption] = useState<string>('sync_latest');
  const [pinDraftText, setPinDraftText] = useState('');
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const pinInputRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    setPinDraftText('');
    if (pendingPin && pendingPin.screenId === screen?.id) {
      const timer = window.setTimeout(() => {
        pinInputRef.current?.focus();
      }, 0);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [pendingPin?.screenId, pendingPin?.xPct, pendingPin?.yPct, screen?.id]);

  const mergedData = useMemo(() => {
    if (!screen) return { rows: [] as MergedRow[], extras: {} as Record<string, unknown> };
    return mergeScreenRows(screen, boundPrototypeData);
  }, [screen, boundPrototypeData]);

  const filteredRows = useMemo(() => {
    const query = filterText.trim().toLowerCase();
    if (!query) return mergedData.rows;
    return mergedData.rows.filter((row) => {
      const haystack = [
        row.id,
        row.label.zh,
        row.label.en,
        row.value.zh,
        row.value.en,
        row.detail.zh,
        row.detail.en,
        row.reqId,
        row.sectionId,
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(query);
    });
  }, [mergedData.rows, filterText]);

  const schemaJsonText = useMemo(() => {
    if (!screen) return '{}';
    return JSON.stringify(
      {
        screenId: screen.id,
        kind: screen.kind,
        boundVersion: version,
        columns: screen.dataSchema.columns,
        rows: mergedData.rows,
        boundOverrides: mergedData.extras,
      },
      null,
      2,
    );
  }, [screen, version, mergedData]);

  if (!screen) {
    return (
      <section className="wb-frame-shell wb-frame-shell--empty">
        <div className="wb-empty-state">
          <p className="wb-empty-title">
            {locale === 'en' ? 'No prototype screen selected' : '暂未选择原型页面'}
          </p>
          <p className="wb-empty-desc">
            {locale === 'en'
              ? 'Select a screen from the left feature tree or generate one from the requirement.'
              : '请从左侧功能树选择页面，或基于当前需求生成原型。'}
          </p>
        </div>
      </section>
    );
  }

  const versionLabel =
    version === 'draft'
      ? locale === 'en'
        ? 'Current Draft'
        : '当前草稿'
      : locale === 'en'
        ? `v${version} Locked`
        : `v${version} 已锁定`;

  const visiblePins = pins.filter((pin) => isPinVisibleInLayer(pin, screen.id, uiState));
  const hasVariantLayer = screen.kind === 'drawer' || screen.kind === 'dialog';

  const isRowHighlighted = (row: MergedRow): boolean => {
    if (!highlight) return false;
    if (highlight.screenId && highlight.screenId !== screen.id) return false;
    if (highlight.reqId !== row.reqId) return false;
    if (highlight.sectionId && highlight.sectionId !== row.sectionId) return false;
    return true;
  };

  const handleCopyJson = async () => {
    try {
      await navigator.clipboard?.writeText(schemaJsonText);
      setJsonCopied(true);
      window.setTimeout(() => setJsonCopied(false), 1600);
    } catch {
      setJsonCopied(false);
    }
  };

  const handleViewportClickCapture = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!pinPlacementMode || !onPlacePin) return;
    const targetEl = e.target as HTMLElement | null;
    if (
      targetEl?.closest('[data-wb-pin-marker="true"]') ||
      targetEl?.closest('[data-wb-pin-popover="true"]')
    ) {
      return;
    }

    e.preventDefault();
    e.stopPropagation();

    const rect = viewportRef.current?.getBoundingClientRect();
    const xPct =
      rect && rect.width > 0
        ? Math.round(clamp(((e.clientX - rect.left) / rect.width) * 100, 3, 97) * 10) / 10
        : 50;
    const yPct =
      rect && rect.height > 0
        ? Math.round(clamp(((e.clientY - rect.top) / rect.height) * 100, 4, 96) * 10) / 10
        : 50;

    const layerEl = targetEl?.closest<HTMLElement>('[data-wb-layer]');
    const fallbackZh = uiState.variantOpen
      ? screen.kind === 'dialog'
        ? '弹窗确认层'
        : '抽屉对比层'
      : uiState.tab === 'config'
        ? '需求配置页'
        : '概览列表';
    const fallbackEn = uiState.variantOpen
      ? screen.kind === 'dialog'
        ? 'Dialog Layer'
        : 'Drawer Layer'
      : uiState.tab === 'config'
        ? 'Requirement Config Tab'
        : 'Overview List';

    const layerLabel: LocalizedText = {
      zh: layerEl?.dataset.wbLayerZh || fallbackZh,
      en: layerEl?.dataset.wbLayerEn || fallbackEn,
    };
    const resolvedReqId = layerEl?.dataset.wbReqId || screen.reqId;

    onPlacePin({
      screenId: screen.id,
      reqId: resolvedReqId,
      layerLabel,
      uiState: { ...uiState },
      xPct,
      yPct,
    });
  };

  const col0 = screen.dataSchema.columns[0];
  const col1 = screen.dataSchema.columns[1];
  const col2 = screen.dataSchema.columns[2];

  const revisionChoices = [
    {
      id: 'sync_latest',
      zh: '采用最新需求规则并同步渲染行数据',
      en: 'Apply latest requirement rules & sync rows',
      descZh: '自动合并已变更章节字段，保留当前交互状态',
      descEn: 'Merge changed section fields while keeping UI state',
    },
    {
      id: 'lock_snapshot',
      zh: '保留当前锁定版本数据结构做对照',
      en: 'Keep locked version schema for comparison',
      descZh: '仅高亮差异项，不覆写现有演示数据',
      descEn: 'Highlight diffs only without overwriting fixture values',
    },
    {
      id: 'custom_override',
      zh: '允许开发/PM 临时覆写预览字段',
      en: 'Allow temporary preview field override',
      descZh: '写入当前草稿 prototypeData，可随时回滚',
      descEn: 'Write into draft prototypeData with instant rollback',
    },
  ];

  return (
    <section
      className={`wb-frame-shell ${compact ? 'wb-frame-shell--compact' : ''}`}
      data-screen-id={screen.id}
    >
      <header className="wb-frame-chrome">
        <div className="wb-frame-chrome-left">
          <span className="wb-frame-dots" aria-hidden="true">
            <span className="wb-frame-dot" />
            <span className="wb-frame-dot" />
            <span className="wb-frame-dot" />
          </span>
          <code className="wb-frame-filename">{screen.id}.html</code>
          <span
            className={`wb-chip wb-chip--version ${
              version === 'draft' ? 'wb-chip--draft' : 'wb-chip--locked'
            }`}
          >
            {versionLabel}
          </span>
          <span className={`wb-chip wb-chip--status wb-status--${screen.status}`}>
            {getStatusLabel(screen.status, locale)}
          </span>
        </div>

        <div className="wb-frame-chrome-actions">
          {onTogglePinPlacementMode && (
            <button
              type="button"
              className={`wb-btn wb-btn--sm ${pinPlacementMode ? 'wb-btn--primary' : 'wb-btn--ghost'}`}
              aria-pressed={pinPlacementMode}
              onClick={onTogglePinPlacementMode}
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="M2.5 3.5C2.5 2.67 3.17 2 4 2h8c.83 0 1.5.67 1.5 1.5v6c0 .83-.67 1.5-1.5 1.5H6.5L3 14v-3H4c-.83 0-1.5-.67-1.5-1.5v-6Z"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinejoin="round"
                />
              </svg>
              <span>{locale === 'en' ? 'Comment' : '标点'}</span>
            </button>
          )}

          <button
            type="button"
            className="wb-btn wb-btn--ghost wb-btn--sm"
            aria-expanded={showSchemaJson}
            onClick={() => {
              setShowSchemaJson((prev) => !prev);
              setShowInspectPanel(false);
            }}
          >
            {showSchemaJson
              ? locale === 'en'
                ? 'Hide Schema JSON'
                : '收起数据结构 JSON'
              : locale === 'en'
                ? 'View Schema JSON'
                : '查看数据结构 JSON'}
          </button>

          <button
            type="button"
            className={`wb-btn wb-btn--sm ${showInspectPanel ? 'wb-btn--primary' : 'wb-btn--ghost'}`}
            aria-expanded={showInspectPanel}
            onClick={() => {
              setShowInspectPanel((prev) => !prev);
              setShowSchemaJson(false);
              setShowSketchInspector(false);
            }}
          >
            {locale === 'en' ? 'FE Inspect' : '前端 Inspect'}
          </button>

          <button
            type="button"
            className={`wb-btn wb-btn--sm ${showSketchInspector ? 'wb-btn--primary' : 'wb-btn--ghost'}`}
            aria-expanded={showSketchInspector}
            onClick={() => {
              setShowSketchInspector((prev) => !prev);
              setShowSchemaJson(false);
              setShowInspectPanel(false);
            }}
          >
            {locale === 'en' ? 'Sketch Tune' : 'Sketch 微调'}
          </button>

          {!compact && (
            <>
              {onOpenSketch && (
                <button type="button" className="wb-btn wb-btn--ghost wb-btn--sm" onClick={onOpenSketch}>
                  {locale === 'en' ? 'Sketch' : '草图'}
                </button>
              )}
              {onOpenHandoff && (
                <button type="button" className="wb-btn wb-btn--ghost wb-btn--sm" onClick={onOpenHandoff}>
                  {locale === 'en' ? 'Handoff' : '交付导出'}
                </button>
              )}
              {onOpenShare && (
                <button type="button" className="wb-btn wb-btn--ghost wb-btn--sm" onClick={onOpenShare}>
                  {locale === 'en' ? 'Share' : '分享'}
                </button>
              )}
              {onAlignScreen && (
                <button
                  type="button"
                  className={`wb-btn wb-btn--sm ${
                    screen.status === 'outdated' ? 'wb-btn--primary' : 'wb-btn--secondary'
                  }`}
                  disabled={screen.status === 'generating'}
                  onClick={() => onAlignScreen(screen.id)}
                >
                  {locale === 'en' ? 'Align' : '对齐需求'}
                </button>
              )}
              {onRegenerateScreen && (
                <button
                  type="button"
                  className="wb-btn wb-btn--secondary wb-btn--sm"
                  disabled={screen.status === 'generating'}
                  onClick={() => onRegenerateScreen(screen.id)}
                >
                  {screen.status === 'generating'
                    ? locale === 'en'
                      ? 'Generating…'
                      : '生成中…'
                    : locale === 'en'
                      ? 'Regenerate'
                      : '重新生成'}
                </button>
              )}
            </>
          )}
        </div>
      </header>

      {showSchemaJson && (
        <div className="wb-json-drawer" data-testid="wb-schema-json-panel">
          <div className="wb-json-drawer-header">
            <span className="wb-json-drawer-title">
              {locale === 'en'
                ? `Data Schema · ${mergedData.rows.length} rows`
                : `数据结构绑定 · 共 ${mergedData.rows.length} 条`}
            </span>
            <button type="button" className="wb-btn wb-btn--ghost wb-btn--xs" onClick={handleCopyJson}>
              {jsonCopied
                ? locale === 'en'
                  ? 'Copied'
                  : '已复制'
                : locale === 'en'
                  ? 'Copy JSON'
                  : '复制 JSON'}
            </button>
          </div>
          <pre className="wb-json-pre">{schemaJsonText}</pre>
        </div>
      )}

      {showInspectPanel && (
        <div className="wb-inspect-panel" data-testid="wb-fe-inspect-panel">
          <div className="wb-json-drawer-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <span className="wb-json-drawer-title">
                {locale === 'en' ? 'Frontend Handoff Inspect (dce6)' : '前端复用代码与设计检查器 (dce6)'}
              </span>
              {(
                [
                  { id: 'tokens', zh: '设计 Token (dce6)', en: 'Design Tokens (dce6)' },
                  { id: 'mock', zh: '复用 Mock JSON', en: 'Reusable Mock JSON' },
                  { id: 'components', zh: '组件映射', en: 'Component Mapping' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={inspectTab === tab.id}
                  className={`wb-btn wb-btn--xs ${inspectTab === tab.id ? 'wb-btn--primary' : 'wb-btn--ghost'}`}
                  onClick={() => setInspectTab(tab.id)}
                >
                  {locale === 'en' ? tab.en : tab.zh}
                </button>
              ))}
            </div>
            <button type="button" className="wb-btn wb-btn--ghost wb-btn--xs" onClick={handleCopyJson}>
              {jsonCopied
                ? locale === 'en'
                  ? 'Copied Mock'
                  : '已复制 Mock'
                : locale === 'en'
                  ? 'Copy Reusable Data'
                  : '复制复用数据'}
            </button>
          </div>

          {inspectTab === 'tokens' ? (
            <div className="wb-inspect-grid">
              {[
                { token: '--bg-panel', role: locale === 'en' ? 'Panel Surface' : '卡片与面板底色', ds: 'dce6 / surface.panel' },
                { token: '--text-strong', role: locale === 'en' ? 'Primary Title' : '主标题与强调正文', ds: 'dce6 / text.primary' },
                { token: '--brand-ink', role: locale === 'en' ? 'Primary Accent' : '团队主强调色', ds: 'dce6 / brand.ink' },
                { token: '--border-soft', role: locale === 'en' ? 'Hairline Border' : '柔和边框分割线', ds: 'dce6 / border.soft' },
              ].map((entry) => (
                <div key={entry.token} className="wb-inspect-token-row">
                  <code>{entry.token}</code>
                  <span>{entry.role}</span>
                  <span className="wb-badge">{entry.ds}</span>
                </div>
              ))}
            </div>
          ) : inspectTab === 'mock' ? (
            <pre className="wb-json-pre">{schemaJsonText}</pre>
          ) : (
            <div className="wb-inspect-grid">
              {mergedData.rows.map((row) => (
                <div key={row.id} className="wb-inspect-token-row">
                  <code>{row.id}</code>
                  <span>{row.label[locale]}</span>
                  <span className="wb-badge">
                    {screen.kind === 'drawer' ? 'dao-drawer-row' : screen.kind === 'dialog' ? 'dao-dialog-field' : 'dao-table-row'}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {showSketchInspector && (
        <div className="wb-sketch-inspector" data-testid="wb-sketch-inspector-panel">
          <div className="wb-json-drawer-header">
            <span className="wb-json-drawer-title">
              {locale === 'en' ? 'Sketch Inspector & dce6 Promotion' : 'Sketch 微调检查器 · 沉淀至 dce6'}
            </span>
            <button
              type="button"
              className="wb-btn wb-btn--primary wb-btn--xs"
              onClick={() => {
                onPromoteToDesignSystem?.(screen, activeSketchOverride);
                setPromotedToast(true);
              }}
            >
              {promotedToast
                ? locale === 'en'
                  ? 'Promoted to dce6'
                  : '已沉淀至 dce6 设计系统'
                : locale === 'en'
                  ? 'Promote to dce6 Library'
                  : '一键沉淀至 dce6 设计系统'}
            </button>
          </div>
          <div className="wb-sketch-controls">
            <div className="wb-field">
              <span className="wb-field-label">{locale === 'en' ? 'Density' : '信息密度'}</span>
              <WorkbenchDropdown
                ariaLabel={locale === 'en' ? 'Sketch Density' : '微调密度'}
                size="sm"
                value={activeSketchOverride.density}
                options={[
                  { value: 'compact', label: locale === 'en' ? 'Compact' : '紧凑 (compact)' },
                  { value: 'comfortable', label: locale === 'en' ? 'Comfortable' : '舒适 (comfortable)' },
                  { value: 'spacious', label: locale === 'en' ? 'Spacious' : '宽松 (spacious)' },
                ]}
                onChange={(val) =>
                  updateSketchOverride({ density: val as SketchStyleOverride['density'] })
                }
              />
            </div>
            <div className="wb-field">
              <span className="wb-field-label">{locale === 'en' ? 'Radius' : '圆角规范'}</span>
              <WorkbenchDropdown
                ariaLabel={locale === 'en' ? 'Sketch Radius' : '微调圆角'}
                size="sm"
                value={activeSketchOverride.radius}
                options={[
                  { value: 'sm', label: 'sm' },
                  { value: 'md', label: 'md' },
                  { value: 'lg', label: 'lg' },
                ]}
                onChange={(val) =>
                  updateSketchOverride({ radius: val as SketchStyleOverride['radius'] })
                }
              />
            </div>
            <div className="wb-field">
              <span className="wb-field-label">{locale === 'en' ? 'Emphasis' : '层级强调'}</span>
              <WorkbenchDropdown
                ariaLabel={locale === 'en' ? 'Sketch Emphasis' : '微调强调色'}
                size="sm"
                value={activeSketchOverride.emphasis}
                options={[
                  { value: 'neutral', label: locale === 'en' ? 'Neutral' : '中性 (neutral)' },
                  { value: 'brand', label: locale === 'en' ? 'Brand' : '主品牌 (brand)' },
                  { value: 'subtle', label: locale === 'en' ? 'Subtle' : '弱衬托 (subtle)' },
                ]}
                onChange={(val) =>
                  updateSketchOverride({ emphasis: val as SketchStyleOverride['emphasis'] })
                }
              />
            </div>
            <div className="wb-field">
              <span className="wb-field-label">{locale === 'en' ? 'Pattern' : '沉淀模式'}</span>
              <WorkbenchDropdown
                ariaLabel={locale === 'en' ? 'Layout Variant' : '微调组件模式'}
                size="sm"
                value={activeSketchOverride.layoutVariant}
                options={[
                  { value: 'table', label: 'table' },
                  { value: 'split_drawer', label: 'split_drawer' },
                  { value: 'metric_cards', label: 'metric_cards' },
                ]}
                onChange={(val) =>
                  updateSketchOverride({ layoutVariant: val as SketchStyleOverride['layoutVariant'] })
                }
              />
            </div>
          </div>
        </div>
      )}

      {screen.status === 'outdated' && screen.changedSections && screen.changedSections.length > 0 && (
        <div className="wb-drift-banner" role="status">
          <span>
            {locale === 'en'
              ? `Prototype behind requirement updates: ${screen.changedSections
                  .map((c) => `${c.reqId} v${c.toVersion} (${c.sectionTitles.join(', ')})`)
                  .join(' · ')}`
              : `原型待对齐需求变更：${screen.changedSections
                  .map((c) => `${c.reqId} v${c.toVersion}（${c.sectionTitles.join('、')}）`)
                  .join(' · ')}`}
          </span>
          {!compact && onAlignScreen && (
            <button
              type="button"
              className="wb-btn wb-btn--xs wb-btn--primary"
              onClick={() => onAlignScreen(screen.id)}
            >
              {locale === 'en' ? 'Align Now' : '立即对齐'}
            </button>
          )}
        </div>
      )}

      {pinPlacementMode && (
        <div className="wb-pin-mode-banner" role="status">
          {locale === 'en'
            ? 'Pin placement active — click any tab, row, config card, or drawer/dialog layer to drop a pin.'
            : '画布标点模式已开启 · 点击任意标签页、列表行、配置项或抽屉/弹窗层即可放置标点'}
        </div>
      )}

      <div
        ref={viewportRef}
        className={`wb-wireframe-viewport ${pinPlacementMode ? 'wb-wireframe-viewport--pin-mode' : ''}`}
        data-sketch-density={activeSketchOverride.density}
        data-sketch-radius={activeSketchOverride.radius}
        data-sketch-emphasis={activeSketchOverride.emphasis}
        onClickCapture={handleViewportClickCapture}
      >
        <div className="wb-wireframe-topbar" data-wb-layer="header" data-wb-layer-zh="页面顶栏" data-wb-layer-en="Page Header" data-wb-req-id={screen.reqId}>
          <div>
            <h3 className="wb-wireframe-title">{tr(screen.name, locale)}</h3>
            <p className="wb-wireframe-subtitle">{tr(screen.description, locale)}</p>
          </div>

          <div className="wb-wireframe-topbar-controls">
            {hasVariantLayer && (
              <button
                type="button"
                className={`wb-btn wb-btn--sm ${uiState.variantOpen ? 'wb-btn--primary' : 'wb-btn--secondary'}`}
                data-wb-layer="variant-trigger"
                data-wb-layer-zh={screen.kind === 'dialog' ? '弹窗触发器' : '抽屉触发器'}
                data-wb-layer-en={screen.kind === 'dialog' ? 'Dialog Trigger' : 'Drawer Trigger'}
                data-wb-req-id={screen.reqId}
                onClick={() => onUiStateChange({ ...uiState, variantOpen: !uiState.variantOpen })}
              >
                {uiState.variantOpen
                  ? screen.kind === 'dialog'
                    ? locale === 'en'
                      ? 'Close Dialog'
                      : '收起弹窗层'
                    : locale === 'en'
                      ? 'Close Drawer'
                      : '收起抽屉层'
                  : screen.kind === 'dialog'
                    ? locale === 'en'
                      ? 'Open Dialog Layer'
                      : '打开弹窗层'
                    : locale === 'en'
                      ? 'Open Drawer Layer'
                      : '打开抽屉层'}
              </button>
            )}
          </div>
        </div>

        <div className="wb-wireframe-tabs" role="tablist" aria-label={locale === 'en' ? 'Prototype Layers' : '原型视图标签'}>
          <button
            type="button"
            role="tab"
            aria-selected={uiState.tab === 'list'}
            className={`wb-wireframe-tab ${uiState.tab === 'list' ? 'wb-wireframe-tab--active' : ''}`}
            data-wb-layer="tab-list"
            data-wb-layer-zh="标签页 · 概览"
            data-wb-layer-en="Tab · Overview"
            data-wb-req-id={screen.reqId}
            onClick={() => onUiStateChange({ ...uiState, tab: 'list' })}
          >
            {locale === 'en' ? 'Overview' : '概览'}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={uiState.tab === 'config'}
            className={`wb-wireframe-tab ${uiState.tab === 'config' ? 'wb-wireframe-tab--active' : ''}`}
            data-wb-layer="tab-config"
            data-wb-layer-zh="标签页 · 需求配置"
            data-wb-layer-en="Tab · Requirement Config"
            data-wb-req-id={screen.reqId}
            onClick={() => onUiStateChange({ ...uiState, tab: 'config' })}
          >
            {locale === 'en' ? 'Requirement Config' : '需求配置'}
          </button>

          <div
            className="wb-wireframe-filter"
            data-wb-layer="filter-bar"
            data-wb-layer-zh="筛选搜索栏"
            data-wb-layer-en="Filter Search Bar"
            data-wb-req-id={screen.reqId}
          >
            <input
              type="search"
              className="wb-input wb-input--sm"
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              placeholder={
                locale === 'en' ? 'Filter rows, values, reqId…' : '筛选字段、值或关联 reqId…'
              }
              aria-label={locale === 'en' ? 'Filter prototype rows' : '筛选原型数据行'}
            />
          </div>
        </div>

        {uiState.tab === 'list' ? (
          <div className="wb-wireframe-table" data-wb-layer="list-table" data-wb-layer-zh="概览数据表格" data-wb-layer-en="Overview Data Table" data-wb-req-id={screen.reqId}>
            <div className="wb-wireframe-table-head">
              <span>{tr(col0, locale)}</span>
              <span>{tr(col1, locale)}</span>
              <span>{tr(col2, locale)}</span>
            </div>

            {filteredRows.length === 0 ? (
              <div className="wb-wireframe-empty-rows">
                {locale === 'en' ? 'No matching data rows' : '没有匹配的数据行'}
              </div>
            ) : (
              filteredRows.map((row, idx) => {
                const isOpen = uiState.openRowIndex === idx;
                const highlighted = isRowHighlighted(row);
                const rowLabel = tr(row.label, locale);
                return (
                  <details
                    key={row.id}
                    open={isOpen}
                    className={`wb-wireframe-row ${isOpen ? 'wb-wireframe-row--open' : ''} ${
                      highlighted ? 'wb-wireframe-row--highlighted' : ''
                    }`}
                    data-highlighted={highlighted ? 'true' : 'false'}
                    data-wb-layer={`row-${row.id}`}
                    data-wb-layer-zh={`列表行 · ${row.label.zh}`}
                    data-wb-layer-en={`Row · ${row.label.en}`}
                    data-wb-req-id={row.reqId}
                  >
                    <summary
                      className="wb-wireframe-row-summary"
                      onClick={(e) => {
                        e.preventDefault();
                        if (pinPlacementMode) return;
                        onUiStateChange({
                          ...uiState,
                          openRowIndex: isOpen ? null : idx,
                        });
                        onRightAction({
                          reqId: row.reqId,
                          screenId: screen.id,
                          sectionId: row.sectionId,
                          label: rowLabel,
                        });
                      }}
                    >
                      <span className="wb-wireframe-cell-label">{rowLabel}</span>
                      <span className="wb-wireframe-cell-value">{tr(row.value, locale)}</span>
                      <span className="wb-wireframe-cell-ref">
                        <code className="wb-code-tag">{row.reqId}</code>
                        <span className="wb-caret">{isOpen ? '▾' : '▸'}</span>
                      </span>
                    </summary>

                    <div
                      className="wb-wireframe-row-detail"
                      data-wb-layer={`row-detail-${row.id}`}
                      data-wb-layer-zh={`展开详情 · ${row.label.zh}`}
                      data-wb-layer-en={`Expanded Detail · ${row.label.en}`}
                      data-wb-req-id={row.reqId}
                    >
                      <p className="wb-wireframe-detail-text">{tr(row.detail, locale)}</p>
                      <div className="wb-wireframe-detail-meta">
                        <span className="wb-chip wb-chip--subtle">
                          {row.reqId} · {row.sectionId}
                        </span>
                        <button
                          type="button"
                          className="wb-btn wb-btn--xs wb-btn--ghost"
                          onClick={() =>
                            onRightAction({
                              reqId: row.reqId,
                              screenId: screen.id,
                              sectionId: row.sectionId,
                              label: rowLabel,
                            })
                          }
                        >
                          {locale === 'en' ? 'Highlight Linked PRD' : '联动高亮文档章节'}
                        </button>
                      </div>
                    </div>
                  </details>
                );
              })
            )}
          </div>
        ) : (
          <div
            className="wb-wireframe-config"
            data-wb-layer="config-panel"
            data-wb-layer-zh="需求配置面板"
            data-wb-layer-en="Requirement Config Panel"
            data-wb-req-id={screen.reqId}
          >
            <div className="wb-wireframe-config-section">
              <h4 className="wb-wireframe-section-heading">
                {locale === 'en' ? 'Requirement Dependencies' : '关联需求依赖'}
              </h4>
              <div className="wb-wireframe-deps-grid">
                {screen.dependencies.map((dep) => {
                  const depHighlighted =
                    highlight?.reqId === dep.reqId &&
                    (!highlight.screenId || highlight.screenId === screen.id);
                  return (
                    <button
                      key={dep.reqId}
                      type="button"
                      className={`wb-wireframe-dep-card ${
                        depHighlighted ? 'wb-wireframe-dep-card--highlighted' : ''
                      }`}
                      data-highlighted={depHighlighted ? 'true' : 'false'}
                      data-wb-layer={`dep-${dep.reqId}`}
                      data-wb-layer-zh={`依赖需求 · ${dep.reqId}`}
                      data-wb-layer-en={`Dependency · ${dep.reqId}`}
                      data-wb-req-id={dep.reqId}
                      onClick={() =>
                        onRightAction({
                          reqId: dep.reqId,
                          screenId: screen.id,
                          sectionId: dep.sectionIds[0] ?? 'sec-1',
                          label: dep.reqId,
                        })
                      }
                    >
                      <span className="wb-wireframe-dep-id">{dep.reqId}</span>
                      <span className="wb-chip wb-chip--subtle">
                        {dep.appliedVersion === null
                          ? locale === 'en'
                            ? 'Draft'
                            : '草稿态'
                          : `v${dep.appliedVersion}`}
                      </span>
                      <span className="wb-wireframe-dep-sections">
                        {dep.sectionIds.join(', ')}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="wb-wireframe-config-section">
              <h4 className="wb-wireframe-section-heading">
                {locale === 'en' ? 'Bound Field Configuration' : '字段绑定与规则配置'}
              </h4>
              <div className="wb-wireframe-config-list">
                {filteredRows.map((row) => {
                  const highlighted = isRowHighlighted(row);
                  const rowLabel = tr(row.label, locale);
                  return (
                    <div
                      key={row.id}
                      className={`wb-wireframe-config-item ${
                        highlighted ? 'wb-wireframe-row--highlighted' : ''
                      }`}
                      data-highlighted={highlighted ? 'true' : 'false'}
                      data-wb-layer={`config-${row.id}`}
                      data-wb-layer-zh={`配置项 · ${row.label.zh}`}
                      data-wb-layer-en={`Config Item · ${row.label.en}`}
                      data-wb-req-id={row.reqId}
                      onClick={() =>
                        onRightAction({
                          reqId: row.reqId,
                          screenId: screen.id,
                          sectionId: row.sectionId,
                          label: rowLabel,
                        })
                      }
                    >
                      <div className="wb-wireframe-config-item-main">
                        <strong>{rowLabel}</strong>
                        <span className="wb-wireframe-config-val">{tr(row.value, locale)}</span>
                      </div>
                      <p className="wb-wireframe-detail-text">{tr(row.detail, locale)}</p>
                    </div>
                  );
                })}

                {Object.keys(mergedData.extras).length > 0 && (
                  <div className="wb-wireframe-config-extras">
                    {Object.entries(mergedData.extras).map(([key, val]) => (
                      <div key={key} className="wb-wireframe-config-extra-row">
                        <code>{key}</code>
                        <span>{typeof val === 'string' ? val : JSON.stringify(val)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {hasVariantLayer && uiState.variantOpen && (
          <div className="wb-wireframe-overlay">
            <div
              className={
                screen.kind === 'dialog' ? 'wb-wireframe-dialog' : 'wb-wireframe-drawer'
              }
              role="dialog"
              aria-label={tr(screen.name, locale)}
              data-wb-layer="variant-surface"
              data-wb-layer-zh={screen.kind === 'dialog' ? '弹窗层 · 规则确认' : '抽屉层 · 选项对比'}
              data-wb-layer-en={
                screen.kind === 'dialog' ? 'Dialog Layer · Confirmation' : 'Drawer Layer · Comparison'
              }
              data-wb-req-id={screen.reqId}
            >
              <div className="wb-wireframe-variant-head">
                <div>
                  <span className="wb-chip wb-chip--subtle">
                    {screen.kind === 'dialog'
                      ? locale === 'en'
                        ? 'Dialog'
                        : '弹窗层'
                      : locale === 'en'
                        ? 'Drawer'
                        : '抽屉层'}
                  </span>
                  <h4 className="wb-wireframe-variant-title">{tr(screen.name, locale)}</h4>
                </div>
                <button
                  type="button"
                  className="wb-btn wb-btn--ghost wb-btn--xs"
                  onClick={() => onUiStateChange({ ...uiState, variantOpen: false })}
                >
                  {locale === 'en' ? 'Close' : '关闭'}
                </button>
              </div>

              <div className="wb-wireframe-variant-body">
                <div className="wb-wireframe-radio-group" role="radiogroup">
                  {revisionChoices.map((choice) => {
                    const checked = selectedRevisionOption === choice.id;
                    return (
                      <label
                        key={choice.id}
                        className={`wb-wireframe-radio-card ${
                          checked ? 'wb-wireframe-radio-card--selected' : ''
                        }`}
                        data-wb-layer={`variant-choice-${choice.id}`}
                        data-wb-layer-zh={`${screen.kind === 'dialog' ? '弹窗选项' : '抽屉选项'} · ${choice.zh}`}
                        data-wb-layer-en={`Option · ${choice.en}`}
                        data-wb-req-id={screen.reqId}
                      >
                        <input
                          type="radio"
                          name={`wb-variant-${screen.id}`}
                          value={choice.id}
                          checked={checked}
                          onChange={() => {
                            setSelectedRevisionOption(choice.id);
                            onRightAction({
                              reqId: screen.reqId,
                              screenId: screen.id,
                              sectionId: mergedData.rows[0]?.sectionId ?? 'sec-1',
                              label: locale === 'en' ? choice.en : choice.zh,
                            });
                          }}
                        />
                        <div className="wb-wireframe-radio-content">
                          <span className="wb-wireframe-radio-title">
                            {locale === 'en' ? choice.en : choice.zh}
                          </span>
                          <span className="wb-wireframe-radio-desc">
                            {locale === 'en' ? choice.descEn : choice.descZh}
                          </span>
                        </div>
                      </label>
                    );
                  })}
                </div>

                <div className="wb-wireframe-revision-compare">
                  <div className="wb-wireframe-revision-col">
                    <span className="wb-chip wb-chip--subtle">
                      {locale === 'en' ? 'Active Binding' : '当前绑定'}
                    </span>
                    <p>{versionLabel}</p>
                  </div>
                  <div className="wb-wireframe-revision-col">
                    <span className="wb-chip wb-chip--subtle">
                      {locale === 'en' ? 'Primary Rows' : '核心规则条数'}
                    </span>
                    <p>{mergedData.rows.length}</p>
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}

        <div className="wb-pin-overlay" aria-label={locale === 'en' ? 'Layer Pins' : '层级标点'}>
          {visiblePins.map((pin) => {
            const isActive = pin.id === activePinId;
            return (
              <button
                key={pin.id}
                type="button"
                data-wb-pin-marker="true"
                data-pin-id={pin.id}
                className={`wb-pin ${isActive ? 'wb-pin--active' : ''} ${
                  pin.resolved ? 'wb-pin--resolved' : ''
                }`}
                style={{ left: `${pin.xPct}%`, top: `${pin.yPct}%` }}
                title={`${tr(pin.layerLabel, locale)}: ${pin.body}`}
                aria-label={`#${pin.pinNumber} ${tr(pin.layerLabel, locale)}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelectPin?.(pin);
                }}
              >
                #{pin.pinNumber}
              </button>
            );
          })}

          {pendingPin && pendingPin.screenId === screen.id && onSavePendingPin && (
            <>
              <span
                className="wb-pin wb-pin--draft"
                style={{ left: `${pendingPin.xPct}%`, top: `${pendingPin.yPct}%` }}
                aria-hidden="true"
              >
                +
              </span>
              <form
                data-wb-pin-popover="true"
                data-testid="wb-pin-inline-popover"
                role="dialog"
                aria-label={locale === 'en' ? 'Add comment' : '添加标点批注'}
                className={`wb-pin-popover ${pendingPin.xPct > 58 ? 'wb-pin-popover--flip-x' : ''} ${
                  pendingPin.yPct > 65 ? 'wb-pin-popover--flip-y' : ''
                }`}
                style={{ left: `${pendingPin.xPct}%`, top: `${pendingPin.yPct}%` }}
                onClick={(e) => e.stopPropagation()}
                onSubmit={(e) => {
                  e.preventDefault();
                  const trimmed = pinDraftText.trim();
                  if (!trimmed) return;
                  onSavePendingPin(trimmed);
                  setPinDraftText('');
                }}
              >
                <div className="wb-pin-popover-head">
                  <span className="wb-pin-popover-layer">{tr(pendingPin.layerLabel, locale)}</span>
                  <span className="wb-pin-popover-meta">
                    ({pendingPin.xPct.toFixed(0)}%, {pendingPin.yPct.toFixed(0)}%)
                  </span>
                </div>
                <textarea
                  ref={pinInputRef}
                  rows={2}
                  className="wb-pin-popover-input"
                  value={pinDraftText}
                  onChange={(e) => setPinDraftText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      setPinDraftText('');
                      onCancelPendingPin?.();
                    } else if ((e.key === 'Enter' && !e.shiftKey) || (e.key === 'Enter' && (e.metaKey || e.ctrlKey))) {
                      e.preventDefault();
                      const trimmed = pinDraftText.trim();
                      if (!trimmed) return;
                      onSavePendingPin(trimmed);
                      setPinDraftText('');
                    }
                  }}
                  placeholder={locale === 'en' ? 'Leave a comment' : '输入标点批注…'}
                />
                <div className="wb-pin-popover-actions">
                  <button
                    type="button"
                    className="wb-btn wb-btn--ghost wb-btn--xs"
                    onClick={() => {
                      setPinDraftText('');
                      onCancelPendingPin?.();
                    }}
                  >
                    {locale === 'en' ? 'Cancel' : '取消'}
                  </button>
                  <button
                    type="submit"
                    className="wb-btn wb-btn--primary wb-btn--xs"
                    disabled={!pinDraftText.trim()}
                  >
                    {locale === 'en' ? 'Add Comment' : '添加标点'}
                  </button>
                </div>
              </form>
            </>
          )}

          {!pendingPin && activePinId && (() => {
            const activePin = visiblePins.find((p) => p.id === activePinId);
            if (!activePin) return null;
            return (
              <div
                data-wb-pin-popover="true"
                data-testid="wb-pin-thread-popover"
                role="dialog"
                aria-label={`#${activePin.pinNumber} ${tr(activePin.layerLabel, locale)}`}
                className={`wb-pin-popover wb-pin-popover--thread ${
                  activePin.xPct > 58 ? 'wb-pin-popover--flip-x' : ''
                } ${activePin.yPct > 65 ? 'wb-pin-popover--flip-y' : ''}`}
                style={{ left: `${activePin.xPct}%`, top: `${activePin.yPct}%` }}
                onClick={(e) => e.stopPropagation()}
              >
                <div className="wb-pin-popover-head">
                  <span className="wb-pin-popover-layer">
                    #{activePin.pinNumber} · {tr(activePin.layerLabel, locale)}
                  </span>
                  <span className="wb-pin-popover-meta">
                    {activePin.author} · {activePin.createdAt}
                  </span>
                </div>
                <p className="wb-pin-popover-body">{activePin.body}</p>
                <div className="wb-pin-popover-actions">
                  {onToggleResolvePin && (
                    <button
                      type="button"
                      className="wb-btn wb-btn--ghost wb-btn--xs"
                      onClick={() => onToggleResolvePin(activePin.id)}
                    >
                      {activePin.resolved
                        ? locale === 'en'
                          ? 'Reopen'
                          : '重新打开'
                        : locale === 'en'
                          ? 'Resolve'
                          : '标记已解决'}
                    </button>
                  )}
                  <button
                    type="button"
                    className="wb-btn wb-btn--secondary wb-btn--xs"
                    onClick={() => onCloseActivePin?.()}
                  >
                    {locale === 'en' ? 'Close' : '关闭'}
                  </button>
                </div>
              </div>
            );
          })()}
        </div>
      </div>
    </section>
  );
};
