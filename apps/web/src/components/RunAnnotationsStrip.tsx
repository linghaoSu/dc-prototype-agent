/**
 * The run side of the annotation back-link: under an assistant message, the
 * review annotations this run addressed with their current status. One
 * shared project read feeds every message (see project-annotations-store).
 */
import type { PreviewComment } from '@open-design/contracts';
import { useT } from '../i18n';
import { useRunAnnotations } from '../runtime/annotations/project-annotations-store';
import { annotationComparePair } from '../runtime/annotations/lifecycle-view';
import { openAnnotationCompare } from '../providers/annotations';
import { AnnotationStatusChip } from './AnnotationLifecycle';
import styles from './RunAnnotationsStrip.module.css';

export function RunAnnotationsStrip({ projectId, runId }: { projectId: string | null | undefined; runId: string | null | undefined }) {
  const t = useT();
  const annotations = useRunAnnotations(projectId, runId);
  if (!projectId || annotations.length === 0) return null;
  return (
    <div className={styles.strip} data-testid="run-annotations-strip">
      <span className={styles.label}>{t('annotations.runAddressed')}</span>
      <ul className={styles.list}>
        {annotations.map((comment: PreviewComment) => {
          const pair = annotationComparePair(comment);
          return (
            <li key={comment.id} className={styles.item} data-testid="run-annotations-item" data-comment-id={comment.id}>
              <AnnotationStatusChip status={comment.status} t={t} />
              <span className={styles.note} title={comment.note}>{comment.note}</span>
              <span className={styles.page}>{comment.filePath}</span>
              {pair ? (
                <button
                  type="button"
                  className={styles.link}
                  data-testid="run-annotations-view-changes"
                  onClick={() => openAnnotationCompare(projectId, pair.from, pair.to, pair.path)}
                >
                  {t('annotations.viewChanges')}
                </button>
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
