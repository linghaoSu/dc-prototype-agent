/**
 * H4 — the requirement-spec side panel of the document viewer (§5.2 of
 * `specs/current/requirement-spec-v2.md`): the screen → section tree with each
 * row's status, checkboxes seeded from the outdated report, the
 * `suggestedWith` hints, "Update selected" (the review → apply step, with its
 * CAS baseline), pages not yet in the document, and "Remove this screen" for a
 * deleted page. Clicking a row scrolls the document to that section; a row's
 * elements open the page beside the document and flash the element there.
 *
 * The panel owns the selection and the update request so the component test
 * can assert the whole loop (report → default ticks → body → 409 → refresh);
 * data loading stays with the host (`runtime/use-project-spec.ts`).
 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Button, Dialog, DialogBody, DialogFooter, DialogTitle } from '@open-design/components';
import type { AnySection, ProjectSpec, ProjectSpecUpdateRequest, ProjectSpecUpdateResponse, SpecOutdatedReport } from '@open-design/contracts';

import { useT } from '../../i18n';
import { ProjectSpecRequestError } from '../../providers/project-spec';
import {
  buildSpecTree,
  buildSpecUpdateRequest,
  defaultSpecSelection,
  describeOutdatedReasons,
  effectiveSelection,
  missingElementsByFile,
  pagesReadForSelection,
  sectionElementTargets,
  sectionKindLabel,
  type SpecTreeRow,
  type SpecTreeScreen,
} from '../../runtime/project-spec';
import { RemixIcon } from '../RemixIcon';
import { SpecSectionBadge } from './SpecSectionBadge';
import styles from './SpecSectionsPanel.module.css';

export type SpecSectionsPanelState =
  | { status: 'loading' }
  | { status: 'error' }
  | { status: 'missing'; legacyHtml: boolean }
  | { status: 'ready'; spec: ProjectSpec; report: SpecOutdatedReport | null; reportError?: boolean };

export interface SpecSectionsPanelProps {
  state: SpecSectionsPanelState;
  /** Section ids whose regeneration run is in flight (◌). */
  generating?: ReadonlySet<string>;
  /** Section the document is currently scrolled to / highlighted. */
  activeSectionId?: string | null;
  readOnly?: boolean;
  onRequestUpdate: (request: ProjectSpecUpdateRequest) => Promise<ProjectSpecUpdateResponse>;
  /** Re-read the spec and report (after a 409, after an update starts, on demand). */
  onRefresh: () => void;
  onRetry?: () => void;
  onLocateSection: (sectionId: string, screenId: string | null) => void;
  onLocateElement?: (screenId: string, elementId: string) => void;
  onRemoveScreen?: (screenId: string, title: string) => Promise<void>;
  onGenerateDocument?: () => void;
  onClose: () => void;
}

type Notice = { kind: 'started' | 'stale' | 'busy' | 'no-agent' | 'failed'; message: string } | null;

export function SpecSectionsPanel({
  state,
  generating,
  activeSectionId = null,
  readOnly = false,
  onRequestUpdate,
  onRefresh,
  onRetry,
  onLocateSection,
  onLocateElement,
  onRemoveScreen,
  onGenerateDocument,
  onClose,
}: SpecSectionsPanelProps) {
  const t = useT();
  const spec = state.status === 'ready' ? state.spec : null;
  const report = state.status === 'ready' ? state.report : null;
  const generatingSet = generating ?? EMPTY;
  const tree = useMemo(() => (spec ? buildSpecTree(spec, report, generatingSet) : null), [spec, report, generatingSet]);
  const missingElements = useMemo(() => missingElementsByFile(report), [report]);

  // Selection is seeded from the report and re-seeded whenever the report
  // moves (its fingerprint or computation time), so a refreshed list never
  // carries ticks for rows that are no longer outdated.
  const seedKey = report ? `${report.specFingerprint}\0${report.computedAt}` : '';
  const [selection, setSelection] = useState<Set<string>>(() => defaultSpecSelection(report));
  const [newScreenSelection, setNewScreenSelection] = useState<Set<number>>(() => new Set());
  const seededFor = useRef(seedKey);
  useEffect(() => {
    if (seededFor.current === seedKey) return;
    seededFor.current = seedKey;
    setSelection(defaultSpecSelection(report));
    setNewScreenSelection(new Set());
  }, [report, seedKey]);

  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [updating, setUpdating] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<SpecTreeScreen | null>(null);

  // Only checkable rows count: a tick left on a row that is now generating or
  // gone from the spec never enters the body or the count.
  const selected = useMemo(() => (tree ? effectiveSelection(tree, selection) : []), [tree, selection]);
  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const selectedCount = selected.length + newScreenSelection.size;
  const request = tree && report ? buildSpecUpdateRequest(tree, report, { sectionIds: selection, newScreens: newScreenSelection }) : null;
  const pagesRead = useMemo(() => (spec ? pagesReadForSelection(spec, selectedSet) : []), [spec, selectedSet]);

  function toggle(id: string) {
    setSelection((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  async function update() {
    if (!request || updating) return;
    setUpdating(true);
    setNotice(null);
    try {
      await onRequestUpdate(request);
      setNotice({ kind: 'started', message: t('projectSpec.panel.updateStarted') });
      // The accepted rows are now generating; a second press must not resend them.
      setSelection(new Set());
      setNewScreenSelection(new Set());
      onRefresh();
    } catch (error) {
      const code = error instanceof ProjectSpecRequestError ? error.code : undefined;
      if (code === 'SPEC_BASE_STALE') {
        setNotice({ kind: 'stale', message: t('projectSpec.panel.updateStale') });
        onRefresh();
      } else if (code === 'SPEC_UPDATE_BUSY') {
        setNotice({ kind: 'busy', message: t('projectSpec.panel.updateBusy') });
      } else if (code === 'AGENT_UNAVAILABLE') {
        setNotice({ kind: 'no-agent', message: t('projectSpec.panel.updateNoAgent') });
      } else {
        setNotice({ kind: 'failed', message: t('projectSpec.panel.updateFailed') });
      }
    } finally {
      setUpdating(false);
    }
  }

  async function removeScreen(screen: SpecTreeScreen) {
    if (!onRemoveScreen || removing) return;
    setConfirmRemove(null);
    setRemoving(screen.id);
    try {
      await onRemoveScreen(screen.id, screen.title);
      onRefresh();
    } catch {
      setNotice({ kind: 'failed', message: t('projectSpec.panel.updateFailed') });
    } finally {
      setRemoving(null);
    }
  }

  let body: ReactNode;
  if (state.status === 'loading') {
    body = <p className={styles.note} role="status" aria-busy="true">{t('projectSpec.panel.loading')}</p>;
  } else if (state.status === 'error') {
    body = (
      <div className={styles.note} role="alert">
        <p>{t('projectSpec.panel.error')}</p>
        {onRetry ? <Button size="sm" variant="secondary" onClick={onRetry}>{t('projectSpec.panel.retry')}</Button> : null}
      </div>
    );
  } else if (state.status === 'missing') {
    body = (
      <div className={styles.note} data-testid="spec-panel-missing">
        <p>{t(state.legacyHtml ? 'projectSpec.panel.legacy' : 'projectSpec.panel.noSpec')}</p>
        {onGenerateDocument && !readOnly ? <Button size="sm" variant="primary" onClick={onGenerateDocument}>{t('projectShare.generateDocument')}</Button> : null}
      </div>
    );
  } else if (tree && spec) {
    const sectionById = new Map<string, AnySection>();
    sectionById.set(spec.flow.id, spec.flow);
    if (spec.overview) sectionById.set(spec.overview.id, spec.overview);
    if (spec.questions) sectionById.set(spec.questions.id, spec.questions);
    for (const screen of spec.screens) for (const section of Object.values(screen.sections)) if (section) sectionById.set(section.id, section as AnySection);

    const renderRow = (row: SpecTreeRow, screen: SpecTreeScreen | null) => {
      const section = sectionById.get(row.id);
      const checkable = row.present && !readOnly && row.status !== 'generating';
      const suggested = row.suggestedBy.length > 0 && row.reasons.length === 0;
      const reasons = describeOutdatedReasons(row.reasons, t);
      const isExpanded = expanded.has(row.id);
      const targets = section && screen && onLocateElement ? sectionElementTargets(section) : [];
      const missing = screen ? missingElements.get(screen.file) : undefined;
      return (
        <li key={row.id} className={`${styles.row}${row.id === activeSectionId ? ` ${styles.rowActive}` : ''}${row.present ? '' : ` ${styles.rowAbsent}`}`} data-testid="spec-section-row" data-section-id={row.id} data-status={row.status}>
          <div className={styles.rowMain}>
            <input
              type="checkbox"
              className={styles.check}
              data-testid="spec-section-check"
              aria-label={`${sectionKindLabel(row.kind, t)} · ${t(`projectSpec.status.${row.status}`)}`}
              checked={selection.has(row.id)}
              disabled={!checkable}
              onChange={() => toggle(row.id)}
            />
            <button
              type="button"
              className={styles.rowLabel}
              data-testid="spec-section-locate"
              disabled={!row.present}
              title={t('projectSpec.panel.locate')}
              onClick={() => onLocateSection(row.id, row.screenId)}
            >
              <span>{sectionKindLabel(row.kind, t)}</span>
              {!row.present ? <span className={styles.rowHint}>{t('projectSpec.panel.missingSection')}</span> : null}
            </button>
            {row.present ? <SpecSectionBadge status={row.status} reasons={row.reasons} /> : null}
            {targets.length > 0 ? (
              <button
                type="button"
                className={styles.expand}
                aria-expanded={isExpanded}
                aria-label={t('projectSpec.panel.elements')}
                title={t('projectSpec.panel.elements')}
                data-testid="spec-section-elements-toggle"
                onClick={() => setExpanded((current) => { const next = new Set(current); if (next.has(row.id)) next.delete(row.id); else next.add(row.id); return next; })}
              >
                <RemixIcon name={isExpanded ? 'arrow-down-s-line' : 'arrow-right-s-line'} size={14} />
              </button>
            ) : null}
          </div>
          {reasons.length > 0 ? (
            <ul className={styles.reasons} data-testid="spec-section-reasons">
              {reasons.map((line, index) => <li key={index}>{line}</li>)}
            </ul>
          ) : null}
          {suggested ? (
            <p className={styles.suggested} data-testid="spec-section-suggested">
              {t('projectSpec.panel.suggested', { sections: row.suggestedBy.map((id) => { const s = sectionById.get(id); return s ? sectionKindLabel(s.kind, t) : id; }).join('、') })}
            </p>
          ) : null}
          {row.kind === 'questions' && row.answeredQuestions > 0 ? (
            <p className={styles.info}><RemixIcon name="information-line" size={12} />{t('projectSpec.panel.answered', { count: row.answeredQuestions })}</p>
          ) : null}
          {screen && targets.length > 0 ? (
            <div className={`accordion-collapsible${isExpanded ? ' open' : ''}`} data-testid="spec-section-elements" data-open={isExpanded ? 'true' : undefined}>
              <div className="accordion-collapsible-inner">
            <ul className={styles.elements} aria-hidden={!isExpanded}>
              {targets.map((target) => {
                const lost = missing?.has(target.elementId) ?? false;
                return (
                  <li key={target.elementId}>
                    <button
                      type="button"
                      className={styles.element}
                      data-testid="spec-element"
                      data-lost={lost ? 'true' : undefined}
                      title={lost ? t('projectSpec.panel.elementLost') : t('projectSpec.panel.openElement')}
                      onClick={() => onLocateElement?.(screen.id, target.elementId)}
                    >
                      <RemixIcon name={lost ? 'eye-off-line' : 'focus-3-line'} size={12} />
                      <span>{target.label}</span>
                      {lost ? <span className={styles.lost}>{t('projectSpec.panel.elementLost')}</span> : null}
                    </button>
                  </li>
                );
              })}
            </ul>
              </div>
            </div>
          ) : null}
        </li>
      );
    };

    body = (
      <>
        <div className={styles.summary} data-testid="spec-panel-summary">
          {report ? (
            <p className={tree.outdatedCount > 0 ? styles.headline : styles.clean}>
              <RemixIcon name={tree.outdatedCount > 0 ? 'error-warning-line' : 'checkbox-circle-line'} size={14} />
              <span>{tree.outdatedCount > 0 ? t('projectSpec.panel.outdatedCount', { count: tree.outdatedCount }) : t('projectSpec.panel.allFresh')}</span>
            </p>
          ) : null}
          {state.reportError ? (
            <p className={styles.meta} role="alert">
              {t('projectSpec.panel.error')}{' '}
              {onRetry ? <button type="button" className={styles.inlineAction} onClick={onRetry}>{t('projectSpec.panel.retry')}</button> : null}
            </p>
          ) : null}
          {report?.degraded ? <p className={styles.meta}>{t('projectSpec.panel.degraded')}</p> : null}
        </div>
        <ul className={styles.list}>{tree.top.filter((row) => row.kind !== 'questions').map((row) => renderRow(row, null))}</ul>
        {tree.screens.map((screen) => (
          <section key={screen.id} className={styles.screen} data-testid="spec-screen" data-screen-id={screen.id} aria-label={screen.title}>
            <h4 className={styles.screenTitle}>
              <button type="button" className={styles.screenName} onClick={() => onLocateSection(`${screen.id}.purpose`, screen.id)} title={t('projectSpec.panel.locate')}>
                <strong>{screen.title}</strong>
                <span className={styles.screenFile}>{screen.file}</span>
              </button>
              {screen.retired ? <span className={styles.retired}>{t('projectSpec.panel.retired')}</span> : null}
              {screen.retired && onRemoveScreen && !readOnly ? (
                <Button size="sm" variant="ghost" data-testid="spec-remove-screen" disabled={removing === screen.id} onClick={() => setConfirmRemove(screen)}>
                  {t('projectSpec.panel.removeScreen')}
                </Button>
              ) : null}
            </h4>
            <ul className={styles.list}>{screen.rows.map((row) => renderRow(row, screen))}</ul>
          </section>
        ))}
        {tree.top.filter((row) => row.kind === 'questions').length > 0 ? (
          <ul className={styles.list}>{tree.top.filter((row) => row.kind === 'questions').map((row) => renderRow(row, null))}</ul>
        ) : null}
        {tree.newScreens.length > 0 ? (
          <section className={styles.screen} data-testid="spec-new-screens" aria-label={t('projectSpec.panel.newScreens')}>
            <h4 className={styles.screenTitle}><strong>{t('projectSpec.panel.newScreens')}</strong></h4>
            <p className={styles.meta}>{t('projectSpec.panel.newScreenHint')}</p>
            <ul className={styles.list}>
              {tree.newScreens.map((candidate, index) => (
                <li key={`${candidate.file}:${index}`} className={styles.row}>
                  <div className={styles.rowMain}>
                    <input
                      type="checkbox"
                      className={styles.check}
                      data-testid="spec-new-screen-check"
                      aria-label={candidate.title}
                      disabled={readOnly}
                      checked={newScreenSelection.has(index)}
                      onChange={() => setNewScreenSelection((current) => { const next = new Set(current); if (next.has(index)) next.delete(index); else next.add(index); return next; })}
                    />
                    <span className={styles.rowLabel}><span>{candidate.title}</span><span className={styles.rowHint}>{candidate.file}</span></span>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        {!readOnly ? (
          <div className={styles.actions} data-testid="spec-panel-actions">
            <div className={styles.actionRow}>
              <Button size="sm" variant="primary" data-testid="spec-update-selected" disabled={!request || updating} onClick={() => { void update(); }}>
                {updating ? t('projectSpec.panel.updating') : t('projectSpec.panel.updateSelected')}
              </Button>
              <span className={styles.meta} data-testid="spec-selected-count">{t('projectSpec.panel.selectedCount', { count: selectedCount })}</span>
              {tree.outdatedCount > 0 ? (
                <Button size="sm" variant="ghost" onClick={() => setSelection(defaultSpecSelection(report))}>{t('projectSpec.panel.selectAllOutdated')}</Button>
              ) : null}
              {selectedCount > 0 ? (
                <Button size="sm" variant="ghost" onClick={() => { setSelection(new Set()); setNewScreenSelection(new Set()); }}>{t('projectSpec.panel.clearSelection')}</Button>
              ) : null}
            </div>
            {pagesRead.length > 0 ? (
              <p className={styles.meta} data-testid="spec-will-read">
                {t('projectSpec.panel.willRead')}{' '}
                {pagesRead.map((page) => `${page.file} (${t(page.versionId ? 'projectSpec.panel.version' : 'projectSpec.panel.noVersion')})`).join(' · ')}
              </p>
            ) : null}
            {notice ? (
              <p className={notice.kind === 'started' ? styles.noticeOk : styles.noticeWarn} role={notice.kind === 'started' ? 'status' : 'alert'} data-testid="spec-update-notice" data-kind={notice.kind}>
                {notice.message}
              </p>
            ) : null}
          </div>
        ) : null}
      </>
    );
  } else {
    body = null;
  }

  return (
    <aside className={styles.panel} data-testid="spec-sections-panel" aria-label={t('projectSpec.panel.title')}>
      <div className={styles.head}>
        <div className={styles.title}>
          <strong>{t('projectSpec.panel.title')}</strong>
          {spec ? <span className={styles.subtitle}>{spec.meta.title}</span> : null}
        </div>
        <div className={styles.headActions}>
          <Button variant="ghost" size="icon" aria-label={t('projectSpec.panel.refresh')} title={t('projectSpec.panel.refresh')} data-testid="spec-panel-refresh" onClick={onRefresh}>
            <RemixIcon name="refresh-line" size={14} />
          </Button>
          <Button variant="ghost" size="icon" aria-label={t('projectSpec.panel.close')} title={t('projectSpec.panel.close')} onClick={onClose}>
            <RemixIcon name="close-line" size={14} />
          </Button>
        </div>
      </div>
      {body}
      {confirmRemove ? (
        <Dialog role="alertdialog" ariaLabel={t('projectSpec.panel.removeScreenTitle')} onClose={() => setConfirmRemove(null)} closeOnEscape data-testid="spec-remove-screen-dialog">
          <DialogTitle>{t('projectSpec.panel.removeScreenTitle')}</DialogTitle>
          <DialogBody><p>{t('projectSpec.panel.removeScreenConfirm', { title: confirmRemove.title })}</p></DialogBody>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setConfirmRemove(null)}>{t('projectSpec.panel.cancel')}</Button>
            <Button variant="primary" data-testid="spec-remove-screen-confirm" onClick={() => { void removeScreen(confirmRemove); }}>{t('projectSpec.panel.removeScreen')}</Button>
          </DialogFooter>
        </Dialog>
      ) : null}
    </aside>
  );
}

const EMPTY: ReadonlySet<string> = new Set();
