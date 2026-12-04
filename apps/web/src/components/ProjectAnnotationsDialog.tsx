/**
 * Project-level 批注 list: every annotation on every page and line, with the
 * same lifecycle filters as the comment panel, grouped by page. Resolved and
 * verified annotations stay here with their stored snippet even when the
 * marked element no longer exists after the fix.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { AnnotationStatusFilter, PreviewComment, WorkspaceCollabContext } from '@open-design/contracts';
import { Dialog, DialogBody, DialogHeader, DialogTitle, Button } from '@open-design/components';
import type { Dict } from '../i18n/types';
import { fetchProjectAnnotations } from '../providers/annotations';
import { filterAnnotations, groupAnnotationsByPage } from '../runtime/annotations/lifecycle-view';
import { AnnotationLifecycle } from './AnnotationLifecycle';
import styles from './ProjectAnnotationsDialog.module.css';

type TranslateFn = (key: keyof Dict, vars?: Record<string, string | number>) => string;

const FILTERS: Array<{ value: AnnotationStatusFilter; key: keyof Dict }> = [
  { value: 'unresolved', key: 'annotations.filter.unresolved' },
  { value: 'open', key: 'annotations.filter.open' },
  { value: 'sent', key: 'annotations.filter.sent' },
  { value: 'needs_review', key: 'annotations.filter.needsReview' },
  { value: 'failed', key: 'annotations.filter.failed' },
  { value: 'resolved', key: 'annotations.filter.resolved' },
  { value: 'verified', key: 'annotations.filter.verified' },
  { value: 'all', key: 'annotations.filter.all' },
];

export interface ProjectAnnotationsDialogProps {
  projectId: string;
  workspaceContext?: WorkspaceCollabContext | null;
  myMemberId: string | null;
  /** May the viewer review another member's annotation (not read-only). */
  canReviewOthers: boolean;
  canOpenConversation?: (conversationId: string) => boolean;
  /** Page the panel was showing; preselects nothing, only highlights. */
  currentFile?: string | null;
  onClose: () => void;
  t: TranslateFn;
  formatTime: (ts: number) => string;
  /** Test seam. */
  load?: typeof fetchProjectAnnotations;
}

export function ProjectAnnotationsDialog(props: ProjectAnnotationsDialogProps) {
  const { projectId, workspaceContext, myMemberId, canReviewOthers, canOpenConversation, currentFile = null, onClose, t, formatTime } = props;
  const load = props.load ?? fetchProjectAnnotations;
  const [all, setAll] = useState<PreviewComment[] | null>(null);
  const [error, setError] = useState(false);
  const [status, setStatus] = useState<AnnotationStatusFilter>('unresolved');
  const [mine, setMine] = useState(false);
  const [file, setFile] = useState<string | null>(null);

  const refresh = useCallback(() => {
    load(projectId, { status: 'all' }, workspaceContext)
      .then((list) => { setAll(list); setError(false); })
      .catch(() => setError(true));
  }, [load, projectId, workspaceContext]);
  useEffect(() => { refresh(); }, [refresh]);

  const pages = useMemo(() => [...new Set((all ?? []).map((c) => c.filePath))].sort(), [all]);
  const groups = useMemo(
    () => groupAnnotationsByPage(filterAnnotations(all ?? [], { status, mine, file }, myMemberId)),
    [all, status, mine, file, myMemberId],
  );

  return (
    <Dialog onClose={onClose} closeOnEscape ariaLabelledBy="project-annotations-title" className={styles.dialog} data-testid="project-annotations-dialog">
      <DialogHeader>
        <DialogTitle id="project-annotations-title">{t('annotations.projectListTitle')}</DialogTitle>
      </DialogHeader>
      <DialogBody>
        <div className={styles.filters}>
          <div className={styles.chips} role="tablist" aria-label={t('annotations.filter.label')}>
            {FILTERS.map((option) => (
              <button
                key={option.value}
                type="button"
                role="tab"
                aria-selected={status === option.value}
                className={styles.chip}
                data-active={status === option.value ? 'true' : undefined}
                data-testid={`project-annotations-filter-${option.value}`}
                onClick={() => setStatus(option.value)}
              >
                {t(option.key)}
              </button>
            ))}
          </div>
          <label className={styles.toggle}>
            <input type="checkbox" checked={mine} data-testid="project-annotations-mine" onChange={(event) => setMine(event.target.checked)} />
            {t('annotations.filter.mine')}
          </label>
          <select
            className={styles.select}
            value={file ?? ''}
            data-testid="project-annotations-page"
            onChange={(event) => setFile(event.target.value || null)}
          >
            <option value="">{t('annotations.filter.allPages')}</option>
            {pages.map((page) => <option key={page} value={page}>{page}</option>)}
          </select>
        </div>
        {error ? <div className={styles.empty} role="alert">{t('annotations.projectListError')}</div> : null}
        {!error && all !== null && groups.length === 0 ? <div className={styles.empty}>{t('annotations.projectListEmpty')}</div> : null}
        <div className={styles.list}>
          {groups.map((group) => (
            <section key={group.filePath} className={styles.page} data-testid="project-annotations-page-group" data-current={group.filePath === currentFile ? 'true' : undefined}>
              <h3 className={styles.pageTitle}>{group.filePath}</h3>
              {group.annotations.map((comment) => (
                <article key={comment.id} className={styles.item} data-testid="project-annotations-item" data-comment-id={comment.id}>
                  <div className={styles.note}>{comment.note}</div>
                  {comment.label || comment.text ? (
                    <div className={styles.snippet} title={comment.htmlHint}>
                      {comment.label}{comment.text ? ` — “${comment.text}”` : ''}
                    </div>
                  ) : null}
                  {comment.anchorState === 'lost' ? <div className={styles.snippet}>{t('annotations.elementGone')}</div> : null}
                  <AnnotationLifecycle
                    comment={comment}
                    projectId={projectId}
                    workspaceContext={workspaceContext ?? null}
                    canReview={canReviewOthers || (myMemberId !== null && comment.authorMemberId === myMemberId) || !comment.authorMemberId}
                    {...(canOpenConversation ? { canOpenConversation } : {})}
                    onChanged={() => refresh()}
                    t={t}
                    formatTime={formatTime}
                  />
                </article>
              ))}
            </section>
          ))}
        </div>
        <div className={styles.footer}>
          <Button variant="ghost" onClick={onClose}>{t('annotations.close')}</Button>
        </div>
      </DialogBody>
    </Dialog>
  );
}
