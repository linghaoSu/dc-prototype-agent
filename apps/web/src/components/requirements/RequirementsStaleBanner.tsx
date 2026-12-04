import { useEffect, useState } from 'react';
import {
  requirementSectionTexts,
  requirementsPageLink,
  type PageRequirementSource,
  type WorkspaceCollabContext,
} from '@open-design/contracts';
import { Button } from '@open-design/components';
import { useI18n } from '../../i18n';
import {
  alignPageWithRequirements,
  announceRequirementsChanged,
  fetchRequirementsVersion,
  requestRequirementsStage,
} from '../../providers/requirements-doc';
import { requirementsChangeLabel } from './requirements-labels';
import { useRequirementsStatus } from './use-requirements-status';
import styles from './RequirementsDocBar.module.css';

export interface RequirementsStaleBannerProps {
  projectId: string;
  file: string;
  designedFrom: PageRequirementSource;
  workspaceContext: WorkspaceCollabContext | null;
  viewerOnly: boolean;
}

/**
 * Document-first lifecycle — on a page designed from the requirements
 * document: "文档已更新 · 基于 v2，最新 v3 · 3 节有变化", "查看变化" with the
 * old and new text of each changed section, "按新文档更新" (stages a design
 * run from the latest version for this page) and "标记为已对齐" (the page was
 * brought in line by hand). A page that follows the current version shows a
 * quiet "基于需求文档 vN" line; one designed from a draft says so.
 */
export function RequirementsStaleBanner({ projectId, file, designedFrom, workspaceContext, viewerOnly }: RequirementsStaleBannerProps) {
  const { t } = useI18n();
  const { status } = useRequirementsStatus(projectId, workspaceContext, designedFrom.at, true, designedFrom.reqId);
  const [showChanges, setShowChanges] = useState(false);
  const [texts, setTexts] = useState<{ before: Record<string, { title: string; text: string }> | null; after: Record<string, { title: string; text: string }> } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const current = status && status.current !== null ? status.versions.find((v) => v.version === status.current) ?? null : null;
  const link = status ? requirementsPageLink(file, designedFrom, current ? { version: current.version, sections: current.sections } : null) : null;

  useEffect(() => {
    if (!showChanges || !link || link.state !== 'stale' || link.latest === null) return;
    let cancelled = false;
    void (async () => {
      try {
        const after = await fetchRequirementsVersion(projectId, link.latest!, workspaceContext, designedFrom.reqId);
        const before = designedFrom.docVersion !== null
          ? await fetchRequirementsVersion(projectId, designedFrom.docVersion, workspaceContext, designedFrom.reqId).catch(() => null)
          : null;
        if (!cancelled) setTexts({ before: before ? requirementSectionTexts(before.content) : null, after: requirementSectionTexts(after.content) });
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      }
    })();
    return () => { cancelled = true; };
  }, [showChanges, link?.state, link?.latest, designedFrom.docVersion, projectId, workspaceContext]);

  if (!status || !link) return null;

  if (link.state !== 'stale') {
    return (
      <div className={styles.banner} data-state={link.state} data-testid="requirements-page-link">
        <span className={styles.meta}>
          {designedFrom.docVersion === null && link.latest === null
            ? t('requirementsDoc.designedFromDraft')
            : t('requirementsDoc.designedFrom', { n: designedFrom.docVersion ?? link.latest ?? 0 })}
        </span>
      </div>
    );
  }
  const align = async () => {
    setBusy(true);
    setError(null);
    try {
      await alignPageWithRequirements(projectId, file, workspaceContext, designedFrom.reqId);
      announceRequirementsChanged(projectId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  const count = link.changedSections.length;
  return (
    <>
      <div className={styles.banner} data-state="stale" data-testid="requirements-stale-banner">
        <strong>{t('requirementsDoc.stale.title')}</strong>
        <span className={styles.meta}>
          {designedFrom.docVersion === null
            ? t('requirementsDoc.stale.detailDraft', { to: link.latest ?? 0, count })
            : t('requirementsDoc.stale.detail', { from: designedFrom.docVersion, to: link.latest ?? 0, count })}
        </span>
        <span className={styles.spacer} />
        <Button size="sm" variant="ghost" onClick={() => setShowChanges((v) => !v)} aria-expanded={showChanges} data-testid="requirements-stale-show">{t('requirementsDoc.stale.showChanges')}</Button>
        {!viewerOnly && link.latest !== null ? (
          <>
            <Button
              size="sm"
              variant="secondary"
              data-testid="requirements-stale-update"
              onClick={() => requestRequirementsStage({ ref: { mode: 'design', reqId: designedFrom.reqId, version: link.latest! }, draftText: t('requirementsDoc.stale.updatePrompt', { file }) })}
            >
              {t('requirementsDoc.stale.update')}
            </Button>
            <Button size="sm" variant="ghost" disabled={busy || !status.permissions.canConfirm} onClick={() => void align()} data-testid="requirements-stale-align">{t('requirementsDoc.stale.align')}</Button>
          </>
        ) : null}
      </div>
      {error ? <div className={styles.error} role="status">{error}</div> : null}
      {showChanges ? (
        <ul className={styles.changes} data-testid="requirements-stale-changes">
          {link.changedSections.map((c) => {
            const before = texts?.before?.[c.id]?.text ?? null;
            const after = texts?.after[c.id]?.text ?? null;
            return (
              <li key={`${c.change}:${c.id}`} className={styles.diffItem}>
                <div>{requirementsChangeLabel(c.change, t)} · {c.title || t('requirementsDoc.untitledSection')}</div>
                {texts ? (
                  <div className={styles.diff}>
                    {c.change !== 'added' ? (
                      <pre className={styles.diffBefore} aria-label={t('requirementsDoc.stale.before')}>{before ?? t('requirementsDoc.stale.noOld')}</pre>
                    ) : null}
                    {c.change !== 'removed' ? <pre className={styles.diffAfter} aria-label={t('requirementsDoc.stale.after')}>{after ?? ''}</pre> : null}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </>
  );
}
