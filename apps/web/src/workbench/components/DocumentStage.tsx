import type { ReactElement } from 'react';
import { useMemo, useState } from 'react';
import { GitCompareArrows, Lock } from 'lucide-react';
import { DocumentMarkdownBody } from './DocumentMarkdownBody';
import { splitSectionIntoSubblocks, type SectionGranularity } from './subblocks';
import type {
  FeishuCommentItem,
  FeishuGateSummary,
  LocalizedText,
  PrdCompletenessResult,
  PrototypeScreen,
  RequirementItem,
  RequirementSection,
  SmartReferenceItem,
  SmartReferenceScope,
  TurnDiffSummary,
  TurnSectionDiff,
  VersionSelector,
  WorkbenchLocale,
} from '../types';

export type PrdCheckKey = PrdCompletenessResult['missingChecks'][number]['key'];

export interface DocumentStageProps {
  locale?: WorkbenchLocale;
  requirement: RequirementItem;
  version: VersionSelector;
  completeness: PrdCompletenessResult;
  linkedScreens: readonly PrototypeScreen[];
  smartReferences?: readonly SmartReferenceItem[];
  selectedReferenceIds?: readonly string[];
  comments: readonly FeishuCommentItem[];
  feishuGate?: FeishuGateSummary | null;
  highlightedSectionId?: string | null;
  activeCommentId?: string | null;
  turnDiff?: TurnDiffSummary | null;
  diffViewEnabled?: boolean;
  onToggleDiffView?: () => void;
  onOpenReview?: () => void;
  onLockRequirement?: () => void;
  onAiCompletePrd?: (missingKeys: PrdCheckKey[]) => void;
  figHref?: string;
  onGeneratePrototype?: () => void;
  generatePrototypeBusy?: boolean;
  documentBusy?: boolean;
  sourcePending?: boolean;
  syncFeedback?: string | undefined;
  verifyOnly?: boolean;
  onToggleReference?: (refId: string) => void;
  onOpenCompare?: () => void;
  onSelectPrototypeScreen?: (screenId: string) => void;
  onOpenFeishuDoc?: (url: string) => void;
  onSyncFeishu?: () => void;
  feishuSyncBusy?: boolean;
  onSelectComment?: (commentId: string, sectionId?: string) => void;
  onFocusSection?: (sectionId: string) => void;
  className?: string;
}

function pickText(text: LocalizedText, locale: WorkbenchLocale): string {
  return locale === 'en' ? text.en : text.zh;
}

function resolveSectionsForVersion(
  requirement: RequirementItem,
  version: VersionSelector,
): { sections: readonly RequirementSection[]; snapshotFound: boolean } {
  if (version === 'draft') {
    return { sections: requirement.draftSections, snapshotFound: true };
  }
  const snapshot = requirement.versions.find((v) => v.version === version);
  if (!snapshot) {
    return { sections: [], snapshotFound: false };
  }
  return { sections: snapshot.sections, snapshotFound: true };
}

/**
 * Read-only Feishu requirement document renderer for the `document` workspace stage.
 * Never renders a local editable Markdown editor; edits go through AI chat or Feishu.
 */
export function DocumentStage({
  locale = 'zh',
  requirement,
  version,
  completeness,
  linkedScreens,
  smartReferences = [],
  selectedReferenceIds = [],
  comments,
  feishuGate = null,
  highlightedSectionId = null,
  activeCommentId = null,
  turnDiff = null,
  diffViewEnabled = false,
  onToggleDiffView,
  onOpenReview,
  onLockRequirement,
  onAiCompletePrd,
  figHref,
  onGeneratePrototype,
  generatePrototypeBusy = false,
  documentBusy = false,
  sourcePending = false,
  syncFeedback,
  verifyOnly = false,
  onToggleReference,
  onOpenCompare,
  onSelectPrototypeScreen,
  onOpenFeishuDoc,
  onSyncFeishu,
  feishuSyncBusy = false,
  onSelectComment,
  onFocusSection,
  className,
}: DocumentStageProps): ReactElement {
  const [refScopeFilter, setRefScopeFilter] = useState<'all' | SmartReferenceScope>('all');
  const [granularityBySection, setGranularityBySection] = useState<
    Record<string, 'auto' | SectionGranularity>
  >({});

  const cycleGranularity = (sectionId: string, current: 'auto' | SectionGranularity) => {
    const next: SectionGranularity =
      current === 'auto' || current === 'subheading'
        ? 'block'
        : current === 'block'
          ? 'section'
          : 'subheading';
    setGranularityBySection((prev) => ({ ...prev, [sectionId]: next }));
  };

  const visibleSmartRefs = useMemo(() => {
    if (refScopeFilter === 'all') return smartReferences;
    return smartReferences.filter((item) => item.sourceScope === refScopeFilter);
  }, [smartReferences, refScopeFilter]);

  const diffBySection = useMemo(() => {
    const map = new Map<string, TurnSectionDiff>();
    if (!turnDiff) return map;
    for (const sec of turnDiff.sections) {
      map.set(sec.sectionId, sec);
      if (sec.sectionKey) map.set(`key:${sec.sectionKey}`, sec);
    }
    return map;
  }, [turnDiff]);

  const { sections, snapshotFound } = useMemo(
    () => resolveSectionsForVersion(requirement, version),
    [requirement, version],
  );

  const commentsBySection = useMemo(() => {
    const map = new Map<string, FeishuCommentItem[]>();
    for (const comment of comments) {
      if (!comment.sectionId) {
        continue;
      }
      const list = map.get(comment.sectionId) ?? [];
      list.push(comment);
      map.set(comment.sectionId, list);
    }
    return map;
  }, [comments]);

  const unanchoredComments = useMemo(() => {
    const sectionIds = new Set(sections.map((s) => s.id));
    return comments.filter((c) => !c.sectionId || !sectionIds.has(c.sectionId));
  }, [comments, sections]);

  const missingKeys = useMemo(
    () => completeness.missingChecks.map((check) => check.key),
    [completeness.missingChecks],
  );

  const missingLabels = completeness.missingChecks
    .map((check) => pickText(check.label, locale))
    .join(locale === 'en' ? ', ' : '、');

  const isBound = Boolean(requirement.feishuDocToken);
  const docTitle = requirement.feishuTitle || pickText(requirement.title, locale);

  return (
    <article
      className={['wb-document-stage', className].filter(Boolean).join(' ')}
      aria-label={locale === 'en' ? 'Feishu requirement document' : '飞书需求文档'}
    >
      <header className="wb-doc-header">
        <div className="wb-doc-title-row">
          <div className="wb-doc-title-group">
            <h2 className="wb-doc-title">{docTitle}</h2>
            <span className="wb-doc-version-pill">
              {version === 'draft'
                ? locale === 'en'
                  ? 'Current Draft (Read-only mirror)'
                  : '当前草稿（只读镜像）'
                : requirement.versions.find((item) => item.version === version)?.status === 'in_review'
                  ? locale === 'en' ? `Pending review · v${version}` : `待评审 · v${version}`
                  : locale === 'en' ? `Confirmed · v${version}` : `已确认 · v${version}`}
            </span>
          </div>

          <div className="wb-doc-actions">
            <span
              className={['wb-feishu-badge', isBound ? 'is-bound' : 'is-unbound'].join(' ')}
              title={requirement.feishuDocToken ?? undefined}
            >
              {isBound
                ? locale === 'en'
                  ? `Feishu Bound · ${requirement.feishuDocToken}`
                  : `已绑定飞书文档 · ${requirement.feishuDocToken}`
                : feishuGate?.step === 2
                  ? locale === 'en'
                    ? 'Doc Not Linked'
                    : '文档未关联飞书'
                  : locale === 'en'
                    ? 'Feishu Unbound'
                    : '未绑定飞书文档'}
              {feishuGate?.accountName ? ` (${feishuGate.accountName})` : ''}
            </span>

            {onSyncFeishu ? (
              <button type="button" className="wb-btn wb-btn-sm" disabled={feishuSyncBusy || documentBusy || generatePrototypeBusy} onClick={onSyncFeishu}>
                {feishuSyncBusy
                  ? (locale === 'en' ? 'Syncing…' : '正在同步…')
                  : verifyOnly ? (locale === 'en' ? 'Verify Feishu again' : '重新核对飞书')
                  : (locale === 'en' ? 'Sync Draft to Feishu' : '同步草稿到飞书')}
              </button>
            ) : null}

            {documentBusy && !feishuSyncBusy
              ? <span role="status">{locale === 'en' ? 'Updating requirement…' : '正在研讨并更新需求…'}</span>
              : syncFeedback && <span role="status">{syncFeedback}</span>}

            {requirement.feishuUrl ? (
              <a
                className="wb-feishu-open-link"
                href={requirement.feishuUrl}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => onOpenFeishuDoc?.(requirement.feishuUrl as string)}
              >
                {locale === 'en' ? 'Open in Feishu' : '在飞书中打开'}
              </a>
            ) : (
              <span className="wb-feishu-open-link is-disabled" aria-disabled="true">
                {locale === 'en' ? 'Open in Feishu' : '在飞书中打开'}
              </span>
            )}
          </div>
        </div>

        <div className="wb-doc-status-strip">
          <div
            className={[
              'wb-completeness-pill',
              completeness.passed ? 'is-passed' : 'is-incomplete',
            ].join(' ')}
          >
            <span className="wb-completeness-score">
              {locale === 'en'
                ? `PRD Completeness ${completeness.score}%`
                : `PRD 完整度 ${completeness.score}%`}
            </span>
            {completeness.missingChecks.length > 0 && (
              <span className="wb-completeness-missing">
                {locale === 'en' ? `Missing: ${missingLabels}` : `缺少：${missingLabels}`}
              </span>
            )}
            {(!completeness.passed || completeness.missingChecks.length > 0) && (
              <button
                type="button"
                className="wb-btn-ai-inline"
                onClick={() => onAiCompletePrd?.(missingKeys)}
              >
                {locale === 'en' ? 'Complete with AI' : '让 AI 补全'}
              </button>
            )}
          </div>

          <div
            className="wb-doc-proto-chips"
            role="group"
            aria-label={locale === 'en' ? 'Linked prototypes' : '关联原型'}
          >
            {onToggleDiffView && version === 'draft' && (
              <button
                type="button"
                className={`wb-btn wb-btn-sm ${diffViewEnabled ? 'wb-btn-primary' : ''}`}
                aria-pressed={diffViewEnabled}
                onClick={onToggleDiffView}
              >
                <GitCompareArrows size={13} aria-hidden="true" />
                <span>
                  {turnDiff && turnDiff.sections.length > 0
                    ? locale === 'en'
                      ? `Diff (+${turnDiff.added}/~${turnDiff.updated})`
                      : `Diff 视图 (+${turnDiff.added}/~${turnDiff.updated})`
                    : locale === 'en'
                      ? 'Diff View'
                      : 'Diff 视图'}
                </span>
              </button>
            )}
            {(onLockRequirement || onOpenReview) && version === 'draft' && (
              <button
                type="button"
                className="wb-btn wb-btn-sm"
                disabled={feishuSyncBusy || documentBusy || generatePrototypeBusy}
                onClick={onLockRequirement ?? onOpenReview}
              >
                <Lock size={13} aria-hidden="true" />
                <span>{onLockRequirement ? (locale === 'en' ? 'Lock requirement' : '锁定需求') : (locale === 'en' ? 'Review & Lock' : '去评审并锁定')}</span>
              </button>
            )}
            {figHref && <a className="wb-btn-ai-inline" target="_blank" rel="noopener" href={figHref}>
              {locale === 'en' ? 'FIG prototype' : 'FIG 交互原型'}
            </a>}
            {onGeneratePrototype && (
              <button
                type="button"
                className="wb-btn wb-btn-sm"
                disabled={generatePrototypeBusy || feishuSyncBusy || documentBusy || sourcePending}
                onClick={() => onGeneratePrototype()}
              >
                {generatePrototypeBusy
                  ? locale === 'en'
                    ? 'Generating Prototype…'
                    : '正在生成 FIG…'
                  : locale === 'en'
                    ? 'Generate Prototype'
                    : 'AI 生成 FIG'}
              </button>
            )}
            <button
              type="button"
              className="wb-chip wb-chip-compare"
              onClick={() => onOpenCompare?.()}
            >
              {locale === 'en' ? 'Open Compare' : '进入图文对照'}
            </button>
            {linkedScreens.map((screen) => (
              <button
                key={screen.id}
                type="button"
                className={[
                  'wb-chip wb-chip-screen',
                  screen.status === 'outdated' ? 'is-outdated' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
                onClick={() => onSelectPrototypeScreen?.(screen.id)}
              >
                <span>{pickText(screen.name, locale)}</span>
                {screen.status === 'outdated' && (
                  <span className="wb-status-pill is-outdated">
                    {locale === 'en' ? 'outdated' : '待同步'}
                  </span>
                )}
              </button>
            ))}
          </div>
        </div>
      </header>

      <div className="wb-doc-sections">
        {!snapshotFound ? (
          <div className="wb-doc-empty">
            {locale === 'en'
              ? `Version v${version} snapshot was not found.`
              : `未找到版本 v${version} 的文档快照。`}
          </div>
        ) : sections.length === 0 ? (
          <div className="wb-doc-empty">
            {locale === 'en'
              ? 'No requirement sections in this document yet.'
              : '当前需求文档暂无章节内容。'}
          </div>
        ) : (
          sections.map((section) => {
            const sectionComments = commentsBySection.get(section.id) ?? [];
            const activeComments = sectionComments.filter((c) => !c.resolved);
            const hasActiveComments = activeComments.length > 0;
            const isHighlighted = highlightedSectionId === section.id;
            const sectionDiff =
              version === 'draft'
                ? (diffBySection.get(section.id) ??
                  (section.key ? diffBySection.get(`key:${section.key}`) : undefined))
                : undefined;

            const sectionClasses = [
              'wb-doc-section',
              hasActiveComments ? 'has-comments' : '',
              isHighlighted ? 'is-highlighted' : '',
              sectionDiff ? `wb-doc-section--diff-${sectionDiff.status}` : '',
            ]
              .filter(Boolean)
              .join(' ');

            const sectionContent = pickText(section.body, locale);

            return (
              <section
                key={section.id}
                className={sectionClasses}
                data-section-id={section.id}
                onClick={() => onFocusSection?.(section.id)}
              >
                <div className="wb-doc-section-head">
                  <button
                    type="button"
                    className="wb-doc-section-title-btn"
                    onClick={(event) => {
                      event.stopPropagation();
                      onFocusSection?.(section.id);
                    }}
                  >
                    <span className="wb-doc-section-key">{section.key}</span>
                    <span className="wb-doc-section-title">{pickText(section.title, locale)}</span>
                  </button>
                  {sectionDiff && (
                    <span className={`wb-diff-pill wb-diff-pill--${sectionDiff.status}`}>
                      {sectionDiff.status === 'added'
                        ? locale === 'en'
                          ? 'New this turn'
                          : '本轮新增'
                        : locale === 'en'
                          ? 'Updated this turn'
                          : '本轮修改'}
                    </span>
                  )}
                  {hasActiveComments && (
                    <span className="wb-badge-count">
                      {locale === 'en'
                        ? `${activeComments.length} open`
                        : `${activeComments.length} 条未解决评论`}
                    </span>
                  )}
                  <button
                    type="button"
                    className="wb-granularity-btn"
                    title={locale === 'en' ? 'Switch split granularity for this section' : '切换本章节拆分粒度（子节 / 块级 / 整章）'}
                    onClick={(event) => {
                      event.stopPropagation();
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

                {sectionDiff && sectionDiff.lines.length > 0 && (
                  <details
                    className="wb-turn-diff wb-turn-diff--doc"
                    open={diffViewEnabled}
                    onClick={(event) => event.stopPropagation()}
                  >
                    <summary className="wb-turn-diff-summary">
                      {locale === 'en'
                        ? `View section diff (${sectionDiff.lines.length}${sectionDiff.truncatedLines ? `+` : ''} lines)`
                        : `查看本轮变更（${sectionDiff.lines.length}${sectionDiff.truncatedLines ? `+` : ''} 行）`}
                    </summary>
                    <div className="wb-turn-diff-lines">
                      {sectionDiff.lines.map((line, idx) => (
                        <div
                          key={`${section.id}-docdiff-${idx}`}
                          className={`wb-turn-diff-line wb-turn-diff-line--${line.kind}`}
                        >
                          <span className="wb-turn-diff-sign" aria-hidden="true">
                            {line.kind === 'add' ? '+' : '-'}
                          </span>
                          <span className="wb-turn-diff-text">{line.text}</span>
                        </div>
                      ))}
                      {sectionDiff.truncatedLines ? (
                        <div className="wb-turn-diff-more">
                          {locale === 'en'
                            ? `... and ${sectionDiff.truncatedLines} more lines`
                            : `… 另有 ${sectionDiff.truncatedLines} 行变更`}
                        </div>
                      ) : null}
                    </div>
                  </details>
                )}

                <div className="wb-doc-section-body">
                  {(() => {
                    const subblocks = splitSectionIntoSubblocks(
                      sectionContent,
                      section.id,
                      granularityBySection[section.id] ?? 'auto',
                    );
                    if (subblocks.length === 0) {
                      return <DocumentMarkdownBody content={sectionContent} sectionId={section.id} />;
                    }
                    return (
                      <div className="wb-subblock-list">
                        {subblocks.map((sub) => (
                          <div key={sub.id} className="wb-subblock" data-subblock-id={sub.id}>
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

                {section.keywords && section.keywords.length > 0 && (
                  <div className="wb-doc-section-keywords">
                    {section.keywords.map((kw) => (
                      <span key={kw} className="wb-doc-keyword-tag">
                        {kw}
                      </span>
                    ))}
                  </div>
                )}

                {sectionComments.length > 0 && (
                  <div className="wb-doc-comment-anchors">
                    {sectionComments.map((comment) => (
                      <button
                        key={comment.id}
                        type="button"
                        className={[
                          'wb-doc-comment-anchor',
                          comment.resolved ? 'is-resolved' : 'is-open',
                          activeCommentId === comment.id ? 'is-active' : '',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                        onClick={(event) => {
                          event.stopPropagation();
                          onSelectComment?.(comment.id, section.id);
                        }}
                      >
                        <span className="wb-doc-comment-author">{comment.author}</span>
                        <span className="wb-doc-comment-snippet">
                          {comment.quote || comment.body}
                        </span>
                        {comment.replies.length > 0 && (
                          <span className="wb-doc-comment-replies">
                            {comment.replies.length}
                          </span>
                        )}
                      </button>
                    ))}
                  </div>
                )}
              </section>
            );
          })
        )}

        {unanchoredComments.length > 0 && (
          <div className="wb-doc-unanchored-comments">
            <div className="wb-doc-unanchored-title">
              {locale === 'en' ? 'Document Comments' : '文档级飞书评论'}
            </div>
            <div className="wb-doc-comment-anchors">
              {unanchoredComments.map((comment) => (
                <button
                  key={comment.id}
                  type="button"
                  className={[
                    'wb-doc-comment-anchor',
                    comment.resolved ? 'is-resolved' : 'is-open',
                    activeCommentId === comment.id ? 'is-active' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  onClick={() => onSelectComment?.(comment.id, comment.sectionId)}
                >
                  <span className="wb-doc-comment-author">{comment.author}</span>
                  <span className="wb-doc-comment-snippet">{comment.quote || comment.body}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {smartReferences.length > 0 && (
          <div className="wb-doc-refs-box" data-testid="wb-doc-smart-refs">
            <div className="wb-section-head">
              <span className="wb-section-title">
                {locale === 'en'
                  ? 'Smart Prototype & Cross-Project References'
                  : '智能原型参考与跨项目样板索引'}
              </span>
              <div className="wb-ref-scope-tabs" role="tablist">
                {(
                  [
                    { key: 'all', zh: '全部', en: 'All' },
                    { key: 'current_project', zh: '本项目', en: 'Project' },
                    { key: 'cross_project', zh: '跨项目', en: 'Cross-project' },
                    { key: 'team_template', zh: '样板库', en: 'Templates' },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    role="tab"
                    aria-selected={refScopeFilter === item.key}
                    className={`wb-btn wb-btn-sm ${refScopeFilter === item.key ? 'wb-btn-primary' : ''}`}
                    onClick={() => setRefScopeFilter(item.key)}
                  >
                    {locale === 'en' ? item.en : item.zh}
                  </button>
                ))}
              </div>
            </div>

            <div className="wb-ref-grid">
              {visibleSmartRefs.map((ref) => {
                const isSelected = selectedReferenceIds.includes(ref.id) || ref.selected;
                return (
                  <button
                    key={ref.id}
                    type="button"
                    className={`wb-ref-card ${isSelected ? 'is-selected' : ''}`}
                    onClick={() => onToggleReference?.(ref.id)}
                  >
                    <div style={{ width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                      <strong style={{ fontSize: 12, color: 'var(--text-strong)' }}>
                        {pickText(ref.title, locale)}
                      </strong>
                      <span className={`wb-badge ${isSelected ? 'is-brand' : ''}`}>
                        {ref.sourceScope === 'cross_project'
                          ? locale === 'en'
                            ? `Cross · ${ref.sourceProjectName?.en ?? ''}`
                            : `跨项目 · ${ref.sourceProjectName?.zh ?? ''}`
                          : ref.sourceScope === 'current_project'
                            ? locale === 'en'
                              ? 'Project'
                              : '本项目'
                            : locale === 'en'
                              ? 'dce6'
                              : 'dce6 样板'}
                      </span>
                    </div>
                    <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                      {pickText(ref.matchReason, locale)}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </article>
  );
}
