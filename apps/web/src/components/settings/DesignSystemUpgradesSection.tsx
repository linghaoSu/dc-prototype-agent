// F14h §7 — Settings → Workspace → "Design systems": the bulk-upgrade panel.
// One card per design system that lives in GitLab and has dependents; each
// row is one project with its current version, impact and status/action.
// "Apply all with no impact" moves none + recipes rows only (sequentially,
// a failure stops nothing else); "Needs a look" rows are flagged, the regenerate
// button is disabled until F14g ships. Row state is the pure `upgrade-rows.ts`;
// this component only draws and calls the routes the CLI calls.
// Embedded in the DS overview with `designSystemId` to show one design system.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Button } from '@open-design/components';
import type { DesignSystemDependentsResponse, WorkspaceCollabContext } from '@open-design/contracts';

import { useI18n } from '../../i18n';
import { fetchDesignSystemDependents, fetchDesignSystemUpdates, finishDesignSystemPublishing, runDesignSystemUpgrades } from '../../providers/design-system-gitlab';
import { applyAllTargets, checkAllTargets, countUsing, toUpgradeRows, type UpgradeRow } from '../../runtime/design-systems/upgrade-rows';
import styles from './DesignSystemUpgradesSection.module.css';

export interface DesignSystemUpgradesSectionProps {
  workspaceContext: WorkspaceCollabContext | null;
  /** Show one design system only (DS overview embed). */
  designSystemId?: string;
  /** Opens F14f's review shell for a project's apply review (Preview / in review). */
  onOpenReview?: (projectId: string, iid: number) => void;
  /** Test seams. */
  loadUpdates?: typeof fetchDesignSystemUpdates;
  loadDependents?: typeof fetchDesignSystemDependents;
  upgrade?: typeof runDesignSystemUpgrades;
  finishPublishing?: typeof finishDesignSystemPublishing;
}

export function DesignSystemUpgradesSection(props: DesignSystemUpgradesSectionProps) {
  const { workspaceContext, designSystemId, onOpenReview } = props;
  const loadUpdates = props.loadUpdates ?? fetchDesignSystemUpdates;
  const loadDependents = props.loadDependents ?? fetchDesignSystemDependents;
  const upgrade = props.upgrade ?? runDesignSystemUpgrades;
  const finishPublishing = props.finishPublishing ?? finishDesignSystemPublishing;
  const { t } = useI18n();
  const [systems, setSystems] = useState<DesignSystemDependentsResponse[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);

  const reload = useCallback(async () => {
    try {
      if (designSystemId) setSystems([await loadDependents(designSystemId, {}, workspaceContext)]);
      else setSystems((await loadUpdates(workspaceContext)).designSystems);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSystems((current) => current ?? []);
    }
  }, [designSystemId, loadDependents, loadUpdates, workspaceContext]);

  useEffect(() => { void reload(); }, [reload]);

  const mark = (ids: readonly string[], on: boolean) => setPending((current) => {
    const next = new Set(current);
    for (const id of ids) { if (on) next.add(id); else next.delete(id); }
    return next;
  });

  const run = async (dsId: string, targets: string[], mode: 'review' | 'apply', sequential = false) => {
    if (targets.length === 0) return;
    mark(targets, true);
    try {
      if (sequential) {
        setProgress({ done: 0, total: targets.length });
        for (const [index, projectId] of targets.entries()) {
          try { await upgrade(dsId, { targets: [projectId], mode }, workspaceContext); } catch { /* a failure stops nothing else; the row shows it */ }
          setProgress({ done: index + 1, total: targets.length });
        }
        setProgress(null);
      } else {
        await upgrade(dsId, { targets, mode }, workspaceContext);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      mark(targets, false);
      await reload();
    }
  };

  const cards = useMemo(() => (systems ?? []).map((response) => ({ response, rows: toUpgradeRows(response, pending) })), [systems, pending]);

  if (systems === null) return null;
  if (cards.length === 0 && !designSystemId) {
    return (
      <section className="settings-section" data-testid="design-system-upgrades" data-empty="true">
        <div className={styles.block}>
          <div className={styles.head}><div><h3 className={styles.title}>{t('dsUpgrade.title')}</h3><p className={styles.hint}>{t('dsUpgrade.empty')}</p></div></div>
        </div>
      </section>
    );
  }

  return (
    <section className="settings-section" data-testid="design-system-upgrades">
      <div className={styles.block}>
        {!designSystemId ? <div className={styles.head}><div><h3 className={styles.title}>{t('dsUpgrade.title')}</h3><p className={styles.hint}>{t('dsUpgrade.hint')}</p></div></div> : null}
        {error ? <p className={styles.note} role="alert" data-testid="design-system-upgrades-error">{t('publish.sentence.error', { message: error })}</p> : null}
        {cards.map(({ response, rows }) => {
          const latest = response.designSystem.latest?.version ?? null;
          const using = countUsing(rows);
          const applyAll = applyAllTargets(rows);
          const checkAll = checkAllTargets(rows);
          const dsId = response.designSystem.id;
          return (
            <div className={styles.card} key={dsId} data-testid={`ds-upgrade-card-${dsId}`}>
              <div className={styles.cardHead}>
                <h4 className={styles.cardTitle}>
                  {latest ? t('dsUpgrade.cardTitle', { title: response.designSystem.title, version: latest, count: using }) : t('dsUpgrade.cardTitleNoVersion', { title: response.designSystem.title, count: using })}
                </h4>
                <div className={styles.actions}>
                  {progress ? <span className={styles.progress} data-testid="ds-upgrade-progress">{t('dsUpgrade.progress', { done: progress.done, total: progress.total })}</span> : null}
                  <Button size="sm" variant="ghost" disabled={checkAll.length === 0 || pending.size > 0} onClick={() => { void run(dsId, checkAll, 'review'); }} data-testid="ds-upgrade-check-all">{t('dsUpgrade.checkAll')}</Button>
                  <Button size="sm" variant="primary" disabled={applyAll.length === 0 || pending.size > 0} onClick={() => { void run(dsId, applyAll, 'apply', true); }} data-testid="ds-upgrade-apply-all">{t('dsUpgrade.applyAll', { count: applyAll.length })}</Button>
                </div>
              </div>
              {response.pendingVersion ? (
                <div className={styles.banner} data-testid="ds-upgrade-pending">
                  <span>{t('dsUpgrade.approvedPending', { version: response.pendingVersion.version })}</span>
                  {response.pendingVersion.finishPublishing === 'available'
                    ? <Button size="sm" variant="primary" onClick={() => { void finishPublishing(dsId, { version: response.pendingVersion!.version }, workspaceContext).then(reload, (err: unknown) => setError(err instanceof Error ? err.message : String(err))); }} data-testid="ds-upgrade-finish">{t('dsPublish.finishPublishing')}</Button>
                    : <span className={styles.note}>{t('dsPublish.waitingForMaintainer')}</span>}
                </div>
              ) : null}
              {rows.length === 0 ? <p className={styles.note}>{t('dsUpgrade.noDependents')}</p> : (
                <div className={styles.table} role="table" aria-label={response.designSystem.title}>
                  <span className={styles.th} role="columnheader">{t('dsUpgrade.col.project')}</span>
                  <span className={styles.th} role="columnheader">{t('dsUpgrade.col.current')}</span>
                  <span className={styles.th} role="columnheader">{t('dsUpgrade.col.impact')}</span>
                  <span className={styles.th} role="columnheader">{t('dsUpgrade.col.status')}</span>
                  {rows.map((row) => <Row key={row.projectId} row={row} dsId={dsId} onRun={run} onOpenReview={onOpenReview} busy={pending.size > 0} />)}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function Row({ row, dsId, onRun, onOpenReview, busy }: { row: UpgradeRow; dsId: string; onRun: (dsId: string, targets: string[], mode: 'review' | 'apply') => Promise<void>; onOpenReview?: ((projectId: string, iid: number) => void) | undefined; busy: boolean }) {
  const { t } = useI18n();
  const s = row.state;
  const impact = (() => {
    switch (s.kind) {
      case 'local-copy': return t('dsUpgrade.impact.localCopy');
      case 'up-to-date': return t('dsUpgrade.impact.upToDate');
      case 'unchecked': return t('dsUpgrade.impact.unchecked');
      case 'checking': return t('dsUpgrade.impact.checking');
      case 'none': case 'published-direct': case 'in-review': case 'applying': return t('dsUpgrade.impact.none');
      case 'recipes': return t('dsUpgrade.impact.recipes', { count: s.pages });
      case 'needs-regeneration': return t('dsUpgrade.impact.needsLook', { pages: s.pages, count: s.uncovered });
      case 'failed': return t('dsUpgrade.impact.none');
      default: return '';
    }
  })();
  const status = (() => {
    switch (s.kind) {
      case 'local-copy': return <span>{t('dsUpgrade.status.connectLater')}</span>;
      case 'up-to-date': return <span>{t('dsUpgrade.status.upToDate')}</span>;
      case 'unchecked': return <Button size="sm" variant="ghost" disabled={busy} onClick={() => { void onRun(dsId, [row.projectId], 'review'); }} data-testid={`ds-upgrade-check-${row.projectId}`}>{t('dsUpgrade.check')}</Button>;
      case 'checking': return <span>{t('dsUpgrade.status.checking')}</span>;
      case 'applying': return <span>{t('dsUpgrade.status.applying')}</span>;
      case 'none': case 'recipes': return <Button size="sm" variant="primary" disabled={busy} onClick={() => { void onRun(dsId, [row.projectId], 'apply'); }} data-testid={`ds-upgrade-apply-${row.projectId}`}>{t('dsUpgrade.apply')}</Button>;
      case 'needs-regeneration': return <Button size="sm" variant="ghost" disabled title={t('dsUpgrade.regenerateLater')} data-testid={`ds-upgrade-regenerate-${row.projectId}`}>{t('dsUpgrade.regenerate')}</Button>;
      case 'published-direct': return <span>{t('dsUpgrade.status.applied')}</span>;
      case 'in-review': return onOpenReview
        ? <Button size="sm" variant="ghost" onClick={() => onOpenReview(row.projectId, s.iid)} data-testid={`ds-upgrade-review-${row.projectId}`}>{t('dsUpgrade.status.inReview', { current: s.current, required: s.required })}</Button>
        : <span>{t('dsUpgrade.status.inReview', { current: s.current, required: s.required })}</span>;
      case 'failed': return (
        <>
          <span>{t('dsUpgrade.status.failed', { code: s.code })}</span>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => { void onRun(dsId, [row.projectId], 'review'); }} data-testid={`ds-upgrade-retry-${row.projectId}`}>{t('dsUpgrade.retry')}</Button>
        </>
      );
      default: return null;
    }
  })();
  return (
    <>
      <span className={styles.project} role="cell" data-testid={`ds-upgrade-row-${row.projectId}`} data-state={s.kind}>
        {row.title}
        {row.warning ? (
          <span className={styles.warning} role="note" data-testid={`ds-upgrade-warning-${row.projectId}`} data-warning={row.warning.code}>
            {t(row.warning.code === 'version-retracted' ? 'dsUpgrade.warning.retracted' : 'dsUpgrade.warning.unavailable', { version: row.warning.version })}
          </span>
        ) : null}
      </span>
      <span className={styles.version} role="cell">{row.current}{row.target ? ` → ${row.target}` : ''}</span>
      <span className={styles.impact} role="cell" data-impact={s.kind}>{impact}</span>
      <span className={styles.status} role="cell">{status}</span>
    </>
  );
}
