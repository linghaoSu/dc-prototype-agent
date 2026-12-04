/**
 * Annotation lifecycle block on a comment card (comment side panel and the
 * project 批注 list): status chip, latest send, "在对话中查看", the fix version
 * with "查看修改" (before/after compare), verify / reopen, and the history.
 *
 * The daemon owns every status here except verify / reopen, which go through
 * `POST /api/projects/:id/annotations/:commentId/{verify,reopen}`.
 */
import { useState } from 'react';
import type {
  AnnotationHistoryEntry,
  PreviewComment,
  WorkspaceCollabContext,
} from '@open-design/contracts';
import { Button } from '@open-design/components';
import type { Dict } from '../i18n/types';
import {
  AnnotationRequestError,
  fetchAnnotationDetail,
  jumpToConversationMessage,
  openAnnotationCompare,
  reviewAnnotation,
} from '../providers/annotations';
import { annotationComparePair, annotationJumpTarget, annotationReviewActions, annotationStatusTone } from '../runtime/annotations/lifecycle-view';
import styles from './AnnotationLifecycle.module.css';

type TranslateFn = (key: keyof Dict, vars?: Record<string, string | number>) => string;

export interface AnnotationLifecycleProps {
  comment: PreviewComment;
  projectId: string;
  workspaceContext?: WorkspaceCollabContext | null;
  /** May the viewer verify / reopen this annotation (author, or not read-only). */
  canReview: boolean;
  /** Conversations the viewer can open; a send in another one shows no jump button. */
  canOpenConversation?: (conversationId: string) => boolean;
  /** The server returned the updated annotation (refresh the list). */
  onChanged?: (comment: PreviewComment) => void;
  t: TranslateFn;
  formatTime: (ts: number) => string;
}

const STATUS_KEYS: Record<PreviewComment['status'], keyof Dict> = {
  open: 'annotations.status.open',
  reopened: 'annotations.status.reopened',
  attached: 'annotations.status.attached',
  applying: 'annotations.status.applying',
  needs_review: 'annotations.status.needs_review',
  failed: 'annotations.status.failed',
  resolved: 'annotations.status.resolved',
  verified: 'annotations.status.verified',
};

const HISTORY_KEYS: Record<AnnotationHistoryEntry['kind'], keyof Dict> = {
  sent: 'annotations.history.sent',
  needs_review: 'annotations.history.needs_review',
  no_change: 'annotations.history.no_change',
  failed: 'annotations.history.failed',
  canceled: 'annotations.history.canceled',
  interrupted: 'annotations.history.interrupted',
  verified: 'annotations.history.verified',
  reopened: 'annotations.history.reopened',
  resolved: 'annotations.history.resolved',
  opened: 'annotations.history.opened',
  answered: 'annotations.history.answered',
  other_line: 'annotations.history.other_line',
};

export function annotationStatusLabel(status: PreviewComment['status'], t: TranslateFn): string {
  return t(STATUS_KEYS[status] ?? 'annotations.status.open');
}

export function AnnotationStatusChip({ status, t }: { status: PreviewComment['status']; t: TranslateFn }) {
  return (
    <span className={styles.chip} data-tone={annotationStatusTone(status)} data-testid="annotation-status-chip" data-status={status}>
      {annotationStatusLabel(status, t)}
    </span>
  );
}

export function AnnotationLifecycle(props: AnnotationLifecycleProps) {
  const { comment, projectId, workspaceContext, canReview, canOpenConversation, onChanged, t, formatTime } = props;
  const lifecycle = comment.lifecycle;
  const send = lifecycle?.latestSend ?? null;
  const resolution = lifecycle?.resolution ?? null;
  // A fix that is no longer current (reopened since, or a later send failed) is history.
  const previousFix = !resolution ? lifecycle?.lastFix ?? null : null;
  const actions = annotationReviewActions(comment.status);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reopening, setReopening] = useState(false);
  const [note, setNote] = useState('');
  const [history, setHistory] = useState<AnnotationHistoryEntry[] | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);

  const stop = (event: { stopPropagation: () => void }) => event.stopPropagation();

  const review = async (action: 'verify' | 'reopen') => {
    setBusy(true);
    setError(null);
    try {
      const updated = await reviewAnnotation(projectId, comment.id, action, action === 'reopen' ? note.trim() || null : null, workspaceContext);
      setReopening(false);
      setNote('');
      setHistory(null);
      onChanged?.(updated);
    } catch (err) {
      setError(err instanceof AnnotationRequestError && err.status === 403 ? t('annotations.reviewNotPermitted') : t('annotations.reviewFailed'));
    } finally {
      setBusy(false);
    }
  };

  const toggleHistory = async () => {
    const next = !historyOpen;
    setHistoryOpen(next);
    if (!next || history) return;
    try {
      const detail = await fetchAnnotationDetail(projectId, comment.id, workspaceContext);
      setHistory(detail.history);
    } catch {
      setHistory([]);
    }
  };

  const showStatus = comment.status !== 'open';
  if (!showStatus && !send) return null;
  const jump = annotationJumpTarget(comment);
  const compare = annotationComparePair(comment);
  const jumpAllowed = Boolean(jump) && (!canOpenConversation || canOpenConversation(jump!.conversationId));
  const outcomeKey = send?.outcome && send.outcome !== 'needs_review' && send.outcome !== 'answered'
    ? (`annotations.outcome.${send.outcome}` as keyof Dict)
    : null;
  const showOutcome = Boolean(outcomeKey) && (send?.outcome === 'other_line' || comment.status === 'open' || comment.status === 'failed');

  return (
    <div className={styles.root} data-testid="annotation-lifecycle" onClick={stop} onKeyDown={stop}>
      <div className={styles.row}>
        {showStatus ? <AnnotationStatusChip status={comment.status} t={t} /> : null}
        {send ? (
          <span className={styles.meta} data-testid="annotation-latest-send">
            {send.startedBy.name
              ? t('annotations.sentBy', { name: send.startedBy.name, time: formatTime(send.sentAt) })
              : t('annotations.sentAt', { time: formatTime(send.sentAt) })}
            {lifecycle && lifecycle.sendCount > 1 ? ` · ${t('annotations.sentCount', { n: lifecycle.sendCount })}` : ''}
          </span>
        ) : null}
      </div>
      {showOutcome && outcomeKey ? (
        <div className={styles.meta} data-testid="annotation-outcome">{t(outcomeKey)}</div>
      ) : null}
      {resolution ? (
        <div className={styles.meta} data-testid="annotation-resolution">
          {resolution.answeredInChat
            ? t('annotations.answeredInChat')
            : t('annotations.fixedIn', { version: resolution.versionId.slice(0, 7) })}
          {resolution.lineRef && !resolution.answeredInChat ? ` ${t('annotations.fixedOnLine', { line: resolution.lineRef.replace(/^od\/\d+-/u, '') })}` : ''}
          {resolution.pageMissing ? <div>{t('annotations.pageMissing')}</div> : resolution.pageChanged === false ? <div>{t('annotations.pageNotChanged')}</div> : null}
        </div>
      ) : null}
      {previousFix && !previousFix.answeredInChat ? (
        <div className={styles.meta} data-testid="annotation-previous-fix">
          {t('annotations.previousFix', { version: previousFix.versionId.slice(0, 7) })}
        </div>
      ) : null}
      <div className={styles.actions}>
        {jumpAllowed ? (
          <Button
            size="sm"
            variant="ghost"
            data-testid="annotation-view-conversation"
            onClick={() => jumpToConversationMessage({ projectId, conversationId: jump!.conversationId, messageId: jump!.messageId })}
          >
            {t('annotations.viewInConversation')}
          </Button>
        ) : send && jump ? (
          <span className={styles.meta}>{t('annotations.otherConversation')}</span>
        ) : null}
        {resolution && !resolution.answeredInChat ? (
          <Button
            size="sm"
            variant="ghost"
            data-testid="annotation-view-changes"
            disabled={!compare}
            onClick={() => { if (compare) openAnnotationCompare(projectId, compare.from, compare.to, compare.path); }}
          >
            {t('annotations.viewChanges')}
          </Button>
        ) : null}
        {canReview && actions.verify ? (
          <Button size="sm" variant="subtle" disabled={busy} data-testid="annotation-verify" onClick={() => void review('verify')}>
            {t('annotations.verify')}
          </Button>
        ) : null}
        {canReview && actions.reopen && !reopening ? (
          <Button size="sm" variant="ghost" disabled={busy} data-testid="annotation-reopen" onClick={() => setReopening(true)}>
            {t('annotations.reopen')}
          </Button>
        ) : null}
        {send || comment.status !== 'open' ? (
          <Button size="sm" variant="ghost" data-testid="annotation-history-toggle" aria-expanded={historyOpen} onClick={() => void toggleHistory()}>
            {t('annotations.history')}
          </Button>
        ) : null}
      </div>
      {reopening ? (
        <div className={styles.reopen}>
          <textarea
            className={styles.note}
            value={note}
            placeholder={t('annotations.reopenNotePlaceholder')}
            data-testid="annotation-reopen-note"
            onChange={(event) => setNote(event.target.value)}
          />
          <div className={styles.actions}>
            <Button size="sm" variant="primary" disabled={busy} data-testid="annotation-reopen-confirm" onClick={() => void review('reopen')}>
              {t('annotations.reopen')}
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setReopening(false); setNote(''); }}>
              {t('annotations.close')}
            </Button>
          </div>
        </div>
      ) : null}
      {error ? <div className={styles.error} role="alert">{error}</div> : null}
      {historyOpen ? (
        <ol className={styles.history} data-testid="annotation-history">
          {history === null ? <li>{t('annotations.historyLoading')}</li> : history.map((entry, index) => (
            <li key={`${entry.at}-${index}`}>
              <span className={styles.historyTime}>{formatTime(entry.at)}</span>
              {' '}{t(HISTORY_KEYS[entry.kind] ?? 'annotations.history.sent')}
              {entry.actor.name ? ` · ${entry.actor.name}` : ''}
              {entry.note && entry.kind !== 'no_change' && entry.kind !== 'canceled' && entry.kind !== 'interrupted' && entry.kind !== 'failed' ? ` — ${entry.note}` : ''}
            </li>
          ))}
        </ol>
      ) : null}
    </div>
  );
}
