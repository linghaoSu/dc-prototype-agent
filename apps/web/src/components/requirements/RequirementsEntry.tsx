import { useEffect, useRef, useState } from 'react';
import { REQUIREMENTS_DOC_PATH, type RequirementsStatusResponse, type WorkspaceCollabContext } from '@open-design/contracts';
import { Button } from '@open-design/components';
import { useI18n } from '../../i18n';
import type { Dict } from '../../i18n/types';
import { requestRequirementsStage, requestOpenProjectFile } from '../../providers/requirements-doc';
import { requirementsStatusLabel } from './requirements-labels';
import { useRequirementsStatus } from './use-requirements-status';
import styles from './RequirementsEntry.module.css';

type T = (key: keyof Dict, vars?: Record<string, string | number>) => string;

/** The Markdown a "手动新建" document starts from: the section outline the agent also uses. */
export function requirementsDocumentTemplate(t: T): string {
  const headings: Array<keyof Dict> = [
    'requirementsDoc.template.background', 'requirementsDoc.template.users', 'requirementsDoc.template.scope',
    'requirementsDoc.template.flows', 'requirementsDoc.template.pages', 'requirementsDoc.template.rules',
    'requirementsDoc.template.fields', 'requirementsDoc.template.acceptance', 'requirementsDoc.template.questions',
  ];
  return `# ${t('requirementsDoc.title')}\n\n${headings.map((h) => `## ${t(h)}\n\n`).join('')}`;
}

/** One line for the chip: 无 / 草稿 / 评审中 / 已确认 vN. */
export function requirementsEntryLabel(status: RequirementsStatusResponse | null, t: T): string {
  if (!status || status.status === 'none') return t('requirementsDoc.status.none');
  if (status.status === 'confirmed' && status.current !== null) return `${requirementsStatusLabel('confirmed', t)} v${status.current}`;
  if (status.status === 'in-review' && status.pending !== null) return `${requirementsStatusLabel('in-review', t)} v${status.pending}`;
  return requirementsStatusLabel(status.status, t);
}

export interface RequirementsEntryProps {
  projectId: string;
  workspaceContext: WorkspaceCollabContext | null;
  refreshKey: unknown;
  viewerOnly: boolean;
  /** The project has the page-derived spec (`docs/project.spec.json`): offer drafting the requirements from it. */
  hasPageSpec: boolean;
  /** Creates `docs/requirements.md` from the template and opens it; false when it could not be written. */
  onCreate: (template: string) => Promise<boolean>;
}

/**
 * Document-first — the persistent "需求文档" entry in the project toolbar
 * (beside 文档 / 交互 / 流程图): status at a glance and the three ways in —
 * open it, let the agent write it, or start it by hand. Visible in a project
 * with no pages and no document, which is where the workflow starts.
 */
export function RequirementsEntry({ projectId, workspaceContext, refreshKey, viewerOnly, hasPageSpec, onCreate }: RequirementsEntryProps) {
  const { t } = useI18n();
  const { status } = useRequirementsStatus(projectId, workspaceContext, refreshKey);
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => { if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false); };
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false); };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('mousedown', onDown); window.removeEventListener('keydown', onKey); };
  }, [open]);
  const exists = Boolean(status && status.status !== 'none');
  const act = (fn: () => void) => () => { setOpen(false); fn(); };
  return (
    <div className={styles.entry} ref={rootRef} data-testid="requirements-entry">
      <button type="button" className={styles.trigger} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)} data-testid="requirements-entry-trigger">
        <span className={styles.label}>{t('requirementsDoc.title')}</span>
        <span className={styles.chip} data-status={status?.status ?? 'none'} data-testid="requirements-entry-status">{requirementsEntryLabel(status, t)}</span>
        {status?.teamAhead != null ? <span className={styles.warn} aria-label={t('requirementsDoc.teamAhead', { n: status.teamAhead })}>!</span> : null}
      </button>
      {open ? (
        <div className={styles.menu} role="menu">
          {exists ? (
            <button type="button" role="menuitem" className={styles.item} onClick={act(() => requestOpenProjectFile(projectId, REQUIREMENTS_DOC_PATH))} data-testid="requirements-entry-open">{t('requirementsDoc.entry.open')}</button>
          ) : null}
          {!viewerOnly ? (
            <>
              <button type="button" role="menuitem" className={styles.item} onClick={act(() => requestRequirementsStage({ ref: { mode: 'author' } }))} data-testid="requirements-entry-write">{t('requirementsDoc.write')}</button>
              {!exists ? (
                <button type="button" role="menuitem" className={styles.item} onClick={act(() => { void onCreate(requirementsDocumentTemplate(t)); })} data-testid="requirements-entry-create">{t('requirementsDoc.entry.create')}</button>
              ) : null}
              {!exists && hasPageSpec ? (
                <button type="button" role="menuitem" className={styles.item} onClick={act(() => requestRequirementsStage({ ref: { mode: 'author' }, draftText: t('requirementsDoc.fromSpecPrompt') }))} data-testid="requirements-entry-from-spec">{t('requirementsDoc.fromSpec')}</button>
              ) : null}
              {status?.current != null ? (
                <button type="button" role="menuitem" className={styles.item} onClick={act(() => requestRequirementsStage({ ref: { mode: 'design', version: status.current! } }))}>{t('requirementsDoc.designFrom', { n: status.current })}</button>
              ) : null}
            </>
          ) : null}
          {status?.teamAhead != null ? <p className={styles.note}>{t('requirementsDoc.teamAhead', { n: status.teamAhead })}</p> : null}
        </div>
      ) : null}
    </div>
  );
}

export interface RequirementsLeadProps {
  projectId: string;
  workspaceContext: WorkspaceCollabContext | null;
  refreshKey: unknown;
  viewerOnly: boolean;
  hasPageSpec: boolean;
  onCreate: (template: string) => Promise<boolean>;
  /** "直接设计原型": the secondary path (focus the composer / keep the page starters). */
  onSkip?: () => void;
}

/**
 * Document-first — the lead card of an empty project (and of an empty 交互 /
 * 文档 view): "先写需求文档" first, "直接设计原型" second. Hidden once a
 * requirements document exists.
 */
export function RequirementsLead({ projectId, workspaceContext, refreshKey, viewerOnly, hasPageSpec, onCreate, onSkip }: RequirementsLeadProps) {
  const { t } = useI18n();
  const { status } = useRequirementsStatus(projectId, workspaceContext, refreshKey);
  if (!status || status.status !== 'none') return null;
  return (
    <section className={styles.lead} data-testid="requirements-lead" aria-labelledby={`requirements-lead-${projectId}`}>
      <h3 id={`requirements-lead-${projectId}`} className={styles.leadTitle}>{t('requirementsDoc.lead.title')}</h3>
      <p className={styles.leadBody}>{t('requirementsDoc.lead.body')}</p>
      <div className={styles.leadActions}>
        <Button size="sm" variant="primary" disabled={viewerOnly} onClick={() => requestRequirementsStage({ ref: { mode: 'author' } })} data-testid="requirements-lead-write">{t('requirementsDoc.write')}</Button>
        <Button size="sm" variant="secondary" disabled={viewerOnly} onClick={() => { void onCreate(requirementsDocumentTemplate(t)); }} data-testid="requirements-lead-create">{t('requirementsDoc.entry.create')}</Button>
        {hasPageSpec ? (
          <Button size="sm" variant="ghost" disabled={viewerOnly} onClick={() => requestRequirementsStage({ ref: { mode: 'author' }, draftText: t('requirementsDoc.fromSpecPrompt') })}>{t('requirementsDoc.fromSpec')}</Button>
        ) : null}
        {onSkip ? <Button size="sm" variant="ghost" onClick={onSkip} data-testid="requirements-lead-skip">{t('requirementsDoc.lead.skip')}</Button> : null}
      </div>
    </section>
  );
}

/**
 * Document-first — on the page-derived requirement spec (`docs/project.spec.html`):
 * the requirements document is the confirmed intent; this spec is the
 * as-designed detail derived from the pages and should follow it. Shows the
 * requirements status and opens it; a project with only the spec is offered
 * "从现有说明生成需求文档草稿".
 */
export function RequirementsSpecLink({ projectId, workspaceContext, refreshKey, viewerOnly }: { projectId: string; workspaceContext: WorkspaceCollabContext | null; refreshKey: unknown; viewerOnly: boolean }) {
  const { t } = useI18n();
  const { status } = useRequirementsStatus(projectId, workspaceContext, refreshKey);
  if (!status) return null;
  return (
    <div className={styles.specLink} data-testid="requirements-spec-link">
      <span>{t('requirementsDoc.specRelation')}</span>
      <span className={styles.chip} data-status={status.status}>{t('requirementsDoc.title')} · {requirementsEntryLabel(status, t)}</span>
      {status.status !== 'none' ? (
        <Button size="sm" variant="ghost" onClick={() => requestOpenProjectFile(projectId, REQUIREMENTS_DOC_PATH)}>{t('requirementsDoc.entry.open')}</Button>
      ) : !viewerOnly ? (
        <Button size="sm" variant="secondary" onClick={() => requestRequirementsStage({ ref: { mode: 'author' }, draftText: t('requirementsDoc.fromSpecPrompt') })} data-testid="requirements-from-spec">{t('requirementsDoc.fromSpec')}</Button>
      ) : null}
    </div>
  );
}
