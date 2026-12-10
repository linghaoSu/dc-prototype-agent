import type { ReactElement, ReactNode } from 'react';
import { useMemo, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import {
  resolveRepoForModule,
  type ProjectRepoMapping,
} from './project-repo-mapping';
import { WorkbenchDropdown } from './WorkbenchDropdown';
import type {
  DevTicketDraft,
  DevTicketItem,
  DevTicketProvider,
  DevTicketStatus,
  FeishuCommentItem,
  FeishuCommentsStatus,
  FeishuGateSummary,
  LocalizedText,
  PrdCompletenessResult,
  PrototypeScreen,
  RequirementItem,
  RequirementSection,
  RequirementVersionSnapshot,
  VerificationCheckItem,
  VerificationReport,
  WorkbenchLocale,
} from '../types';

export type ReviewMissingCheckKey = PrdCompletenessResult['missingChecks'][number]['key'];

export interface FeishuWarningInfo {
  message: string;
  detail?: string;
  retryable?: boolean;
}

export interface FeishuWarningProps {
  locale?: WorkbenchLocale;
  warning: FeishuWarningInfo | string;
  onRetry?: () => void;
  retrying?: boolean;
  className?: string;
}

export interface ReviewSectionChange {
  sectionId: string;
  key: string;
  title: LocalizedText;
  kind: 'added' | 'updated' | 'removed';
}

export interface ConfirmLockPayload {
  version: number;
  note: string;
  mrReviewMode: boolean;
}

export interface ReviewStageProps {
  locale?: WorkbenchLocale;
  requirement: RequirementItem;
  nextVersion?: number;
  completeness: PrdCompletenessResult;
  linkedScreens: readonly PrototypeScreen[];
  comments: readonly FeishuCommentItem[];
  feishuCommentsStatus?: FeishuCommentsStatus;
  onRefreshFeishuComments?: () => void;
  feishuGate?: FeishuGateSummary | null;
  feishuWarning?: FeishuWarningInfo | string | null;
  feishuDrift?: ReactNode;
  sectionChanges?: readonly ReviewSectionChange[];
  note?: string;
  onNoteChange?: (note: string) => void;
  mrReviewAvailable?: boolean;
  mrReviewEnabled?: boolean;
  onMrReviewChange?: (enabled: boolean) => void;
  isLocking?: boolean;
  canLock?: boolean;
  live?: boolean;
  isRetryingFeishu?: boolean;
  onAiAutoComplete?: (missingKeys: ReviewMissingCheckKey[]) => void;
  onJumpToComments?: (firstUnresolved?: FeishuCommentItem) => void;
  onOpenCompare?: () => void;
  onRetryFeishu?: () => void;
  onConfirmLock: (payload: ConfirmLockPayload) => void;
  renderConfirmation?: (payload: ConfirmLockPayload, onClose: () => void) => ReactNode;
  ticketDrafts?: readonly DevTicketDraft[];
  devTickets?: readonly DevTicketItem[];
  repoMapping?: ProjectRepoMapping | null;
  onCreateDevTicket?: (draft: DevTicketDraft, provider: DevTicketProvider) => void;
  onPushDevTicketStatus?: (ticketId: string, status: DevTicketStatus) => void;
  onPullDevTicketStatus?: (ticketId: string) => void;
  onPullAllDevTickets?: () => void;
  verificationReport?: VerificationReport | null;
  onJumpToVerificationItem?: (item: VerificationCheckItem) => void;
  className?: string;
}

const FEISHU_COMMENTS_STATUS_TEXT: Record<Exclude<FeishuCommentsStatus, 'ready'>, LocalizedText> = {
  unbound: { zh: '当前需求未关联飞书文档。', en: 'This requirement has no linked Feishu document.' },
  loading: { zh: '正在读取飞书评论…', en: 'Reading Feishu comments…' },
  unavailable: { zh: '暂时无法读取飞书评论。', en: 'Feishu comments could not be read.' },
};

function pickText(text: LocalizedText, locale: WorkbenchLocale): string {
  return locale === 'en' ? text.en : text.zh;
}

function findLatestLockedSnapshot(
  versions: readonly RequirementVersionSnapshot[],
): RequirementVersionSnapshot | null {
  const confirmed = versions.filter((v) => v.status === 'confirmed');
  const pool = confirmed.length > 0 ? confirmed : versions;
  if (pool.length === 0) {
    return null;
  }
  return pool.reduce((latest, curr) => (curr.version > latest.version ? curr : latest));
}

function resolveNextVersion(requirement: RequirementItem, explicitNext?: number): number {
  if (explicitNext !== undefined) {
    return explicitNext;
  }
  let maxVer = requirement.currentVersion ?? 0;
  for (const snap of requirement.versions) {
    if (snap.version > maxVer) {
      maxVer = snap.version;
    }
  }
  return maxVer + 1;
}

function computeSectionDiff(
  draftSections: readonly RequirementSection[],
  previousSections: readonly RequirementSection[],
): { changes: ReviewSectionChange[]; unchangedCount: number } {
  const prevById = new Map<string, RequirementSection>();
  for (const sec of previousSections) {
    prevById.set(sec.id, sec);
  }
  const draftIds = new Set(draftSections.map((s) => s.id));
  const changes: ReviewSectionChange[] = [];
  let unchangedCount = 0;

  for (const sec of draftSections) {
    const prev = prevById.get(sec.id);
    if (!prev) {
      changes.push({
        sectionId: sec.id,
        key: sec.key,
        title: sec.title,
        kind: 'added',
      });
      continue;
    }
    const changed =
      sec.title.zh !== prev.title.zh ||
      sec.title.en !== prev.title.en ||
      sec.body.zh !== prev.body.zh ||
      sec.body.en !== prev.body.en;
    if (changed) {
      changes.push({
        sectionId: sec.id,
        key: sec.key,
        title: sec.title,
        kind: 'updated',
      });
    } else {
      unchangedCount += 1;
    }
  }

  for (const prev of previousSections) {
    if (!draftIds.has(prev.id)) {
      changes.push({
        sectionId: prev.id,
        key: prev.key,
        title: prev.title,
        kind: 'removed',
      });
    }
  }

  return { changes, unchangedCount };
}

function formatDiffKindLabel(kind: ReviewSectionChange['kind'], locale: WorkbenchLocale): string {
  switch (kind) {
    case 'added':
      return locale === 'en' ? 'Added' : '新增';
    case 'updated':
      return locale === 'en' ? 'Updated' : '修改';
    case 'removed':
      return locale === 'en' ? 'Removed' : '移除';
  }
}

function formatScreenStatusLabel(
  status: PrototypeScreen['status'],
  locale: WorkbenchLocale,
): string {
  switch (status) {
    case 'aligned':
      return locale === 'en' ? 'Aligned' : '已对齐';
    case 'outdated':
      return locale === 'en' ? 'Outdated' : '待同步';
    case 'pending':
      return locale === 'en' ? 'Pending' : '待生成';
    case 'generating':
      return locale === 'en' ? 'Generating' : '生成中';
  }
}

/**
 * Retryable Feishu partial-warning banner displayed when Feishu snapshot or
 * comment synchronization returned a non-fatal warning.
 */
export function FeishuWarning({
  locale = 'zh',
  warning,
  onRetry,
  retrying = false,
  className,
}: FeishuWarningProps): ReactElement {
  const normalized: FeishuWarningInfo =
    typeof warning === 'string' ? { message: warning, retryable: true } : warning;
  const canRetry = normalized.retryable !== false && onRetry !== undefined;

  return (
    <div
      className={['wb-feishu-warning', className].filter(Boolean).join(' ')}
      role="alert"
    >
      <div className="wb-feishu-warning-content">
        <strong className="wb-feishu-warning-title">
          {locale === 'en' ? 'Feishu Sync Partial Warning' : '飞书同步部分异常提示'}
        </strong>
        <p className="wb-feishu-warning-message">{normalized.message}</p>
        {normalized.detail && <p className="wb-feishu-warning-detail">{normalized.detail}</p>}
      </div>
      {canRetry && (
        <button
          type="button"
          className="wb-feishu-warning-retry"
          disabled={retrying}
          onClick={onRetry}
        >
          {retrying
            ? locale === 'en'
              ? 'Retrying...'
              : '重试中...'
            : locale === 'en'
              ? 'Retry sync'
              : '重试同步'}
        </button>
      )}
    </div>
  );
}

/**
 * AI-Native Review Stage combining the AI pre-review brief (completeness,
 * non-blocking unresolved Feishu comments, section-level diff, and co-evolving
 * prototype alignment) with the explicit human version-lock boundary.
 */
export function ReviewStage({
  locale = 'zh',
  requirement,
  nextVersion,
  completeness,
  linkedScreens,
  comments,
  feishuCommentsStatus = 'ready',
  onRefreshFeishuComments,
  feishuGate = null,
  feishuWarning = null,
  feishuDrift,
  sectionChanges,
  note,
  onNoteChange,
  mrReviewAvailable = false,
  mrReviewEnabled,
  onMrReviewChange,
  isLocking = false,
  canLock = true,
  live = false,
  isRetryingFeishu = false,
  onAiAutoComplete,
  onJumpToComments,
  onOpenCompare,
  onRetryFeishu,
  onConfirmLock,
  renderConfirmation,
  ticketDrafts = [],
  devTickets = [],
  repoMapping = null,
  onCreateDevTicket,
  onPushDevTicketStatus,
  onPullDevTicketStatus,
  onPullAllDevTickets,
  verificationReport = null,
  onJumpToVerificationItem,
  className,
}: ReviewStageProps): ReactElement {
  const [internalNote, setInternalNote] = useState('');
  const [internalMrReview, setInternalMrReview] = useState(false);
  const [confirmation, setConfirmation] = useState<ConfirmLockPayload | null>(null);
  const [selectedProvider, setSelectedProvider] = useState<DevTicketProvider>('gitlab_issue');

  const currentNote = note !== undefined ? note : internalNote;
  const currentMrReview = mrReviewEnabled !== undefined ? mrReviewEnabled : internalMrReview;

  const setNoteValue = (next: string) => {
    if (note === undefined) {
      setInternalNote(next);
    }
    onNoteChange?.(next);
  };

  const setMrReviewValue = (next: boolean) => {
    if (mrReviewEnabled === undefined) {
      setInternalMrReview(next);
    }
    onMrReviewChange?.(next);
  };

  const targetVersion = useMemo(
    () => resolveNextVersion(requirement, nextVersion),
    [nextVersion, requirement],
  );

  const previousSnapshot = useMemo(
    () => findLatestLockedSnapshot(requirement.versions),
    [requirement.versions],
  );

  const diffSummary = useMemo(() => {
    if (sectionChanges) {
      const unchangedCount = Math.max(
        0,
        requirement.draftSections.length -
          sectionChanges.filter((c) => c.kind !== 'removed').length,
      );
      return { changes: sectionChanges, unchangedCount };
    }
    return computeSectionDiff(requirement.draftSections, previousSnapshot?.sections ?? []);
  }, [previousSnapshot, requirement.draftSections, sectionChanges]);

  const unresolvedComments = useMemo(
    () => comments.filter((c) => !c.resolved),
    [comments],
  );

  const prototypeStats = useMemo(() => {
    let aligned = 0;
    let outdated = 0;
    let pending = 0;
    for (const screen of linkedScreens) {
      if (screen.status === 'aligned') {
        aligned += 1;
      } else if (screen.status === 'outdated') {
        outdated += 1;
      } else {
        pending += 1;
      }
    }
    return { aligned, outdated, pending };
  }, [linkedScreens]);

  const missingKeys = useMemo(
    () => completeness.missingChecks.map((c) => c.key),
    [completeness.missingChecks],
  );

  const addedCount = diffSummary.changes.filter((c) => c.kind === 'added').length;
  const updatedCount = diffSummary.changes.filter((c) => c.kind === 'updated').length;
  const removedCount = diffSummary.changes.filter((c) => c.kind === 'removed').length;

  const gateBlocked = feishuGate !== null && !feishuGate.allowedConfirm;

  return (
    <div
      className={['wb-review-stage', className].filter(Boolean).join(' ')}
      aria-label={locale === 'en' ? 'Version review and lock' : '版本评审与锁定'}
    >
      {feishuWarning && (
        <FeishuWarning
          locale={locale}
          warning={feishuWarning}
          onRetry={onRetryFeishu}
          retrying={isRetryingFeishu}
        />
      )}
      {feishuDrift}

      <div className="wb-review-layout">
        <section
          className="wb-review-brief"
          aria-label={locale === 'en' ? 'AI pre-review summary' : 'AI 预审摘要'}
        >
          <header className="wb-review-brief-header">
            <h2 className="wb-review-title">
              {locale === 'en'
                ? `AI Pre-Review Summary · v${targetVersion}`
                : `AI 确认前摘要 · 即将锁定 v${targetVersion}`}
            </h2>
            <span className="wb-review-req-name">{pickText(requirement.title, locale)}</span>
          </header>

          {verificationReport && (
            <div className="wb-verification-card" data-testid="wb-verification-report">
              <div className="wb-review-card-head">
                <h3 className="wb-review-card-title">
                  {locale === 'en' ? 'PRD ↔ Prototype Verification' : 'PRD ↔ 原型核验报告 (Verification)'}
                </h3>
                <span className={`wb-badge ${verificationReport.passed ? 'is-success' : 'is-warning'}`}>
                  {pickText(verificationReport.summary, locale)}
                </span>
              </div>
              <div className="wb-verification-list">
                {verificationReport.items.map((chk) => (
                  <button
                    key={chk.id}
                    type="button"
                    className="wb-verification-row"
                    onClick={() => onJumpToVerificationItem?.(chk)}
                  >
                    <span className={`wb-badge ${chk.passed ? 'is-success' : 'is-danger'}`}>
                      {chk.passed ? (locale === 'en' ? 'PASS' : '通过') : (locale === 'en' ? 'CHECK' : '待补齐')}
                    </span>
                    <strong style={{ fontSize: 12, color: 'var(--text-strong)' }}>
                      {pickText(chk.title, locale)}
                    </strong>
                    <span className="wb-muted" style={{ fontSize: 12 }}>
                      {pickText(chk.detail, locale)}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="wb-review-cards">
            <div className="wb-review-card wb-review-completeness-card">
              <div className="wb-review-card-head">
                <h3 className="wb-review-card-title">
                  {locale === 'en' ? 'PRD Completeness' : 'PRD 完整度检查'}
                </h3>
                <span
                  className={[
                    'wb-completeness-pill',
                    completeness.passed ? 'is-passed' : 'is-incomplete',
                  ].join(' ')}
                >
                  {completeness.score}%
                </span>
              </div>
              {completeness.missingChecks.length === 0 ? (
                <p className="wb-review-card-muted">
                  {locale === 'en'
                    ? 'All baseline PRD checks passed.'
                    : '目标、规则、边界场景、权限与验收标准均已完备。'}
                </p>
              ) : (
                <div className="wb-review-missing-block">
                  <ul className="wb-review-missing-list">
                    {completeness.missingChecks.map((check) => (
                      <li key={check.key} className="wb-review-missing-item">
                        {pickText(check.label, locale)}
                      </li>
                    ))}
                  </ul>
                  <button
                    type="button"
                    className="wb-btn-ai-inline"
                    onClick={() => onAiAutoComplete?.(missingKeys)}
                  >
                    {locale === 'en' ? 'Auto-complete with AI' : '让 AI 自动补齐'}
                  </button>
                </div>
              )}
            </div>

            <div className="wb-review-card wb-review-comment-warning">
              <div className="wb-review-card-head">
                <h3 className="wb-review-card-title">
                  {locale === 'en' ? 'Feishu Comment Status' : '飞书评论状态'}
                </h3>
                {feishuCommentsStatus === 'ready' && (
                  <span
                    className={[
                      'wb-status-pill',
                      unresolvedComments.length > 0 ? 'is-warning' : 'is-aligned',
                    ].join(' ')}
                  >
                    {unresolvedComments.length > 0
                      ? locale === 'en'
                        ? `${unresolvedComments.length} unresolved (non-blocking)`
                        : `${unresolvedComments.length} 条未解决（非阻塞）`
                      : locale === 'en'
                        ? 'All resolved'
                        : '全部已解决'}
                  </span>
                )}
              </div>

              {feishuCommentsStatus !== 'ready' ? (
                <div className="wb-review-comments-body">
                  <p className="wb-review-card-muted" role="status">
                    {pickText(FEISHU_COMMENTS_STATUS_TEXT[feishuCommentsStatus], locale)}
                  </p>
                  {feishuCommentsStatus === 'unavailable' && onRefreshFeishuComments && (
                    <button type="button" className="wb-review-jump-btn" onClick={onRefreshFeishuComments}>
                      {locale === 'en' ? 'Reload Feishu comments' : '重新读取飞书评论'}
                    </button>
                  )}
                </div>
              ) : unresolvedComments.length > 0 ? (
                <div className="wb-review-comments-body">
                  <p className="wb-review-warning-note">
                    {locale === 'en'
                      ? 'Unresolved Feishu comments do not block locking, but please review before freezing.'
                      : '存在未解决的飞书文档评论（不阻塞版本锁定，建议确认前先核对）：'}
                  </p>
                  <ul className="wb-review-comment-list">
                    {unresolvedComments.slice(0, 3).map((comment) => (
                      <li key={comment.id} className="wb-review-comment-item">
                        <span className="wb-review-comment-author">{comment.author}：</span>
                        <span className="wb-review-comment-text">{comment.body}</span>
                      </li>
                    ))}
                  </ul>
                  <button
                    type="button"
                    className="wb-review-jump-btn"
                    onClick={() => onJumpToComments?.(unresolvedComments[0])}
                  >
                    {locale === 'en' ? 'Jump to Feishu comments' : '跳转查看飞书评论'}
                  </button>
                </div>
              ) : (
                <p className="wb-review-card-muted">
                  {locale === 'en'
                    ? 'No unresolved Feishu comments on this requirement.'
                    : '当前需求暂无未解决的飞书评论。'}
                </p>
              )}
            </div>

            <div className="wb-review-card wb-review-diff-card">
              <div className="wb-review-card-head">
                <h3 className="wb-review-card-title">
                  {previousSnapshot
                    ? locale === 'en'
                      ? `Section Changes vs v${previousSnapshot.version}`
                      : `章节变更对比（对比 v${previousSnapshot.version}）`
                    : locale === 'en'
                      ? 'Initial Baseline Sections'
                      : '首次锁定基线章节'}
                </h3>
                <div className="wb-review-diff-counts">
                  <span className="wb-diff-badge is-added">+{addedCount}</span>
                  <span className="wb-diff-badge is-updated">~{updatedCount}</span>
                  <span className="wb-diff-badge is-removed">-{removedCount}</span>
                </div>
              </div>

              {diffSummary.changes.length === 0 ? (
                <p className="wb-review-card-muted">
                  {locale === 'en'
                    ? `No section text changes (${diffSummary.unchangedCount} unchanged).`
                    : `章节文本较上一锁定版本无变化（共 ${diffSummary.unchangedCount} 个章节）。`}
                </p>
              ) : (
                <ul className="wb-review-diff-list">
                  {diffSummary.changes.map((change) => (
                    <li
                      key={`${change.kind}-${change.sectionId}`}
                      className={`wb-review-diff-item is-${change.kind}`}
                    >
                      <span className={`wb-diff-kind-pill is-${change.kind}`}>
                        {formatDiffKindLabel(change.kind, locale)}
                      </span>
                      <span className="wb-review-diff-key">{change.key}</span>
                      <span className="wb-review-diff-title">
                        {pickText(change.title, locale)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="wb-review-card wb-review-proto-card">
              <div className="wb-review-card-head">
                <h3 className="wb-review-card-title">
                  {locale === 'en'
                    ? `Co-evolving Prototype Alignment (v${targetVersion})`
                    : `同步演进原型对齐状态（将冻结至 v${targetVersion}）`}
                </h3>
                <span className="wb-review-proto-summary">
                  {locale === 'en'
                    ? `${prototypeStats.aligned}/${linkedScreens.length} aligned`
                    : `${prototypeStats.aligned}/${linkedScreens.length} 已对齐`}
                </span>
              </div>

              {linkedScreens.length === 0 ? (
                <p className="wb-review-card-muted">
                  {locale === 'en'
                    ? 'No prototype screens linked yet.'
                    : '当前需求暂无关联原型页面。'}
                </p>
              ) : (
                <div className="wb-review-proto-body">
                  <ul className="wb-review-proto-list">
                    {linkedScreens.map((screen) => (
                      <li key={screen.id} className="wb-review-proto-item">
                        <span className="wb-review-proto-name">
                          {pickText(screen.name, locale)}
                        </span>
                        <span className={`wb-status-pill is-${screen.status}`}>
                          {formatScreenStatusLabel(screen.status, locale)}
                        </span>
                      </li>
                    ))}
                  </ul>
                  {prototypeStats.outdated > 0 && onOpenCompare && (
                    <button
                      type="button"
                      className="wb-review-jump-btn"
                      onClick={onOpenCompare}
                    >
                      {locale === 'en' ? 'Inspect in Compare' : '前往图文对照检查'}
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </section>

        <section
          className="wb-review-confirm-card"
          aria-label={locale === 'en' ? 'Explicit version lock boundary' : '版本冻结确认'}
        >
          <div className="wb-review-confirm-head">
            <h3 className="wb-review-confirm-title">
              {locale === 'en'
                ? `Explicit Lock Boundary · v${targetVersion}`
                : `显式版本锁边界 · v${targetVersion}`}
            </h3>
            <p className="wb-review-confirm-desc">
              {locale === 'en'
                ? 'Locking freezes the current Feishu PRD snapshot and prototype data together as an immutable version.'
                : '确认后将把当前需求文档快照与关联原型数据共同冻结为不可变基线版本。'}
            </p>
          </div>

          <label className="wb-review-note-field">
            <span className="wb-review-note-label">
              {locale === 'en' ? 'Release / Lock note (optional)' : '锁定备注 / 变更说明（可选）'}
            </span>
            <textarea
              className="wb-review-note-input"
              rows={3}
              value={currentNote}
              disabled={confirmation !== null}
              onChange={(event) => setNoteValue(event.target.value)}
              placeholder={
                locale === 'en'
                  ? 'Summarize key decisions or scope changes for this baseline...'
                  : '可选：补充本次基线确认的关键决策或变更摘要...'
              }
            />
          </label>

          {mrReviewAvailable && (
            <label className="wb-review-mr-toggle">
              <input
                type="checkbox"
                checked={currentMrReview}
                disabled={confirmation !== null}
                onChange={(event) => setMrReviewValue(event.target.checked)}
              />
              <span>
                {locale === 'en'
                  ? 'Also open MR review mode (collaborative review)'
                  : '同时开启 MR 评审模式（团队协同确认）'}
              </span>
            </label>
          )}

          {gateBlocked && feishuGate && (
            <div className="wb-review-gate-notice" role="status">
              {feishuGate.reauthReason ||
                (locale === 'en'
                  ? 'Feishu authorization is required before locking this version.'
                  : '当前飞书授权尚未就绪，暂无法执行版本锁定。')}
            </div>
          )}

          <button
            type="button"
            className="wb-btn-lock-primary"
            disabled={isLocking || gateBlocked || !canLock || confirmation !== null}
            onClick={() => {
              const payload = {
                version: targetVersion,
                note: currentNote.trim(),
                mrReviewMode: currentMrReview,
              };
              if (renderConfirmation) setConfirmation(payload);
              else onConfirmLock(payload);
            }}
          >
            {isLocking
              ? locale === 'en'
                ? `Locking v${targetVersion}...`
                : `正在锁定 v${targetVersion}...`
              : live
                ? (locale === 'en' ? 'Confirm requirement' : '确认需求版本')
                : locale === 'en'
                  ? `Confirm & Lock v${targetVersion} (Freeze Doc + Prototype)`
                  : `确认并锁定 v${targetVersion}（文档 + 原型共同冻结）`}
          </button>
          {confirmation && renderConfirmation?.(confirmation, () => setConfirmation(null))}
        </section>

        {(ticketDrafts.length > 0 || devTickets.length > 0) && (
          <section
            className="wb-review-card wb-dev-tickets-card"
            data-testid="wb-dev-tickets-section"
            aria-label={locale === 'en' ? 'R&D Tickets (Manual & Bi-directional Sync)' : '研发任务单（手动创建 · 双向同步）'}
          >
            <div className="wb-review-card-head">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <h3>
                  {locale === 'en'
                    ? 'R&D Task Delivery (Manual Create · Bi-directional Sync)'
                    : '研发任务单（手动创建 · 双向状态同步）'}
                </h3>
                {devTickets.length > 0 && (
                  <span className="wb-badge is-brand">
                    {locale === 'en'
                      ? `Progress ${devTickets.filter((t) => t.status === 'done').length}/${devTickets.length}`
                      : `研发进度 ${devTickets.filter((t) => t.status === 'done').length}/${devTickets.length} 已完成`}
                  </span>
                )}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                {devTickets.length > 0 && onPullAllDevTickets && (
                  <button
                    type="button"
                    className="wb-btn wb-btn-sm"
                    onClick={onPullAllDevTickets}
                  >
                    <RefreshCw size={12} aria-hidden="true" />
                    <span>{locale === 'en' ? 'Pull All' : '全部拉取最新状态'}</span>
                  </button>
                )}
                <WorkbenchDropdown
                  ariaLabel={locale === 'en' ? 'Ticket Provider' : '目标任务平台'}
                  size="sm"
                  align="right"
                  value={selectedProvider}
                  options={[
                    { value: 'gitlab_issue', label: 'GitLab Issue' },
                    {
                      value: 'feishu_project',
                      label: locale === 'en' ? 'Feishu Project' : '飞书项目',
                    },
                  ]}
                  onChange={(val) => setSelectedProvider(val as DevTicketProvider)}
                />
              </div>
            </div>

            {ticketDrafts.length > 0 && (
              <div className="wb-ticket-list">
                {ticketDrafts.map((draft) => {
                  const alreadyCreated = devTickets.some(
                    (item) => item.moduleTag === draft.moduleTag && item.provider === selectedProvider,
                  );
                  const targetRepo =
                    selectedProvider === 'gitlab_issue' && repoMapping
                      ? resolveRepoForModule(repoMapping, draft.moduleTag)
                      : null;
                  return (
                    <div key={draft.id} className="wb-ticket-row">
                      <div className="wb-ticket-main">
                        <div className="wb-row-title">
                          <span className="wb-badge">{draft.moduleTag.toUpperCase()}</span>
                          <strong>{pickText(draft.title, locale)}</strong>
                        </div>
                        <span className="wb-muted" style={{ fontSize: 12 }}>
                          {pickText(draft.description, locale)}
                        </span>
                        {selectedProvider === 'gitlab_issue' && targetRepo && (
                          <span className="wb-muted" style={{ fontSize: 11 }}>
                            {locale === 'en' ? 'Target repo: ' : '目标仓库：'}
                            <code>{targetRepo.label} (#{targetRepo.projectId})</code>
                          </span>
                        )}
                      </div>
                      <button
                        type="button"
                        className={`wb-btn wb-btn-sm ${alreadyCreated ? '' : 'wb-btn-primary'}`}
                        disabled={!onCreateDevTicket || alreadyCreated}
                        onClick={() => onCreateDevTicket?.(draft, selectedProvider)}
                      >
                        {alreadyCreated
                          ? locale === 'en'
                            ? 'Created'
                            : '已生成任务单'
                          : locale === 'en'
                            ? 'Create Ticket Manually'
                            : '确认生成研发任务单'}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}

            {devTickets.length > 0 && (
              <div className="wb-ticket-synced-list">
                {devTickets.map((ticket) => (
                  <div key={ticket.id} className="wb-ticket-row is-synced">
                    <div className="wb-ticket-main">
                      <div className="wb-row-title">
                        <span className="wb-badge is-brand">{ticket.externalId}</span>
                        <strong>{pickText(ticket.title, locale)}</strong>
                      </div>
                      <div className="wb-row-meta">
                        <span>{ticket.externalStatus}</span>
                        <span>·</span>
                        <span>
                          {ticket.syncDirection === 'pulled'
                            ? locale === 'en'
                              ? 'Pulled from remote'
                              : '已拉取远端更新'
                            : locale === 'en'
                              ? 'Pushed to remote'
                              : '已同步至远端'}
                        </span>
                        <span>·</span>
                        <span>{ticket.lastSyncedAt}</span>
                      </div>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <WorkbenchDropdown
                        ariaLabel={`${ticket.externalId} ${locale === 'en' ? 'status' : '状态'}`}
                        size="sm"
                        align="right"
                        value={ticket.status}
                        options={[
                          { value: 'todo', label: locale === 'en' ? 'To Do' : '待开发' },
                          { value: 'in_progress', label: locale === 'en' ? 'In Progress' : '开发中' },
                          { value: 'in_review', label: locale === 'en' ? 'In Review' : '联调中' },
                          { value: 'done', label: locale === 'en' ? 'Done' : '已完成' },
                        ]}
                        onChange={(val) =>
                          onPushDevTicketStatus?.(ticket.id, val as DevTicketStatus)
                        }
                      />
                      <button
                        type="button"
                        className="wb-btn wb-btn-sm"
                        onClick={() => onPullDevTicketStatus?.(ticket.id)}
                      >
                        {locale === 'en' ? 'Pull Remote' : '拉取远端状态'}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
