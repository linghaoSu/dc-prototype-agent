import type { PageComponentInstance } from '@open-design/contracts';
import { Button } from '@open-design/components';
import { useT } from '../../i18n';
import { RemixIcon } from '../RemixIcon';
import { DesignSystemPageThumb } from '../design-systems/DesignSystemPageThumb';
import { useDesignSystemPreviewUrl } from '../../runtime/design-system-preview-scope';
import { LibRepoLink } from './LibRepoLink';
import styles from './ComponentCard.module.css';

export interface ComponentCardProps {
  component: PageComponentInstance;
  /** Absolute preview-page URL (already workspace-scoped), or null. */
  previewUrl: string | null;
  /** `inline` sits inside a side panel; the default is the floating card. */
  variant?: 'floating' | 'inline';
  onClose?: () => void;
  /** Highlight every instance of this component in the preview. */
  onHighlightAll?: (ref: string) => void;
}

/**
 * The one component card shared by the badge popover, the comment composer
 * and the inspect panel. Designer language first; `tag` and the identifier
 * only under "Developer info".
 */
export function ComponentCard({ component, previewUrl, variant = 'floating', onClose, onHighlightAll }: ComponentCardProps) {
  const livePreviewUrl = useDesignSystemPreviewUrl(previewUrl);
  const t = useT();
  const className = variant === 'inline' ? `${styles.card} ${styles.inline}` : styles.card;
  return (
    <section className={className} data-testid="component-card" aria-label={t('componentMarks.cardTitle')}>
      <header className={styles.head}>
        <div className={styles.titles}>
          <span className={styles.lib} data-testid="component-card-lib">{component.libDisplayName}</span>
          <strong className={styles.name} data-testid="component-card-name">{component.displayName}</strong>
          <span className={styles.count}>{t('componentMarks.count', { n: component.count })}</span>
        </div>
        {onClose ? (
          <Button variant="ghost" size="icon" className={styles.close} onClick={onClose} aria-label={t('componentMarks.close')} title={t('componentMarks.close')}>
            <RemixIcon name="close-line" size={14} />
          </Button>
        ) : null}
      </header>
      {previewUrl ? (
        <DesignSystemPageThumb src={previewUrl} title={component.displayName} height={variant === 'inline' ? 96 : 140} scale={0.4} lazy={false} />
      ) : component.known ? (
        <div className={styles.thumbEmpty}>{t('componentMarks.previewUnavailable')}</div>
      ) : null}
      {!component.known ? <p className={styles.unknown}>{t('componentMarks.unknownComponent')}</p> : null}
      <div className={styles.actions}>
        {previewUrl ? (
          <a href={livePreviewUrl ?? previewUrl} target="_blank" rel="noreferrer" data-testid="component-card-preview">
            <RemixIcon name="external-link-line" size={13} />
            {t('componentMarks.openPreview')}
          </a>
        ) : null}
        {component.docsUrl ? (
          <a href={component.docsUrl} target="_blank" rel="noreferrer" data-testid="component-card-docs">
            <RemixIcon name="book-open-line" size={13} />
            {t('componentMarks.openDocs')}
          </a>
        ) : null}
        {component.llmsUrl ? (
          <a href={component.llmsUrl} target="_blank" rel="noreferrer" data-testid="component-card-llms">
            <RemixIcon name="robot-2-line" size={13} />
            {t('componentMarks.openLlmsDocs')}
          </a>
        ) : null}
        {component.gitlab ? <LibRepoLink reference={component.gitlab} testId="component-card-gitlab" /> : null}
        {onHighlightAll ? (
          <Button variant="subtle" size="sm" onClick={() => onHighlightAll(component.ref)} data-testid="component-card-highlight">
            {t('componentMarks.highlightAll')}
          </Button>
        ) : null}
      </div>
      <details className={styles.dev} data-testid="component-card-dev">
        <summary>{t('componentMarks.devInfo')}</summary>
        <dl className={styles.devBody}>
          {component.tag ? (
            <>
              <dt>{t('componentMarks.devTag')}</dt>
              <dd>{component.tag}</dd>
            </>
          ) : null}
          <dt>{t('componentMarks.devRef')}</dt>
          <dd>{component.ref}</dd>
          {component.previewPage ? (
            <>
              <dt>{t('componentMarks.devPreviewPath')}</dt>
              <dd>{component.previewPage}</dd>
            </>
          ) : null}
        </dl>
      </details>
    </section>
  );
}
