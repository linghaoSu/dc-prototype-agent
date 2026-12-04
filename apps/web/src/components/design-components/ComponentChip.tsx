import type { CommentComponentRef } from '@open-design/contracts';
import { useT } from '../../i18n';
import { commentComponentLabel } from '../../runtime/design-components';
import styles from './ComponentChip.module.css';

/** `dao-style · 按钮` chip on a comment whose anchor sits inside a component. */
export function ComponentChip({ component, className }: { component: CommentComponentRef; className?: string }) {
  const t = useT();
  const label = commentComponentLabel(component);
  return (
    <span
      className={className ? `${styles.chip} ${className}` : styles.chip}
      data-testid="comment-component-chip"
      title={t('componentMarks.commentChip', { name: label })}
    >
      {label}
    </span>
  );
}
