import { useEffect, useMemo, useState } from 'react';
import type { DesignTemplatePageKind } from '@open-design/contracts';
import { Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from '@open-design/components';
import { useT } from '../../i18n';
import type { Dict } from '../../i18n/types';
import { RemixIcon } from '../RemixIcon';
import type { DesignTemplatePageWithPreview } from '../../providers/design-templates';
import { DesignSystemPageThumb } from '../design-systems/DesignSystemPageThumb';
import { useDesignSystemPreviewUrl } from '../../runtime/design-system-preview-scope';
import styles from './TemplatePickerDialog.module.css';

export interface TemplatePickerDialogProps {
  /** Templates of the current design system; null while loading. */
  templates: DesignTemplatePageWithPreview[] | null;
  /** Resolves a template's preview URL (workspace-scoped), or null when it cannot be embedded. */
  previewUrlFor: (previewUrl: string) => string | null;
  /** Title of the design system the templates come from, for the dialog header. */
  designSystemTitle?: string | null;
  /** The template the page already follows, when re-basing an existing page. */
  currentTemplateId?: string | null;
  onSelect: (template: DesignTemplatePageWithPreview) => void;
  onClose: () => void;
}

const KIND_ORDER: DesignTemplatePageKind[] = ['shell', 'list', 'detail', 'form', 'wizard', 'tabs', 'cards', 'other'];

export function templateKindLabelKey(kind: DesignTemplatePageKind): keyof Dict {
  return `designTemplates.kind.${kind}` as keyof Dict;
}

/**
 * "Start from a template page…": the design system's complete sample pages,
 * grouped by what kind of page they are, each with a live thumbnail. Picking
 * one stages it on the next send; the page is then generated on the
 * template's skeleton. Designer language only — no file names.
 */
export function TemplatePickerDialog({ templates, previewUrlFor, designSystemTitle, currentTemplateId, onSelect, onClose }: TemplatePickerDialogProps) {
  const t = useT();
  const [selectedId, setSelectedId] = useState<string | null>(currentTemplateId ?? null);
  useEffect(() => {
    if (templates && templates.length > 0 && !templates.some((template) => template.id === selectedId)) {
      setSelectedId(templates[0]!.id);
    }
  }, [templates, selectedId]);

  const groups = useMemo(() => {
    const byKind = new Map<DesignTemplatePageKind, DesignTemplatePageWithPreview[]>();
    for (const template of templates ?? []) {
      const list = byKind.get(template.kind) ?? [];
      list.push(template);
      byKind.set(template.kind, list);
    }
    return KIND_ORDER.filter((kind) => byKind.has(kind)).map((kind) => ({ kind, templates: byKind.get(kind)! }));
  }, [templates]);

  const selected = templates?.find((template) => template.id === selectedId) ?? null;
  const selectedPreview = selected ? previewUrlFor(selected.previewUrl) : null;
  const liveSelectedPreview = useDesignSystemPreviewUrl(selectedPreview);

  return (
    <Dialog onClose={onClose} ariaLabelledBy="design-template-picker-title" closeOnEscape className={styles.dialog} data-testid="template-picker">
      <DialogHeader>
        <DialogTitle id="design-template-picker-title">{t('designTemplates.pickerTitle')}</DialogTitle>
        <p className={styles.hint}>
          {designSystemTitle ? t('designTemplates.pickerHintNamed', { name: designSystemTitle }) : t('designTemplates.pickerHint')}
        </p>
      </DialogHeader>
      <DialogBody>
        {templates === null ? (
          <p className={styles.empty} data-testid="template-picker-loading">{t('designTemplates.loading')}</p>
        ) : templates.length === 0 ? (
          <p className={styles.empty} data-testid="template-picker-empty">{t('designTemplates.none')}</p>
        ) : (
          <div className={styles.layout}>
            <div className={styles.groups}>
              {groups.map((group) => (
                <section
                  key={group.kind}
                  className={styles.group}
                  role="group"
                  aria-label={t(templateKindLabelKey(group.kind))}
                  data-testid="template-picker-group"
                  data-kind={group.kind}
                >
                  <h3 className={styles.groupTitle}>{t(templateKindLabelKey(group.kind))}</h3>
                  <div className={styles.grid}>
                    {group.templates.map((template) => {
                      const active = template.id === selectedId;
                      const thumb = previewUrlFor(template.previewUrl);
                      return (
                        <div
                          key={template.id}
                          role="button"
                          tabIndex={0}
                          aria-pressed={active}
                          aria-label={template.displayName}
                          className={active ? `${styles.card} ${styles.cardActive}` : styles.card}
                          data-testid="template-picker-card"
                          data-template-id={template.id}
                          data-selected={active ? 'true' : 'false'}
                          onClick={() => setSelectedId(template.id)}
                          onDoubleClick={() => onSelect(template)}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault();
                              if (active) onSelect(template);
                              else setSelectedId(template.id);
                            }
                          }}
                        >
                          {thumb ? (
                            <DesignSystemPageThumb src={thumb} title={template.displayName} height={96} scale={0.25} />
                          ) : (
                            <span className={`${styles.thumb} ${styles.thumbPlaceholder}`} aria-hidden>
                              <RemixIcon name="layout-line" size={22} />
                            </span>
                          )}
                          <span className={styles.cardName}>{template.displayName}</span>
                          {template.id === currentTemplateId ? (
                            <span className={styles.currentBadge}>{t('designTemplates.current')}</span>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                </section>
              ))}
            </div>
            <aside className={styles.detail} data-testid="template-picker-detail">
              {selected ? (
                <>
                  {selectedPreview ? (
                    <DesignSystemPageThumb src={selectedPreview} title={selected.displayName} height={160} scale={0.25} lazy={false} />
                  ) : (
                    <div className={styles.detailThumb} aria-hidden />
                  )}
                  <strong className={styles.detailName}>{selected.displayName}</strong>
                  <span className={styles.detailKind}>{t(templateKindLabelKey(selected.kind))}</span>
                  {selected.description ? <p className={styles.detailDescription}>{selected.description}</p> : null}
                  {selected.tags.length > 0 ? (
                    <ul className={styles.tags}>
                      {selected.tags.map((tag) => <li key={tag}>{tag}</li>)}
                    </ul>
                  ) : null}
                  {selectedPreview ? (
                    <a className={styles.openLink} href={liveSelectedPreview ?? selectedPreview} target="_blank" rel="noreferrer" data-testid="template-picker-open">
                      <RemixIcon name="external-link-line" size={13} />
                      {t('designTemplates.openPreview')}
                    </a>
                  ) : null}
                </>
              ) : null}
            </aside>
          </div>
        )}
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
        <Button
          variant="primary"
          disabled={!selected}
          onClick={() => { if (selected) onSelect(selected); }}
          data-testid="template-picker-use"
        >
          {currentTemplateId ? t('designTemplates.switchTo') : t('designTemplates.use')}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
