// Review status pill in the work bar (J3 strip): the requester's own review
// as one capsule — "In review 0/1", "Approved, ready to publish", "Changes
// requested", "Team version updated". State is pure (`review-pill.ts`); the
// `/work` it reads is re-fetched on the project SSE `review-changed`, so the
// pill follows teammates' approvals live. Clicking opens the review page.

import { useRef } from 'react';
import type { ProjectWorkResponse, WorkLine } from '@open-design/contracts';

import { useI18n } from '../i18n';
import { EMPTY_REVIEW_MEMORY, rememberOwnReview, reviewPillState, type OwnReviewMemory, type ReviewPillState } from '../runtime/team-work/review-pill';
import styles from './ReviewStatusPill.module.css';

export interface ReviewStatusPillProps {
  work: ProjectWorkResponse | null;
  viewingLine: WorkLine | null;
  onOpenReview?: (iid: number) => void;
}

export function ReviewStatusPill({ work, viewingLine, onOpenReview }: ReviewStatusPillProps) {
  const { t } = useI18n();
  // Fold each new `/work` read into the memory once (idempotent for the same read).
  const memory = useRef<{ work: ProjectWorkResponse | null; value: OwnReviewMemory }>({ work: null, value: EMPTY_REVIEW_MEMORY });
  if (memory.current.work !== work) memory.current = { work, value: rememberOwnReview(memory.current.value, work) };
  const state = reviewPillState(work, viewingLine, memory.current.value);
  if (!state) return null;
  const label = pillLabel(state, t as never);
  return (
    <button
      type="button"
      className={styles.pill}
      data-testid="review-status-pill"
      data-state={state.kind}
      title={t('reviewPill.open')}
      onClick={() => onOpenReview?.(state.iid)}
    >
      <span className={styles.dot} aria-hidden="true" />
      {label}
    </button>
  );
}

type PillI18n = (key: 'reviewPill.inReview', vars: { current: number; required: number }) => string;

function pillLabel(state: ReviewPillState, t: PillI18n & ((key: 'reviewPill.approved' | 'reviewPill.changesRequested' | 'reviewPill.published') => string)): string {
  switch (state.kind) {
    case 'in-review': return t('reviewPill.inReview', { current: state.approvals, required: state.required });
    case 'approved': return t('reviewPill.approved');
    case 'changes-requested': return t('reviewPill.changesRequested');
    default: return t('reviewPill.published');
  }
}
