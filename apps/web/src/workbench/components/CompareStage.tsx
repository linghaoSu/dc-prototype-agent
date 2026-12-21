import type { CSSProperties, ReactElement, ReactNode } from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { FigAnchor } from '@open-design/contracts';
import { Columns2, GitCompareArrows, LayoutGrid } from 'lucide-react';
import { DocumentMarkdownBody } from './DocumentMarkdownBody';
import { splitSectionIntoSubblocks, type SectionGranularity } from './subblocks';
import type {
  LocalizedText,
  PrototypeScreen,
  RequirementItem,
  RequirementSection,
  TurnDiffSummary,
  TurnSectionDiff,
  VersionSelector,
  WorkbenchLocale,
} from '../types';

export interface ComparePrototypePaneContext {
  version: VersionSelector;
  highlightedSectionId: string | null;
}

export interface CompareStageProps {
  locale?: WorkbenchLocale;
  version: VersionSelector;
  sections?: readonly RequirementSection[];
  requirement?: RequirementItem;
  highlightedSectionId?: string | null;
  activeDocSectionId?: string | null;
  activeAnchor?: FigAnchor | null;
  linkedSourceLabel?: string | null;
  screens?: readonly PrototypeScreen[];
  activeScreenId?: string | null;
  onSelectScreen?: (screenId: string) => void;
  turnDiff?: TurnDiffSummary | null;
  diffViewEnabled?: boolean;
  onToggleDiffView?: () => void;
  onHighlightFromDoc: (
    sectionId: string,
    subblock?: { id: string; title: string; body: string; granularity:'block'|'subheading' },
  ) => void;
  onClearHighlight?: () => void;
  renderPrototypePane: ReactNode | ((context: ComparePrototypePaneContext) => ReactNode);
  className?: string;
}

function pickText(text: LocalizedText, locale: WorkbenchLocale): string {
  return locale === 'en' ? text.en : text.zh;
}

function formatVersionLabel(version: VersionSelector, locale: WorkbenchLocale): string {
  if (version === 'draft') {
    return locale === 'en' ? 'Current Draft' : '当前草稿';
  }
  return `v${version}`;
}

function resolveSections(
  sections: readonly RequirementSection[] | undefined,
  requirement: RequirementItem | undefined,
  version: VersionSelector,
): readonly RequirementSection[] {
  if (sections) {
    return sections;
  }
  if (!requirement) {
    return [];
  }
  if (version === 'draft') {
    return requirement.draftSections;
  }
  return requirement.versions.find((v) => v.version === version)?.sections ?? [];
}

/**
 * Side-by-side Compare stage pairing the read-only PRD sections for a single
 * `VersionSelector` with the matching prototype pane for that exact version.
 * Supports bidirectional highlight linkage without remounting either pane.
 */
export function CompareStage({
  locale = 'zh',
  version,
  sections,
  requirement,
  highlightedSectionId = null,
  activeDocSectionId,
  activeAnchor,
  linkedSourceLabel = null,
  screens = [],
  activeScreenId = null,
  onSelectScreen,
  turnDiff = null,
  diffViewEnabled = false,
  onToggleDiffView,
  onHighlightFromDoc,
  onClearHighlight,
  renderPrototypePane,
  className,
}: CompareStageProps): ReactElement {
  const [internalDocSectionId, setInternalDocSectionId] = useState<string | null>(null);
  const [selectedSubblockId, setSelectedSubblockId] = useState<string | null>(null);
  const [granularityBySection, setGranularityBySection] = useState<
    Record<string, 'auto' | SectionGranularity>
  >({});
  const [hoveredSectionId, setHoveredSectionId] = useState<string | null>(null);

  const cycleGranularity = (sectionId: string, current: 'auto' | SectionGranularity) => {
    const next: SectionGranularity =
      current === 'auto' || current === 'subheading'
        ? 'block'
        : current === 'block'
          ? 'section'
          : 'subheading';
    setGranularityBySection((prev) => ({ ...prev, [sectionId]: next }));
  };
  const [allStatesExpanded, setAllStatesExpanded] = useState(false);
  const [leftWidthPct, setLeftWidthPct] = useState<number>(() => {
    try {
      const saved = Number(window.localStorage.getItem('wb:compare-split-pct'));
      return Number.isFinite(saved) && saved >= 25 && saved <= 75 ? saved : 44;
    } catch {
      return 44;
    }
  });
  const [isDraggingSplit, setIsDraggingSplit] = useState(false);
  const splitContainerRef = useRef<HTMLDivElement | null>(null);
  const sectionRefs = useRef<Map<string, HTMLElement>>(new Map());

  const diffBySection = useMemo(() => {
    const map = new Map<string, TurnSectionDiff>();
    if (!turnDiff) return map;
    for (const sec of turnDiff.sections) {
      map.set(sec.sectionId, sec);
      if (sec.sectionKey) map.set(`key:${sec.sectionKey}`, sec);
    }
    return map;
  }, [turnDiff]);

  useEffect(() => {
    if (!isDraggingSplit) return;
    const handleMove = (event: MouseEvent) => {
      const box = splitContainerRef.current?.getBoundingClientRect();
      if (!box || box.width <= 0) return;
      const pct = Math.min(75, Math.max(25, ((event.clientX - box.left) / box.width) * 100));
      setLeftWidthPct(Number(pct.toFixed(1)));
    };
    const handleUp = () => {
      setIsDraggingSplit(false);
      try {
        window.localStorage.setItem('wb:compare-split-pct', String(leftWidthPct));
      } catch {
        // Ignore storage errors
      }
    };
    window.addEventListener('mousemove', handleMove);
    window.addEventListener('mouseup', handleUp);
    return () => {
      window.removeEventListener('mousemove', handleMove);
      window.removeEventListener('mouseup', handleUp);
    };
  }, [isDraggingSplit, leftWidthPct]);

  const resolvedSections = useMemo(
    () => resolveSections(sections, requirement, version),
    [sections, requirement, version],
  );

  const selectedDocSectionId =
    activeDocSectionId !== undefined ? activeDocSectionId : internalDocSectionId;

  useEffect(() => {
    if (!highlightedSectionId) {
      return;
    }
    const target = sectionRefs.current.get(highlightedSectionId);
    if (target && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ block: 'nearest' });
    }
  }, [highlightedSectionId]);

  useEffect(() => {
    if (activeAnchor === undefined) return;
    const block=activeAnchor?.block;
    setSelectedSubblockId(block?.id??null);
    if(!activeAnchor||!block)return;
    const section=activeAnchor.section;
    setGranularityBySection(prev=>prev[section]===block.granularity?prev:{...prev,[section]:block.granularity});
    const tick=requestAnimationFrame(()=>{
      const item=Array.from(sectionRefs.current.get(section)?.querySelectorAll<HTMLElement>('[data-subblock-id]')??[])
        .find(el=>el.dataset.subblockId===block.id);
      item?.scrollIntoView?.({block:'nearest'});
    });
    return ()=>cancelAnimationFrame(tick);
  },[activeAnchor]);

  const versionLabel = formatVersionLabel(version, locale);
  const versionAttr = String(version);

  const prototypeContent =
    typeof renderPrototypePane === 'function'
      ? renderPrototypePane({ version, highlightedSectionId: highlightedSectionId ?? null })
      : renderPrototypePane;

  return (
    <div
      ref={splitContainerRef}
      className={['wb-split-compare', isDraggingSplit ? 'is-resizing' : '', className].filter(Boolean).join(' ')}
      data-compare-version={versionAttr}
      style={{ gridTemplateColumns: `minmax(260px, ${leftWidthPct}%) 7px minmax(300px, 1fr)` } as CSSProperties}
    >
      <section
        className="wb-compare-pane wb-compare-left"
        aria-label={locale === 'en' ? 'Requirement sections' : '需求文档对照区'}
        data-compare-version={versionAttr}
      >
        <header className="wb-compare-pane-header">
          <div className="wb-compare-pane-title-group">
            <span className="wb-compare-pane-title">
              {locale === 'en' ? 'Requirement Document' : '需求文档'}
            </span>
            <span className="wb-compare-version-badge">{versionLabel}</span>
          </div>
          <div className="wb-compare-pane-actions">
            {onToggleDiffView && (
              <button
                type="button"
                className={`wb-btn wb-btn-sm ${diffViewEnabled ? 'wb-btn-primary' : ''}`}
                aria-pressed={diffViewEnabled}
                onClick={onToggleDiffView}
              >
                <GitCompareArrows size={13} aria-hidden="true" />
                <span>{locale === 'en' ? 'Diff' : 'Diff 视图'}</span>
              </button>
            )}
            {(highlightedSectionId || linkedSourceLabel) && (
              <div className="wb-compare-link-status">
                <span className="wb-link-dot" aria-hidden="true" />
                <span className="wb-compare-link-label">
                  {linkedSourceLabel ??
                    (locale === 'en' ? 'Linked from prototype' : '已关联原型定位')}
                </span>
                {onClearHighlight && (
                  <button
                    type="button"
                    className="wb-compare-link-clear"
                    aria-label={locale === 'en' ? 'Clear highlight' : '清除定位'}
                    onClick={() => {
                      if (activeDocSectionId === undefined) {
                        setInternalDocSectionId(null);
                      }
                      onClearHighlight();
                    }}
                  >
                    ×
                  </button>
                )}
              </div>
            )}
          </div>
        </header>

        <div className="wb-compare-left-body">
          {resolvedSections.length === 0 ? (
            <div className="wb-compare-empty">
              {locale === 'en'
                ? `No sections available for ${versionLabel}.`
                : `${versionLabel} 暂无可对照的需求章节。`}
            </div>
          ) : (
            resolvedSections.map((section) => {
              const isHighlightedFromProto = highlightedSectionId === section.id;
              const isSelectedFromDoc = selectedDocSectionId === section.id;
              const isHovered = hoveredSectionId === section.id;
              const isActive = isHighlightedFromProto || isSelectedFromDoc;
              const sectionDiff =
                version === 'draft'
                  ? (diffBySection.get(section.id) ??
                    (section.key ? diffBySection.get(`key:${section.key}`) : undefined))
                  : undefined;

              const sectionClasses = [
                'wb-compare-section',
                isHighlightedFromProto ? 'is-highlighted' : '',
                isSelectedFromDoc ? 'is-selected' : '',
                isHovered ? 'is-hovered' : '',
              ]
                .filter(Boolean)
                .join(' ');

              const bodyText = pickText(section.body, locale);

              const handleSelectSection = () => {
                if (activeDocSectionId === undefined) {
                  setInternalDocSectionId(section.id);
                }
                setSelectedSubblockId(null);
                onHighlightFromDoc(section.id);
              };

              return (
                <article
                  key={section.id}
                  ref={(el) => {
                    if (el) {
                      sectionRefs.current.set(section.id, el);
                    } else {
                      sectionRefs.current.delete(section.id);
                    }
                  }}
                  className={sectionClasses}
                  data-section-id={section.id}
                  onMouseEnter={() => setHoveredSectionId(section.id)}
                  onMouseLeave={() => setHoveredSectionId((curr) => (curr === section.id ? null : curr))}
                >
                  <div
                    role="button"
                    tabIndex={0}
                    className="wb-compare-section-trigger"
                    aria-pressed={isActive}
                    onClick={(event) => {
                      if ((event.target as HTMLElement | null)?.closest('a, details, summary')) {
                        return;
                      }
                      handleSelectSection();
                    }}
                    onKeyDown={(event) => {
                      if (event.target !== event.currentTarget) {
                        return;
                      }
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        handleSelectSection();
                      }
                    }}
                  >
                    <div className="wb-compare-section-head">
                      <span className="wb-compare-section-key">{section.key}</span>
                      <span className="wb-compare-section-title">
                        {pickText(section.title, locale)}
                      </span>
                      {sectionDiff && (
                        <span className={`wb-diff-pill wb-diff-pill--${sectionDiff.status}`}>
                          {sectionDiff.status === 'added'
                            ? locale === 'en'
                              ? 'New'
                              : '本轮新增'
                            : locale === 'en'
                              ? 'Updated'
                              : '本轮修改'}
                        </span>
                      )}
                      {isHighlightedFromProto && (
                        <span className="wb-link-dot" aria-hidden="true" />
                      )}
                      <button
                        type="button"
                        className="wb-granularity-btn"
                        title={locale === 'en' ? 'Switch split granularity' : '切换本章节拆分粒度（子节 / 块级 / 整章）'}
                        onClick={(event) => {
                          event.stopPropagation();
                          if (selectedDocSectionId === section.id && selectedSubblockId) {
                            setSelectedSubblockId(null);
                            onHighlightFromDoc(section.id);
                          }
                          cycleGranularity(section.id, granularityBySection[section.id] ?? 'auto');
                        }}
                      >
                        {(() => {
                          const g = granularityBySection[section.id] ?? 'auto';
                          if (g === 'block') return locale === 'en' ? 'Block' : '按块';
                          if (g === 'section') return locale === 'en' ? 'Whole' : '整章';
                          return locale === 'en' ? 'Sub' : '按子节';
                        })()}
                      </button>
                    </div>
                    {diffViewEnabled && sectionDiff && sectionDiff.lines.length > 0 && (
                      <div className="wb-turn-diff wb-turn-diff--doc">
                        <div className="wb-turn-diff-lines">
                          {sectionDiff.lines.map((line, idx) => (
                            <div
                              key={`${section.id}-cmpdiff-${idx}`}
                              className={`wb-turn-diff-line wb-turn-diff-line--${line.kind}`}
                            >
                              <span className="wb-turn-diff-sign" aria-hidden="true">
                                {line.kind === 'add' ? '+' : '-'}
                              </span>
                              <span className="wb-turn-diff-text">{line.text}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                    <div className="wb-compare-section-body">
                      {(() => {
                        const subblocks = splitSectionIntoSubblocks(
                          bodyText,
                          section.id,
                          granularityBySection[section.id] ?? 'auto',
                        );
                        if (subblocks.length === 0) {
                          return <DocumentMarkdownBody content={bodyText} sectionId={`cmp-${section.id}`} />;
                        }
                        return (
                          <div className="wb-subblock-list">
                            {subblocks.map((sub) => (
                              <div
                                key={sub.id}
                                className={`wb-subblock${selectedSubblockId === sub.id ? ' is-selected' : ''}`}
                                data-subblock-id={sub.id}
                                onClick={(event) => {
                                  if ((event.target as HTMLElement | null)?.closest('a')) return;
                                  event.stopPropagation();
                                  setSelectedSubblockId(sub.id);
                                  if (activeDocSectionId === undefined) {
                                    setInternalDocSectionId(section.id);
                                  }
                                  onHighlightFromDoc(section.id, {
                                    id: sub.id,
                                    granularity:granularityBySection[section.id]==='block'?'block':'subheading',
                                    title: sub.title ?? '',
                                    body: sub.body,
                                  });
                                }}
                              >
                                {sub.title && (
                                  <div className="wb-subblock-head">
                                    <span className="wb-subblock-anchor">#{sub.anchorCode}</span>
                                    <strong className="wb-subblock-title">{sub.title}</strong>
                                  </div>
                                )}
                                {sub.body && (
                                  <DocumentMarkdownBody content={sub.body} sectionId={sub.id} />
                                )}
                              </div>
                            ))}
                          </div>
                        );
                      })()}
                    </div>
                  </div>
                </article>
              );
            })
          )}
        </div>
      </section>

      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={locale === 'en' ? 'Resize compare panes' : '拖拽调整左右对照宽度'}
        className={`wb-compare-resizer${isDraggingSplit ? ' is-dragging' : ''}`}
        onMouseDown={(event) => {
          event.preventDefault();
          setIsDraggingSplit(true);
        }}
      />

      <section
        className="wb-compare-pane wb-compare-right"
        aria-label={locale === 'en' ? 'Prototype preview' : '原型对照区'}
        data-compare-version={versionAttr}
      >
        <header className="wb-compare-pane-header">
          <div className="wb-compare-pane-title-group">
            <span className="wb-compare-pane-title">
              {locale === 'en' ? 'Prototype Preview' : '交互原型'}
            </span>
            <span className="wb-compare-version-badge">{versionLabel}</span>
          </div>
          {screens.length > 1 && onSelectScreen && (
            <button
              type="button"
              className={`wb-btn wb-btn-sm ${allStatesExpanded ? 'wb-btn-primary' : ''}`}
              aria-pressed={allStatesExpanded}
              onClick={() => setAllStatesExpanded((prev) => !prev)}
            >
              {allStatesExpanded ? <Columns2 size={13} aria-hidden="true" /> : <LayoutGrid size={13} aria-hidden="true" />}
              <span>
                {allStatesExpanded
                  ? locale === 'en'
                    ? 'Single Frame'
                    : '返回单帧预览'
                  : locale === 'en'
                    ? `All States (${screens.length})`
                    : `展开全部状态 (${screens.length})`}
              </span>
            </button>
          )}
        </header>
        {screens.length > 1 && onSelectScreen && (
          <div className="wb-compare-kf-strip" role="tablist" aria-label={locale === 'en' ? 'Prototype keyframes' : '原型关键帧'}>
            {screens.map((scr) => (
              <button
                key={scr.id}
                type="button"
                role="tab"
                aria-selected={scr.id === activeScreenId}
                className={`wb-compare-kf-chip${scr.id === activeScreenId ? ' is-active' : ''}`}
                onClick={() => {
                  setAllStatesExpanded(false);
                  onSelectScreen(scr.id);
                }}
              >
                {pickText(scr.name, locale)}
              </button>
            ))}
          </div>
        )}
        <div className="wb-compare-right-body">
          {allStatesExpanded && screens.length > 0 && onSelectScreen ? (
            <div className="wb-compare-all-states">
              {screens.map((scr) => (
                <button
                  key={scr.id}
                  type="button"
                  className={`wb-compare-state-card${scr.id === activeScreenId ? ' is-active' : ''}`}
                  onClick={() => {
                    setAllStatesExpanded(false);
                    onSelectScreen(scr.id);
                  }}
                >
                  <div className="wb-compare-state-card-head">
                    <strong>{pickText(scr.name, locale)}</strong>
                    <span className="wb-compare-version-badge">{scr.status}</span>
                  </div>
                  <span className="wb-muted">{scr.id}</span>
                </button>
              ))}
            </div>
          ) : (
            prototypeContent
          )}
        </div>
      </section>
    </div>
  );
}
