import { useState } from 'react';
import {
  PROJECT_DOCUMENT_PATH,
  parseRequirementsPath,
  type RequirementsConfirmMode,
  type RequirementsConfirmPreview,
  type RequirementsPermissions,
  type RequirementsStatusResponse,
  type WorkspaceCollabContext,
} from '@open-design/contracts';
import { Button, Textarea } from '@open-design/components';
import { useI18n } from '../../i18n';
import type { Dict } from '../../i18n/types';
import {
  announceRequirementsChanged,
  confirmRequirements,
  fetchRequirementsConfirmPreview,
  fetchRequirementsVersion,
  requestOpenProjectFile,
  requestRequirementsStage,
  restoreRequirementsDraft,
  withdrawRequirementsVersion,
} from '../../providers/requirements-doc';
import { updateProjectWorkFromTeam } from '../../providers/team-work';
import {
  formatRequirementsTime,
  requirementsStatusLabel,
  requirementsVersionStateLabel,
} from './requirements-labels';
import { useRequirementsStatus } from './use-requirements-status';
import styles from './RequirementsDocBar.module.css';

type T = (key: keyof Dict, vars?: Record<string, string | number>) => string;

export function requirementsPermissionReason(permissions: RequirementsPermissions, t: T): string | null {
  if (permissions.canConfirm) return null;
  if (permissions.reason === 'unknown') return t('requirementsDoc.forbidden.unknown');
  if (permissions.reason === 'identity') return t('requirementsDoc.forbidden.identity');
  return t('requirementsDoc.forbidden.role');
}

export interface RequirementsDocBarProps {
  projectId: string;
  /** `docs/requirements.md` or a confirmed version file. */
  fileName: string;
  /** Changes whenever the file changes, so the status is read again. */
  fileRevision: string;
  workspaceContext: WorkspaceCollabContext | null;
  viewerOnly: boolean;
  /** The working document was replaced (new draft from a version, update from team): refresh the file. */
  onDocumentReplaced?: () => void;
}

/**
 * Document-first lifecycle — the bar above the requirements document: its
 * status, Confirm / Submit for review (gated to Developer+ with the reason
 * shown; the open-annotation count shown, never gating; other unpublished
 * changes listed and opted into), the "team is ahead" stop with Update from
 * team, version history with superseded markers and Withdraw on a pending
 * version, the run starters, and the link to the page-derived spec. On a
 * version file it says the file is read only and whether it was superseded.
 */
export function RequirementsDocBar({ projectId, fileName, fileRevision, workspaceContext, viewerOnly, onDocumentReplaced }: RequirementsDocBarProps) {
  const { t, locale } = useI18n();
  // Any requirement's draft or version file (`main` = docs/requirements.md).
  const parsedFile = parseRequirementsPath(fileName);
  const reqId = parsedFile && parsedFile.kind !== 'meta' ? parsedFile.reqId : 'main';
  const { status, reload } = useRequirementsStatus(projectId, workspaceContext, fileRevision, Boolean(parsedFile), reqId);
  const [sheet, setSheet] = useState<{ mode: RequirementsConfirmMode; preview: RequirementsConfirmPreview | null } | null>(null);
  const [note, setNote] = useState('');
  const [includeOthers, setIncludeOthers] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [openVersion, setOpenVersion] = useState<{ n: number; content: string } | null>(null);
  const versionOfFile = parsedFile?.kind === 'version' ? parsedFile.version ?? null : null;

  if (!status) return null;
  const changed = (next?: RequirementsStatusResponse) => { announceRequirementsChanged(projectId); if (!next) reload(); };
  const fail = (error: unknown) => setMessage({ tone: 'error', text: error instanceof Error ? error.message : String(error) });

  if (versionOfFile !== null) {
    const summary = status.versions.find((v) => v.version === versionOfFile);
    return (
      <div className={styles.bar} data-testid="requirements-version-bar">
        <span className={styles.chip} data-state={summary?.state ?? 'pending'}>{t('requirementsDoc.versionReadonly', { n: versionOfFile })}</span>
        {summary ? <span className={styles.meta}>{requirementsVersionStateLabel(summary.state, t)}</span> : null}
        {summary?.state === 'superseded' && status.current !== null ? <span className={styles.meta}>{t('requirementsDoc.versionSuperseded', { n: status.current })}</span> : null}
        {summary?.confirmed ? <span className={styles.meta}>{t('requirementsDoc.confirmedBy', { name: summary.confirmed.by?.name ?? '—', at: formatRequirementsTime(summary.confirmed.at, locale) })}</span> : null}
      </div>
    );
  }
  if (parsedFile?.kind !== 'draft') return null;

  const blockedReason = requirementsPermissionReason(status.permissions, t);
  const openSheet = async (mode: RequirementsConfirmMode) => {
    setMessage(null);
    setIncludeOthers(false);
    setSheet({ mode, preview: null });
    try {
      setSheet({ mode, preview: await fetchRequirementsConfirmPreview(projectId, workspaceContext, reqId) });
    } catch (error) {
      setSheet(null);
      fail(error);
    }
  };

  const submit = async (mode: RequirementsConfirmMode) => {
    if (!status.contentSha256) return;
    setBusy(true);
    setMessage(null);
    try {
      const result = await confirmRequirements(projectId, {
        mode,
        expectedContentSha256: status.contentSha256,
        ...(note.trim() ? { note: note.trim() } : {}),
        ...(includeOthers ? { includeOtherChanges: true } : {}),
      }, workspaceContext, reqId);
      setSheet(null);
      setNote('');
      changed(result.status);
      if (result.outcome === 'confirmed') setMessage({ tone: 'ok', text: t('requirementsDoc.outcome.confirmed', { n: result.version }) });
      else if (result.outcome === 'in_review') setMessage({ tone: 'ok', text: t('requirementsDoc.outcome.inReview', { n: result.version }) });
      else setMessage({ tone: 'error', text: t('requirementsDoc.outcome.pending', { n: result.version, message: result.publishError?.message ?? '' }) });
    } catch (error) {
      fail(error);
      changed();
    } finally {
      setBusy(false);
    }
  };

  const restore = async (n: number) => {
    if (typeof window !== 'undefined' && !window.confirm(t('requirementsDoc.restoreConfirm', { n }))) return;
    setBusy(true);
    setMessage(null);
    try {
      changed(await restoreRequirementsDraft(projectId, { fromVersion: n, expectedContentSha256: status.contentSha256 }, workspaceContext, reqId));
      onDocumentReplaced?.();
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  };

  const withdraw = async (n: number) => {
    if (typeof window !== 'undefined' && !window.confirm(t('requirementsDoc.withdrawConfirm', { n }))) return;
    setBusy(true);
    setMessage(null);
    try {
      changed(await withdrawRequirementsVersion(projectId, n, workspaceContext, reqId));
      setMessage({ tone: 'ok', text: t('requirementsDoc.withdrawn', { n }) });
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  };

  const updateFromTeam = async () => {
    setBusy(true);
    setMessage(null);
    try {
      await updateProjectWorkFromTeam(projectId, {}, workspaceContext);
      changed();
      onDocumentReplaced?.();
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  };

  const toggleVersion = async (n: number) => {
    if (openVersion?.n === n) { setOpenVersion(null); return; }
    try {
      const version = await fetchRequirementsVersion(projectId, n, workspaceContext, reqId);
      setOpenVersion({ n, content: version.content });
    } catch (error) {
      fail(error);
    }
  };

  const pendingSameText = status.status === 'in-review';
  const confirmable = !viewerOnly && (status.status === 'draft' || pendingSameText) && status.contentSha256 !== null && status.teamAhead === null;
  const preview = sheet?.preview ?? null;
  const othersBlock = Boolean(preview && preview.otherChanges.length > 0 && !includeOthers);
  return (
    <div className={styles.wrap} data-testid="requirements-bar">
      <div className={styles.bar}>
        <span className={styles.title}>{t('requirementsDoc.title')}</span>
        <span className={styles.chip} data-status={status.status} data-testid="requirements-status">{requirementsStatusLabel(status.status, t)}</span>
        {status.current !== null ? <span className={styles.meta}>{t('requirementsDoc.current', { n: status.current })}</span> : null}
        {status.pending !== null ? <span className={styles.meta}>{t('requirementsDoc.pending', { n: status.pending })}</span> : null}
        {status.status === 'draft' && status.basedOn !== null ? <span className={styles.meta}>{t('requirementsDoc.basedOn', { n: status.basedOn })}</span> : null}
        {status.openAnnotations > 0 ? <span className={styles.meta}>{t('requirementsDoc.openAnnotations', { count: status.openAnnotations })}</span> : null}
        <span className={styles.spacer} />
        {confirmable ? (
          <>
            <Button size="sm" variant="primary" onClick={() => void openSheet('direct')} disabled={busy || Boolean(blockedReason)} title={blockedReason ?? undefined} data-testid="requirements-confirm">{t('requirementsDoc.confirm')}</Button>
            {status.team ? <Button size="sm" variant="ghost" onClick={() => void openSheet('review')} disabled={busy || Boolean(blockedReason)} title={blockedReason ?? undefined} data-testid="requirements-submit-review">{t('requirementsDoc.submitReview')}</Button> : null}
          </>
        ) : null}
        {!viewerOnly ? (
          <>
            {status.current !== null ? (
              <Button size="sm" variant="secondary" onClick={() => requestRequirementsStage({ ref: { mode: 'design', reqId, version: status.current! } })} data-testid="requirements-design">{t('requirementsDoc.designFrom', { n: status.current })}</Button>
            ) : status.status !== 'none' ? (
              <Button size="sm" variant="ghost" onClick={() => requestRequirementsStage({ ref: { mode: 'design', reqId, version: 'draft' } })}>{t('requirementsDoc.designFromDraft')}</Button>
            ) : null}
            <Button size="sm" variant="ghost" onClick={() => requestRequirementsStage({ ref: { mode: 'author', reqId } })}>{t('requirementsDoc.write')}</Button>
            <Button size="sm" variant="ghost" onClick={() => requestRequirementsStage({ ref: { mode: 'sync-from-pages', reqId } })}>{t('requirementsDoc.sync')}</Button>
          </>
        ) : null}
        <Button size="sm" variant="ghost" onClick={() => requestOpenProjectFile(projectId, PROJECT_DOCUMENT_PATH)} title={t('requirementsDoc.specRelation')} data-testid="requirements-open-spec">{t('requirementsDoc.specLink')}</Button>
        <Button size="sm" variant="ghost" onClick={() => setHistoryOpen((v) => !v)} aria-expanded={historyOpen}>{t('requirementsDoc.history')}</Button>
      </div>
      {blockedReason && !viewerOnly && status.status === 'draft' ? <div className={styles.meta} data-testid="requirements-confirm-blocked">{blockedReason}</div> : null}
      {status.teamAhead !== null ? (
        <div className={styles.error} data-testid="requirements-team-ahead">
          {t('requirementsDoc.teamAhead', { n: status.teamAhead })}{' '}
          {!viewerOnly ? <Button size="sm" variant="secondary" disabled={busy} onClick={() => void updateFromTeam()} data-testid="requirements-update-from-team">{t('requirementsDoc.updateFromTeam')}</Button> : null}
        </div>
      ) : null}
      {status.status === 'draft' && status.basedOn !== null && status.changesSinceBase.length > 0 ? (
        <div className={styles.meta}>
          {t('requirementsDoc.changedSince', { n: status.basedOn, sections: status.changesSinceBase.map((c) => c.title || t('requirementsDoc.untitledSection')).join('、') })}
        </div>
      ) : null}
      {message ? <div className={message.tone === 'error' ? styles.error : styles.ok} role="status">{message.text}</div> : null}
      {sheet ? (
        <div className={styles.sheet} data-testid="requirements-confirm-sheet">
          {!preview ? <span className={styles.meta}>…</span> : (
            <>
              <strong>{sheet.mode === 'direct' ? t('requirementsDoc.confirmTitleDirect', { n: preview.version }) : t('requirementsDoc.confirmTitleReview', { n: preview.version })}</strong>
              {preview.replacesPending !== null ? <span className={styles.meta}>{t('requirementsDoc.replacesPending', { n: preview.replacesPending })}</span> : null}
              <span data-testid="requirements-confirm-annotations">
                {preview.openAnnotations > 0 ? t('requirementsDoc.confirmAnnotations', { count: preview.openAnnotations }) : t('requirementsDoc.confirmNoAnnotations')}
              </span>
              {preview.team ? <span className={styles.meta}>{sheet.mode === 'direct' ? t('requirementsDoc.confirmPublishNote') : t('requirementsDoc.confirmReviewNote')}</span> : null}
              {preview.otherChanges.length > 0 ? (
                <div data-testid="requirements-confirm-other-changes">
                  <span>{t('requirementsDoc.otherChanges', { count: preview.otherChanges.length })}</span>
                  <ul className={styles.changes}>{preview.otherChanges.slice(0, 12).map((f) => <li key={f}>{f}</li>)}</ul>
                  <label className={styles.meta}>
                    <input type="checkbox" checked={includeOthers} onChange={(e) => setIncludeOthers(e.target.checked)} data-testid="requirements-include-other-changes" />{' '}
                    {t('requirementsDoc.includeOtherChanges')}
                  </label>
                </div>
              ) : null}
              <Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder={t('requirementsDoc.notePlaceholder')} rows={2} maxLength={4000} />
              <div className={styles.actions}>
                <Button size="sm" variant="primary" disabled={busy || othersBlock || !preview.permissions.canConfirm || preview.teamAhead !== null} onClick={() => void submit(sheet.mode)} data-testid="requirements-confirm-go">{t('requirementsDoc.confirmGo')}</Button>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => setSheet(null)}>{t('requirementsDoc.cancel')}</Button>
              </div>
            </>
          )}
        </div>
      ) : null}
      {historyOpen ? (
        <ol className={styles.history} data-testid="requirements-history">
          {status.versions.length === 0 ? <li className={styles.meta}>{t('requirementsDoc.noVersions')}</li> : null}
          {status.versions.map((v) => (
            <li key={v.version} className={styles.version} data-state={v.state}>
              <div className={styles.versionHead}>
                <strong>v{v.version}</strong>
                <span className={styles.chip} data-state={v.state}>{requirementsVersionStateLabel(v.state, t)}</span>
                <span className={styles.meta}>
                  {v.confirmed
                    ? t('requirementsDoc.confirmedBy', { name: v.confirmed.by?.name ?? '—', at: formatRequirementsTime(v.confirmed.at, locale) })
                    : t('requirementsDoc.submittedBy', { name: v.submittedBy.name, at: formatRequirementsTime(v.submittedAt, locale) })}
                </span>
                {v.note ? <span className={styles.meta}>{v.note}</span> : null}
                <span className={styles.spacer} />
                <Button size="sm" variant="ghost" onClick={() => void toggleVersion(v.version)}>{openVersion?.n === v.version ? t('requirementsDoc.hide') : t('requirementsDoc.view')}</Button>
                {!viewerOnly && v.state === 'pending' ? <Button size="sm" variant="ghost" disabled={busy || Boolean(blockedReason)} onClick={() => void withdraw(v.version)} data-testid={`requirements-withdraw-${v.version}`}>{t('requirementsDoc.withdraw')}</Button> : null}
                {!viewerOnly && v.state !== 'tampered' ? <Button size="sm" variant="ghost" disabled={busy || Boolean(blockedReason)} onClick={() => void restore(v.version)}>{t('requirementsDoc.restoreDraft')}</Button> : null}
              </div>
              {openVersion?.n === v.version ? <pre className={styles.versionText}>{openVersion.content}</pre> : null}
            </li>
          ))}
        </ol>
      ) : null}
    </div>
  );
}
