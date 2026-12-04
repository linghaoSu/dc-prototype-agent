import { useEffect, useRef, useState } from 'react';
import type { PageBasedOn } from '@open-design/contracts';
import { Button } from '@open-design/components';
import { useT } from '../../i18n';
import { RemixIcon } from '../RemixIcon';
import type { DesignTemplatePageWithPreview } from '../../providers/design-templates';
import { templateKindLabelKey } from './TemplatePickerDialog';
import { DesignSystemPageThumb } from '../design-systems/DesignSystemPageThumb';
import { useDesignSystemPreviewUrl } from '../../runtime/design-system-preview-scope';
import styles from './TemplateChip.module.css';

export interface TemplateChipProps {
  basedOn: PageBasedOn;
  /** The template as the design system describes it today; null while loading or when it is gone. */
  template: DesignTemplatePageWithPreview | null | undefined;
  /** Workspace-scoped preview URL, or null when it cannot be embedded. */
  previewUrl: string | null;
  /** Skeleton areas of the template the page no longer has (from `/based-on`). */
  missingRegions?: string[];
  /** How many skeleton areas the template declares; `0` means drift cannot be checked. */
  skeletonRegions?: number | undefined;
  /** Re-base the page on another template; absent when the viewer is read-only. */
  onSwitchTemplate?: (() => void) | null;
}

/**
 * "Template page: 创建命名空间 ↗" next to the viewer's toolbar. Click for a
 * card with the template's live thumbnail, "open the preview page", and —
 * when allowed — "switch template page…", which stages a new template in the
 * composer so the next message re-bases the page.
 */
export function TemplateChip({ basedOn, template, previewUrl, missingRegions = [], skeletonRegions, onSwitchTemplate }: TemplateChipProps) {
  // #39: the open link follows the scope's current replacement.
  const livePreviewUrl = useDesignSystemPreviewUrl(previewUrl);
  const t = useT();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const name = template?.displayName ?? basedOn.displayName ?? basedOn.templateId;

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  return (
    <div className={styles.root} ref={rootRef} data-testid="template-chip-root">
      <button
        type="button"
        className={open ? `${styles.chip} ${styles.chipOpen}` : styles.chip}
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        aria-haspopup="dialog"
        data-testid="template-chip"
        title={t('designTemplates.chipTitle', { name })}
      >
        <RemixIcon name="layout-line" size={13} />
        <span className={styles.chipLabel}>{t('designTemplates.chip', { name })}</span>
        {missingRegions.length > 0 ? (
          <span className={styles.chipWarn} aria-label={t('designTemplates.drifted')} title={t('designTemplates.drifted')}>
            <RemixIcon name="error-warning-line" size={12} />
          </span>
        ) : null}
        <RemixIcon name="external-link-line" size={12} />
      </button>
      {open ? (
        <section className={styles.card} role="dialog" aria-label={t('designTemplates.cardTitle')} data-testid="template-card">
          <header className={styles.head}>
            <div className={styles.titles}>
              <span className={styles.eyebrow}>{t('designTemplates.cardTitle')}</span>
              <strong className={styles.name} data-testid="template-card-name">{name}</strong>
              {template ? <span className={styles.kind}>{t(templateKindLabelKey(template.kind))}</span> : null}
            </div>
            <Button variant="ghost" size="icon" onClick={() => setOpen(false)} aria-label={t('common.close')} title={t('common.close')}>
              <RemixIcon name="close-line" size={14} />
            </Button>
          </header>
          {previewUrl ? (
            <DesignSystemPageThumb src={previewUrl} title={name} height={140} scale={0.25} lazy={false} />
          ) : template === null ? (
            <p className={styles.note} data-testid="template-card-gone">{t('designTemplates.gone')}</p>
          ) : null}
          {template?.description ? <p className={styles.description}>{template.description}</p> : null}
          {missingRegions.length > 0 ? (
            <p className={styles.warn} data-testid="template-card-drift">{t('designTemplates.driftDetail', { n: missingRegions.length })}</p>
          ) : skeletonRegions === 0 ? (
            <p className={styles.note} data-testid="template-card-no-drift-check">{t('designTemplates.driftUnavailable')}</p>
          ) : null}
          <div className={styles.actions}>
            {previewUrl ? (
              <a href={livePreviewUrl ?? previewUrl} target="_blank" rel="noreferrer" data-testid="template-card-open">
                <RemixIcon name="external-link-line" size={13} />
                {t('designTemplates.openPreview')}
              </a>
            ) : null}
            {onSwitchTemplate ? (
              <Button
                variant="subtle"
                size="sm"
                onClick={() => { setOpen(false); onSwitchTemplate(); }}
                data-testid="template-card-switch"
              >
                {t('designTemplates.switch')}
              </Button>
            ) : null}
          </div>
        </section>
      ) : null}
    </div>
  );
}
