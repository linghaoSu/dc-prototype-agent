// F14d §8.3 (J4) — the Publish sheet. Opens with `POST /publish/preflight`;
// the CTA label, policy sentence and mode are a pure function of the preflight
// (`publish-sheet-state.ts`). One `POST /publish` per confirm, carrying the
// preflighted `ownHead`; `HISTORY_REF_MOVED` re-preflights once. Vocabulary:
// versions / your work / team version / publish / send for review / in review.
// GitLab appears only as "Open in GitLab ↗". With a review open the sheet only
// reports its status (live from the shared `/work` read) and links to the
// review page, the one place the author updates or publishes it.

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { foldFlowSnapshotChanges, type PublishChange, type PublishPreflight, type PublishResult, type WorkspaceCollabContext } from '@open-design/contracts';
import { Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Input, Textarea } from '@open-design/components';

import { useI18n } from '../i18n';
import { ProjectGitLabRequestError, publishPreflight, publishProject } from '../providers/project-gitlab';
import { publishSheetView, withLiveReview, type PublishSheetPhase } from '../runtime/publish/publish-sheet-state';
import { renumberRequirement, RequirementsRequestError } from '../providers/requirements-doc';
import { useProjectWorkFor } from '../runtime/team-work/team-work-store';
import { currentOwnLine } from '../runtime/team-work/work-switcher';
import { formatVersionWhen } from './ProjectHistoryPanel';
import { DesignSystemVersionOption, designSystemVersionRequest, type DesignSystemVersionOptionState } from './DesignSystemVersionOption';
import { authSessionAuthorityGeneration, subscribeAuthSession } from '../runtime/auth/use-auth-session';
import { CanvasSnapshotsRow } from './CanvasSnapshotsRow';
import styles from './PublishSheet.module.css';

export interface PublishSheetProps {
  projectId: string;
  projectName: string;
  /** Team display name (group full name) or null for a personal project. */
  teamName: string | null;
  workspaceContext?: WorkspaceCollabContext | null;
  onClose: () => void;
  /** `merged` → toast; `in_review` → strip. */
  onPublished?: (result: PublishResult) => void;
  onCompare?: (from: string, to: string, path: string | null) => void;
  onPreview?: (path: string) => void;
  /** F14f — in-app review page first; "Open in GitLab ↗" stays as the second link. */
  onViewReview?: (iid: number) => void;
  /** F14g — mode `clashes`: the CTA opens the ClashResolver. */
  onResolve?: () => void;
  /**
   * F14h — set on a design system that lives in GitLab: the sheet offers
   * "publish as version <next>" so the same review carries the version
   * (one approval); merging it publishes the version.
   */
  designSystemVersion?: { latestVersion: string | null; latestTag: string | null } | null;
  /** Test seams. */
  preflight?: typeof publishPreflight;
  publish?: typeof publishProject;
}

const CHANGE_KEY: Record<PublishChange['status'], 'publish.change.new' | 'publish.change.changed' | 'publish.change.removed' | 'publish.change.renamed'> = {
  A: 'publish.change.new', M: 'publish.change.changed', D: 'publish.change.removed', R: 'publish.change.renamed',
};
const CHANGE_GLYPH: Record<PublishChange['status'], string> = { A: '+', M: '~', D: '−', R: '→' };

export function PublishSheet(props: PublishSheetProps) {
  const authorityEpoch = useSyncExternalStore(subscribeAuthSession, authSessionAuthorityGeneration, authSessionAuthorityGeneration);
  return <PublishSheetFrame key={JSON.stringify([props.projectId, props.workspaceContext ?? null, authorityEpoch])} {...props} authorityEpoch={authorityEpoch} />;
}

function PublishSheetFrame(props: PublishSheetProps & { authorityEpoch: number }) {
  const { projectId, projectName, teamName, workspaceContext, onClose, onPublished, onCompare, onPreview, onViewReview, onResolve } = props;
  const preflight = props.preflight ?? publishPreflight;
  const publish = props.publish ?? publishProject;
  const { t } = useI18n();
  const [rawPhase, setPhase] = useState<PublishSheetPhase>({ kind: 'preflight' });
  // Live review status from the shared `/work` read (re-fetched on `review-changed`).
  const liveReview = currentOwnLine(useProjectWorkFor(projectId))?.publish ?? null;
  const phase = useMemo(() => withLiveReview(rawPhase, liveReview), [rawPhase, liveReview]);
  const [title, setTitle] = useState('');
  const [note, setNote] = useState('');
  const [dsVersion, setDsVersion] = useState<DesignSystemVersionOptionState | null>(null);
  const repreflighted = useRef(false);
  const alive = useRef(true);
  const inflight = useRef(false);
  const isCurrent = useCallback(() => alive.current && props.authorityEpoch === authSessionAuthorityGeneration(), [props.authorityEpoch]);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const runPreflight = useCallback(async (retry = false) => {
    if (inflight.current || !isCurrent()) return;
    inflight.current = true;
    setPhase({ kind: 'preflight', ...(retry ? { retry: true } : {}) });
    try {
      const pre = await preflight(projectId, workspaceContext);
      if (!isCurrent()) return;
      setPhase({ kind: 'ready', preflight: pre });
    } catch (err) {
      if (!isCurrent()) return;
      const e = err instanceof ProjectGitLabRequestError ? err : null;
      setPhase({ kind: 'error', code: e?.code ?? 'GITLAB_UNAVAILABLE', message: err instanceof Error ? err.message : String(err), details: e?.details ?? null, preflight: null });
    } finally {
      inflight.current = false;
    }
  }, [preflight, projectId, workspaceContext, isCurrent]);

  useEffect(() => { void runPreflight(); }, [runPreflight]);

  const view = useMemo(() => publishSheetView(phase), [phase]);

  // State 11: HISTORY_REF_MOVED → re-preflight once, automatically.
  useEffect(() => {
    if (view.autoRepreflight && !repreflighted.current) {
      repreflighted.current = true;
      void runPreflight();
    }
  }, [view.autoRepreflight, runPreflight]);

  const onConfirm = async () => {
    if (inflight.current || !isCurrent()) return;
    if (view.ctaKey === 'teamWork.retry') { await runPreflight(true); return; }
    if (view.ctaKey === 'resolve.cta.open') { onResolve?.(); return; }
    if (view.ctaKey === 'publish.cta.renumberRequirements') {
      // REQ_ID_COLLISION: move the requester's requirement(s) to new ids on their work, then check again.
      inflight.current = true;
      const moved: string[] = [];
      try {
        for (const reqId of view.requirementCollisions) {
          const out = await renumberRequirement(projectId, reqId, workspaceContext);
          moved.push(`${out.from} → ${out.to}`);
        }
        if (!isCurrent()) return;
        // Release the guard first: the check below takes it itself.
        inflight.current = false;
        await runPreflight();
        return;
      } catch (err) {
        if (!isCurrent()) return;
        // The server's reason, plus what already moved when several collided.
        const e = err instanceof RequirementsRequestError ? err : null;
        const reason = err instanceof Error ? err.message : String(err);
        const message = moved.length > 0 ? t('publish.renumberPartial', { moved: moved.join(', '), message: reason }) : reason;
        setPhase({ kind: 'error', code: e?.code ?? 'GITLAB_UNAVAILABLE', message, details: null, preflight: phase.kind === 'error' ? phase.preflight : null });
      } finally {
        inflight.current = false;
      }
      return;
    }
    if (phase.kind !== 'ready') return;
    // The version option shows its own problem inline; an invalid version is never sent.
    if (props.designSystemVersion && dsVersion?.enabled && dsVersion.problem) return;
    const pre = phase.preflight;
    inflight.current = true;
    setPhase({ kind: 'publishing', preflight: pre });
    try {
      const versionRequest = props.designSystemVersion ? designSystemVersionRequest(dsVersion) : null;
      const result = await publish(projectId, { expectedOwnHead: pre.ownHead, ...(title.trim() ? { title: title.trim() } : {}), ...(note.trim() ? { note: note.trim() } : {}), ...(versionRequest ? { designSystemVersion: versionRequest } : {}) }, workspaceContext);
      if (!isCurrent()) return;
      setPhase({ kind: 'done', result });
      onPublished?.(result);
    } catch (err) {
      if (!isCurrent()) return;
      const e = err instanceof ProjectGitLabRequestError ? err : null;
      setPhase({ kind: 'error', code: e?.code ?? 'GITLAB_UNAVAILABLE', message: err instanceof Error ? err.message : String(err), details: e?.details ?? null, preflight: pre });
    } finally {
      inflight.current = false;
    }
  };

  const team = teamName ?? t('newProject.whereOnlyMe');
  const pre: PublishPreflight | null = phase.kind === 'ready' || phase.kind === 'publishing' ? phase.preflight : phase.kind === 'error' ? phase.preflight : null;
  const review = pre?.review ?? null;
  const done = phase.kind === 'done' ? phase.result : null;
  const webUrl = review?.webUrl ?? (done && done.kind !== 'nothing_to_publish' ? done.webUrl : null);
  const reviewIid = review?.iid ?? (done && done.kind !== 'nothing_to_publish' && done.kind !== 'merged' ? done.iid : null);

  const sentence = (() => {
    switch (view.mode) {
      case 'checking': return t('publish.sentence.checking');
      case 'clean-direct': return t('publish.sentence.direct', { team });
      case 'clean-approval': return t('publish.sentence.approval', { team, count: pre?.policy.requiredApprovals ?? 1 });
      case 'in-review': return `${t('publish.sentence.inReview', { current: review?.approvals ?? 0, required: review?.required ?? 1, when: review ? formatVersionWhen(review.updatedAt) : '' })} — ${t('publish.sentence.reviewHome')}`;
      case 'approved': {
        const sent = done && done.kind !== 'nothing_to_publish' && done.kind !== 'merged' ? done.approvals : null;
        return `${t('publish.sentence.approved', { current: review?.approvals ?? sent?.current ?? 0, required: review?.required ?? sent?.required ?? 0 })} — ${t('publish.sentence.reviewHome')}`;
      }
      case 'clashes': return view.clashes.length === 1 ? t('publish.sentence.clashes', { path: view.clashes[0] ?? '' }) : t('publish.sentence.clashesMany', { count: view.clashes.length });
      case 'requirement-collision': return t('publish.sentence.requirementCollision', { ids: view.requirementCollisions.join(', ') });
      case 'nothing': return t('publish.sentence.nothing');
      case 'merged': return t('publish.sentence.merged', { team });
      case 'sent-for-review': return done && done.kind !== 'nothing_to_publish' && done.kind !== 'merged' ? t('publish.sentence.sentForReview', { current: done.approvals.current, required: done.approvals.required }) : '';
      case 'gitlab-refused': return t('publish.sentence.refused', { message: view.gitlabMessage ?? '' });
      case 'moved': return t('publish.sentence.moved');
      default: return view.ctaKey === 'teamWork.retry'
        ? view.retryAfterSec ? t('gitlabRepository.rateLimitedWait', { seconds: view.retryAfterSec }) : t('gitlabRepository.rateLimited')
        : t('publish.sentence.error', { message: view.gitlabMessage ?? '' });
    }
  })();

  const ahead = pre?.aheadOfTeam ?? 0;
  // #9: Flow saves are versions too (B9); the sentence says how many of them there are.
  const aheadSnapshots = Math.min(ahead, pre?.aheadOfTeamCanvasSnapshots ?? 0);
  // #9: Flow snapshot files stay in what is published, listed as one folded row.
  const folded = pre ? foldFlowSnapshotChanges(pre.changes, (c) => c.path) : null;

  return (
    <Dialog onClose={onClose} ariaLabelledBy="publish-sheet-title">
      <DialogHeader>
        <DialogTitle id="publish-sheet-title">{t('publish.title', { name: projectName })}</DialogTitle>
      </DialogHeader>
      <DialogBody>
        <div className={styles.body} data-testid="publish-sheet" data-mode={view.mode}>
          {pre && view.mode !== 'nothing' && view.mode !== 'merged' && view.mode !== 'sent-for-review' ? (
            <>
              <p className={styles.lead}>{aheadSnapshots > 0 ? t('publish.aheadWithSnapshots', { count: ahead, snapshots: aheadSnapshots }) : ahead === 1 ? t('publish.aheadOne') : t('publish.ahead', { count: ahead })}</p>
              {view.showCombineNote ? <p className={styles.muted} data-testid="publish-combine-note">{t('publish.sentence.combineFirst', { count: pre.behindTeam })}</p> : null}
              <ul className={styles.changes} data-testid="publish-changes">
                {(folded?.files ?? []).map((c) => (
                  <li key={`${c.status}:${c.path}`} className={styles.change} data-status={c.status}>
                    <span className={styles.glyph} aria-hidden="true">{CHANGE_GLYPH[c.status]}</span>
                    <span className={styles.path}>{c.path}</span>
                    <span className={styles.status}>{t(CHANGE_KEY[c.status])}</span>
                    {c.kind === 'page' && c.status === 'A' && onPreview ? <Button size="sm" variant="ghost" onClick={() => onPreview(c.path)}>{t('publish.preview')}</Button> : null}
                    {c.status === 'M' && onCompare ? <Button size="sm" variant="ghost" onClick={() => onCompare(pre.mergeBase, pre.ownHead, c.path)}>{t('publish.compare')}</Button> : null}
                  </li>
                ))}
              </ul>
              {folded && folded.curation.length > 0 ? <p className={styles.muted} data-testid="publish-outline-curation">{t('outline.historyRow', { count: folded.curation.length })}</p> : null}
              <CanvasSnapshotsRow count={folded?.snapshots.length ?? 0} testId="publish-canvas-snapshots">
                {() => (
                  <ul className={styles.changes}>
                    {(folded?.snapshots ?? []).map((c) => (
                      <li key={`${c.status}:${c.path}`} className={styles.change} data-status={c.status}>
                        <span className={styles.glyph} aria-hidden="true">{CHANGE_GLYPH[c.status]}</span>
                        <span className={styles.path}>{c.path}</span>
                        <span className={styles.status}>{t(CHANGE_KEY[c.status])}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </CanvasSnapshotsRow>
            </>
          ) : null}
          {view.showForm ? (
            <div className={styles.form}>
              <label className={styles.field}>
                <span>{t('publish.titleLabel')}</span>
                <Input value={title} onChange={(e) => setTitle(e.target.value)} data-testid="publish-title" />
              </label>
              <label className={styles.field}>
                <span>{t('publish.noteLabel')} <em className={styles.muted}>({t('publish.optional')})</em></span>
                <Textarea value={note} onChange={(e) => setNote(e.target.value)} rows={3} data-testid="publish-note" />
              </label>
              {props.designSystemVersion ? (
                <DesignSystemVersionOption
                  latestVersion={props.designSystemVersion.latestVersion}
                  latestTag={props.designSystemVersion.latestTag}
                  onChange={setDsVersion}
                />
              ) : null}
            </div>
          ) : null}
          <p className={styles.sentence} data-testid="publish-sentence" role={view.mode === 'gitlab-refused' || view.mode === 'error' || view.mode === 'clashes' || view.mode === 'requirement-collision' ? 'alert' : undefined}>
            <span aria-hidden="true">{view.mode === 'clashes' || view.mode === 'requirement-collision' || view.mode === 'gitlab-refused' || view.mode === 'error' ? '⚠ ' : view.mode === 'in-review' || view.mode === 'approved' || view.mode === 'sent-for-review' ? '● ' : 'ⓘ '}</span>
            {sentence}
          </p>
          {webUrl && (view.mode === 'in-review' || view.mode === 'approved' || view.mode === 'sent-for-review' || view.mode === 'gitlab-refused') ? (
            <span className={styles.links}>
              {onViewReview && reviewIid !== null && view.mode !== 'gitlab-refused' ? <Button variant="ghost" size="sm" data-testid="publish-view-review" onClick={() => onViewReview(reviewIid)}>{t('review.viewReview')}</Button> : null}
              <a className={styles.link} href={webUrl} target="_blank" rel="noopener noreferrer" data-testid="publish-open-gitlab">{t('teamWork.openInGitLab')}</a>
            </span>
          ) : null}
        </div>
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" onClick={onClose}>{view.ctaKey ? t('publish.cancel') : t('publish.close')}</Button>
        {view.ctaKey && (view.ctaKey !== 'resolve.cta.open' || onResolve) ? <Button variant="primary" disabled={view.ctaDisabled} onClick={() => { void onConfirm(); }} data-testid={view.ctaKey === 'teamWork.retry' ? 'publish-retry' : view.ctaKey === 'resolve.cta.open' ? 'publish-resolve' : 'publish-cta'}>{t(view.ctaKey)}</Button> : null}
      </DialogFooter>
    </Dialog>
  );
}
