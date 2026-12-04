import { useState } from 'react';
import type { PageComponentsResponse } from '@open-design/contracts';
import { Button } from '@open-design/components';
import { useT } from '../../i18n';
import { groupPageComponentsByLib } from '../../runtime/design-components';
import { ComponentCard } from './ComponentCard';
import { LibRepoLink } from './LibRepoLink';
import styles from './PageComponentsPanel.module.css';

export interface PageComponentsPanelProps {
  page: PageComponentsResponse | null;
  loading?: boolean;
  /** Resolves a component's `previewUrl` to an absolute, workspace-scoped URL. */
  previewUrlFor: (previewUrl: string | undefined) => string | null;
  highlightedRef: string | null;
  onHighlight: (ref: string | null) => void;
  /** Runs the daemon's "recognize components" pass; null when not available. */
  onRecognize?: (() => void) | null;
  recognizeState?: { kind: 'idle' } | { kind: 'running' } | { kind: 'done'; added: number } | { kind: 'failed'; code: 'no-design-system' | 'failed' };
  /** H3 — the template page this page was started from, shown above the list; null when it has none. */
  basedOn?: { name: string; previewUrl: string | null } | null;
}

/** The viewer's "Components on this page" list, mirroring `od page components`. */
export function PageComponentsPanel({
  page,
  loading = false,
  previewUrlFor,
  highlightedRef,
  onHighlight,
  onRecognize,
  recognizeState = { kind: 'idle' },
  basedOn = null,
}: PageComponentsPanelProps) {
  const t = useT();
  const [openRef, setOpenRef] = useState<string | null>(null);
  const groups = page ? groupPageComponentsByLib(page) : [];
  const total = page?.total ?? 0;
  const noDesignSystem = page !== null && page.designSystemId === null;

  const statusText = (() => {
    switch (recognizeState.kind) {
      case 'running': return t('componentMarks.recognizing');
      case 'done': return recognizeState.added > 0 ? t('componentMarks.recognized', { n: recognizeState.added }) : t('componentMarks.recognizedNone');
      case 'failed': return recognizeState.code === 'no-design-system' ? t('componentMarks.noDesignSystem') : t('componentMarks.recognizeFailed');
      default: return null;
    }
  })();

  return (
    <div className={styles.panel} data-testid="page-components-panel">
      <header className={styles.head}>
        <div>
          <h3>{t('componentMarks.panelTitle')}</h3>
          <p>{t('componentMarks.panelHint')}</p>
        </div>
        {total > 0 ? <span className={styles.total} data-testid="page-components-total">{t('componentMarks.total', { n: total })}</span> : null}
      </header>
      {basedOn ? (
        <p className={styles.basedOn} data-testid="page-components-based-on">
          {t('designTemplates.panelBasedOn', { name: basedOn.name })}
          {basedOn.previewUrl ? (
            <a href={basedOn.previewUrl} target="_blank" rel="noreferrer">{t('designTemplates.openPreview')}</a>
          ) : null}
        </p>
      ) : null}
      {statusText ? <p className={styles.status} role="status" data-testid="page-components-status">{statusText}</p> : null}
      {groups.length === 0 ? (
        <div className={styles.empty} data-testid="page-components-empty">
          <p>{loading ? '…' : t('componentMarks.empty')}</p>
          {!loading ? <p>{noDesignSystem ? t('componentMarks.noDesignSystem') : t('componentMarks.emptyHint')}</p> : null}
          {!loading && onRecognize && !noDesignSystem ? (
            <Button variant="secondary" size="sm" onClick={onRecognize} disabled={recognizeState.kind === 'running'} data-testid="page-components-recognize">
              {t('componentMarks.recognize')}
            </Button>
          ) : null}
        </div>
      ) : (
        <div className={styles.body}>
          {groups.map((group) => (
            <section key={group.lib.id} className={styles.lib} data-testid="page-components-lib">
              <div className={styles.libHead}>
                <span>{group.lib.displayName}</span>
                {group.lib.docsUrl ? (
                  <a href={group.lib.docsUrl} target="_blank" rel="noreferrer">{t('componentMarks.openDocs')}</a>
                ) : null}
                {group.lib.llmsUrl ? (
                  <a href={group.lib.llmsUrl} target="_blank" rel="noreferrer" data-testid="page-components-lib-llms">{t('componentMarks.openLlmsDocs')}</a>
                ) : null}
                {group.lib.gitlab ? <LibRepoLink reference={group.lib.gitlab} testId="page-components-lib-gitlab" /> : null}
              </div>
              {group.components.map((component) => {
                const pressed = highlightedRef === component.ref;
                const open = openRef === component.ref;
                return (
                  <div key={component.ref}>
                    <button
                      type="button"
                      className={styles.row}
                      aria-pressed={pressed}
                      aria-expanded={open}
                      data-testid="page-components-row"
                      data-ref={component.ref}
                      onClick={() => {
                        onHighlight(pressed ? null : component.ref);
                        setOpenRef(open ? null : component.ref);
                      }}
                    >
                      <span className={styles.rowName}>{component.displayName}</span>
                      {!component.known ? <span className={styles.rowUnknown}>{t('componentMarks.unknownComponent')}</span> : null}
                      <span className={styles.rowCount}>{component.count}</span>
                    </button>
                    {open ? (
                      <div className={styles.card}>
                        <ComponentCard component={component} previewUrl={previewUrlFor(component.previewUrl)} variant="inline" />
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </section>
          ))}
          {onRecognize && !noDesignSystem ? (
            <div className={styles.empty}>
              <Button variant="subtle" size="sm" onClick={onRecognize} disabled={recognizeState.kind === 'running'} data-testid="page-components-recognize">
                {t('componentMarks.recognize')}
              </Button>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
