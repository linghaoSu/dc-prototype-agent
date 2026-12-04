// F14f §6 — J5 review page. Owns the fetch (`GET /reviews/:iid`), the
// state (pure `runtime/review/review-state.ts`), the change list and embeds ONE
// `VersionCompareView` for the selection (`runtime/review/review-changes.ts`).
// B18: the list is page-centric — each page once with its Added / Changed /
// Removed badge (a page changed only through a shared file says "via styles"),
// then one collapsed "Styles & scripts" group whose rows name the pages they
// affect, resources (fonts, images) in a subgroup, and Flow saves folded into
// one "Canvas snapshots ×N" row (#9). The list is the
// compare's selector: the first page opens without a click, ↑/↓ move between
// pages. B17: a renamed page passes its old name for the before side; a
// stylesheet/script opens as a text diff (never rendered as a page).
// Buttons render only when the matching `can*` is true (R1); every 403/409
// reloads the DTO and swaps state — never retries. `review-changed` for this
// iid (from the project SSE, relayed by the host through `liveVersion`)
// triggers a reload. Vocabulary is the product's; no ref ever renders.
// "Update from your work" is the ONE place the author re-submits an open
// review: it preflights, publishes the preflighted head and re-reads here (the
// Publish sheet only reports status and links back to this page).

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { ProjectReview, ReviewLayoutFile, ReviewLayoutPage, ReviewPageStatus, WorkspaceCollabContext } from '@open-design/contracts';
import { Button } from '@open-design/components';

import { useI18n } from '../i18n';
import {
  approveProjectReview,
  fetchProjectReview,
  mergeProjectReview,
  ProjectGitLabRequestError,
  publishPreflight,
  publishProject,
  requestChangesOnProjectReview,
  unapproveProjectReview,
} from '../providers/project-gitlab';
import { firstReviewPath, reviewCompareTarget, reviewLayout, stepReviewPage, viaHint, type ReviewViaHint } from '../runtime/review/review-changes';
import { reviewView, type ReviewActionName, type ReviewPhase } from '../runtime/review/review-state';
import { Icon } from './Icon';
import { CanvasSnapshotsRow } from './CanvasSnapshotsRow';
import { formatVersionWhen } from './ProjectHistoryPanel';
import { VersionCompareView } from './VersionCompareView';
import styles from './ReviewView.module.css';

export interface ReviewViewProps {
  projectId: string;
  iid: number;
  workspaceContext?: WorkspaceCollabContext | null;
  /** Bumped by the host on `review-changed { iid }` for this review. */
  liveVersion?: number;
  onClose: () => void;
  /** merged → "Open team version". */
  onOpenTeamVersion?: () => void;
  /** author-view → "Update from your work" re-submits the review from this page. */
  allowUpdateFromYourWork?: boolean;
  /** F14g conflicts (author) → opens the ClashResolver. */
  onResolve?: () => void;
  /** Test seams. */
  fetchReview?: typeof fetchProjectReview;
  approve?: typeof approveProjectReview;
  unapprove?: typeof unapproveProjectReview;
  requestChanges?: typeof requestChangesOnProjectReview;
  merge?: typeof mergeProjectReview;
  preflight?: typeof publishPreflight;
  publish?: typeof publishProject;
}

const BADGE: Record<ReviewPageStatus, 'review.badgeAdded' | 'review.badgeChanged' | 'review.badgeRemoved' | 'review.badgeRenamed'> = {
  A: 'review.badgeAdded', M: 'review.badgeChanged', D: 'review.badgeRemoved', R: 'review.badgeRenamed', via: 'review.badgeChanged',
};
const VIA: Record<ReviewViaHint, 'review.viaStyles' | 'review.viaScripts' | 'review.viaStylesScripts' | 'review.viaResources'> = {
  styles: 'review.viaStyles', scripts: 'review.viaScripts', 'styles-scripts': 'review.viaStylesScripts', resources: 'review.viaResources',
};

export function ReviewView(props: ReviewViewProps) {
  const { projectId, iid, workspaceContext, onClose } = props;
  const fetchReview = props.fetchReview ?? fetchProjectReview;
  const approve = props.approve ?? approveProjectReview;
  const unapprove = props.unapprove ?? unapproveProjectReview;
  const requestChanges = props.requestChanges ?? requestChangesOnProjectReview;
  const merge = props.merge ?? mergeProjectReview;
  const preflight = props.preflight ?? publishPreflight;
  const publish = props.publish ?? publishProject;
  const { t } = useI18n();
  const [updateNotice, setUpdateNotice] = useState<string | null>(null);
  const [phase, setPhase] = useState<ReviewPhase>({ kind: 'loading' });
  const [path, setPath] = useState<string | null>(null);
  const [filesOpen, setFilesOpen] = useState(false);
  const [noteOpen, setNoteOpen] = useState(false);
  const [note, setNote] = useState('');
  const seq = useRef(0);

  const load = useCallback(async (keepRefused: { code: string; message: string } | null = null) => {
    const mine = ++seq.current;
    try {
      const dto = await fetchReview(projectId, iid, workspaceContext);
      if (mine !== seq.current) return;
      setPhase({ kind: 'loaded', review: dto, busy: null, refused: keepRefused });
      // Keep the selection while it still opens something; otherwise the first page.
      setPath((p) => (p && reviewCompareTarget(dto, p) ? p : firstReviewPath(reviewLayout(dto))));
    } catch (err) {
      if (mine !== seq.current) return;
      const e = err instanceof ProjectGitLabRequestError ? err : null;
      setPhase({ kind: 'error', code: e?.code ?? 'GITLAB_UNAVAILABLE', message: err instanceof Error ? err.message : String(err) });
    }
  }, [fetchReview, projectId, iid, workspaceContext]);

  useEffect(() => { void load(); }, [load, props.liveVersion]);

  const run = async (name: ReviewActionName, call: (review: ProjectReview) => Promise<ProjectReview>) => {
    if (phase.kind !== 'loaded') return;
    const current = phase.review;
    setPhase({ kind: 'loaded', review: current, busy: name, refused: null });
    try {
      const next = await call(current);
      seq.current += 1;
      setPhase({ kind: 'loaded', review: next, busy: null, refused: null });
      // The action answered with a fresh DTO; re-read once more so a `review-changed`
      // that raced the action (another approver, a push by the author) is not missed.
      await load();
    } catch (err) {
      const e = err instanceof ProjectGitLabRequestError ? err : null;
      // R1: a 403/409 means the server's facts moved under us — reload, show why, never retry.
      // A 409 WORK_LINE_BUSY (the requester's own clone is mid-fetch) is transient: show the
      // daemon's sentence so the user knows to try again; the buttons stay as the reloaded DTO says.
      const refused = e && ((e.status === 403 && e.code === 'GITLAB_FORBIDDEN') || (e.status === 409 && e.code === 'WORK_LINE_BUSY'))
        ? { code: e.code, message: String(e.details?.gitlabMessage ?? e.message) }
        : null;
      if (e && (e.status === 403 || e.status === 409 || e.status === 404)) {
        await load(refused);
        return;
      }
      setPhase({ kind: 'error', code: e?.code ?? 'GITLAB_UNAVAILABLE', message: err instanceof Error ? err.message : String(err) });
    }
  };

  // Re-submit: what changed on the author's line since the review was sent goes into it. Nothing new →
  // a sentence and no publish (publishing an approved review would make it the team version).
  const updateFromYourWork = () => {
    setUpdateNotice(null);
    void run('update', async (current) => {
      const pre = await preflight(projectId, workspaceContext);
      if (pre.clashes.length > 0) { props.onResolve?.(); return current; }
      if (pre.aheadOfTeam === 0 || pre.ownHead === current.lineHead) { setUpdateNotice(t('review.updateUpToDate')); return current; }
      await publish(projectId, { expectedOwnHead: pre.ownHead }, workspaceContext);
      return fetchReview(projectId, iid, workspaceContext);
    });
  };

  const view = reviewView(phase);
  const review = phase.kind === 'loaded' ? phase.review : null;
  const layout = useMemo(() => (review ? reviewLayout(review) : null), [review]);
  const target = review ? reviewCompareTarget(review, path) : null;
  const listId = useId();
  const filesId = useId();
  const optionId = (p: string) => `${listId}-${encodeURIComponent(p)}`;
  const onPagesKey = (ev: KeyboardEvent<HTMLUListElement>) => {
    if (!layout || (ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp')) return;
    ev.preventDefault();
    const next = stepReviewPage(layout, path, ev.key === 'ArrowDown' ? 1 : -1);
    if (next) setPath(next);
  };

  const sentence = (() => {
    switch (view.sentenceKey) {
      case 'review.published': return review ? t('review.published', { when: review.mergedAt ? formatVersionWhen(review.mergedAt) : formatVersionWhen(review.updatedAt), name: review.author.displayName }) : '';
      case 'review.error': return t('review.error', { message: view.gitlabMessage ?? '' });
      default: return t(view.sentenceKey, view.sentenceVars as never);
    }
  })();

  const headline = (() => {
    if (!review || !view.approvals) return null;
    const parts: string[] = [];
    if (review.state === 'opened') {
      if (review.approvals.self) parts.push(t('review.youApproved'));
      parts.push(view.mode === 'ready-to-publish' ? t('review.approvalsReady', view.approvals) : t('review.approvals', view.approvals));
      if (review.approvals.approvedBy.length > 0) parts.push(t('review.approvedBy', { names: review.approvals.approvedBy.map((a) => a.displayName).join(', ') }));
      for (const a of review.approvals.approvedBy.filter((x) => x.staleApproval)) parts.push(t('review.approvedEarlierVersion', { name: a.displayName }));
      if (review.conflicts.blocked) parts.push(t('review.conflicts', { n: review.conflicts.paths.length }));
    }
    return parts.join(' · ');
  })();

  const pageRow = (page: ReviewLayoutPage) => {
    const hint = page.status === 'via' ? viaHint(page.via) : null;
    const openable = page.status !== 'D';
    return (
      <li
        key={page.path}
        id={optionId(page.path)}
        role="option"
        className={styles.page}
        data-testid={`review-page-${page.path}`}
        data-path={page.path}
        data-status={page.status}
        aria-selected={page.path === path}
        aria-disabled={openable ? undefined : true}
        onClick={openable ? () => setPath(page.path) : undefined}
      >
        <span className={styles.badge} data-status={page.status}>{t(BADGE[page.status])}</span>
        <span className={styles.path}>{page.path}</span>
        {page.renamedFrom ? <span className={styles.hint}>{t('review.renamed', { from: page.renamedFrom })}</span> : null}
        {hint ? <span className={styles.hint} data-testid={`review-page-via-${page.path}`} title={page.via.join(', ')}>{t(VIA[hint])}</span> : null}
      </li>
    );
  };

  const fileRow = (file: ReviewLayoutFile, open = filesOpen) => (
    <li key={file.path}>
      <Button
        variant="ghost"
        size="sm"
        className={styles.file}
        data-testid={`review-file-${file.path}`}
        data-selected={file.path === path ? 'true' : 'false'}
        aria-pressed={file.path === path}
        disabled={file.status === 'D'}
        tabIndex={open ? undefined : -1}
        onClick={() => setPath(file.path)}
      >
        <span className={styles.fileHead}>
          <span className={styles.badge} data-status={file.status}>{t(BADGE[file.status])}</span>
          <span className={styles.path}>{file.path}</span>
        </span>
        {file.affectsPages.length > 0 ? <span className={styles.affects}>{t('review.affects', { pages: file.affectsPages.join(', ') })}</span> : null}
      </Button>
    </li>
  );

  const filesSummary = (() => {
    if (!layout) return '';
    const { count, affectedPages } = layout.files;
    const files = count === 1 ? t('review.fileCountOne') : t('review.fileCount', { n: count });
    if (affectedPages === 0) return t('review.filesGroupNoPages', { files });
    return t('review.filesGroup', { files, pages: affectedPages === 1 ? t('review.affectsPageCountOne') : t('review.affectsPageCount', { n: affectedPages }) });
  })();

  return (
    <section className={styles.root} data-testid="review-view" data-mode={view.mode} aria-busy={view.busy ? 'true' : 'false'}>
      <header className={styles.header}>
        <div className={styles.titleRow}>
          <h2 className={styles.title} data-testid="review-title">{t('review.title', { name: review?.line.title ?? '' })} <span className={styles.arrow} aria-hidden="true">→</span> {t('review.toTeam')}</h2>
          {review?.title ? <span className={styles.subtitle}>· “{review.title}”</span> : null}
          <span className={styles.spacer} />
          {review?.pagesUrl ? <a className={styles.link} href={review.pagesUrl} target="_blank" rel="noopener noreferrer" data-testid="review-open-preview">{t('review.openPreview')}</a> : null}
          {review ? <a className={styles.link} href={review.webUrl} target="_blank" rel="noopener noreferrer" data-testid="review-open-gitlab">{t('review.openInGitLab')}</a> : null}
          <Button variant="ghost" size="icon" aria-label={t('review.close')} data-testid="review-close" onClick={onClose}><Icon name="close" size={14} /></Button>
        </div>
        <div className={styles.stateRow} role="status" data-testid="review-state" data-mode={view.mode}>
          {headline ? <span className={styles.headline}>{headline}</span> : null}
          <span className={styles.sentence}>{sentence}{view.mode === 'refused' && view.gitlabMessage ? <span className={styles.gitlabMessage}> {view.gitlabMessage}</span> : null}</span>
        </div>
      </header>

      {review && layout ? (
        <div className={styles.body}>
          <aside className={styles.changes} aria-label={t('review.pagesLabel')}>
            {layout.pages.length > 0 ? (
              <>
                <h3 className={styles.group} id={`${listId}-label`}>{t('review.pages', { n: layout.pages.length })}</h3>
                <ul
                  className={styles.list}
                  role="listbox"
                  tabIndex={0}
                  aria-labelledby={`${listId}-label`}
                  aria-activedescendant={path && layout.pages.some((p) => p.path === path) ? optionId(path) : undefined}
                  data-testid="review-pages"
                  onKeyDown={onPagesKey}
                >
                  {layout.pages.map(pageRow)}
                </ul>
              </>
            ) : null}
            {layout.files.count > 0 ? (
              <div className={styles.files} data-testid="review-files">
                <Button variant="ghost" size="sm" className={styles.filesToggle} data-testid="review-files-toggle" aria-expanded={filesOpen} aria-controls={filesId} onClick={() => setFilesOpen((v) => !v)}>
                  <Icon name={filesOpen ? 'chevron-down' : 'chevron-right'} size={12} />
                  {filesSummary}
                </Button>
                <div className={`accordion-collapsible${filesOpen ? ' open' : ''}`} id={filesId} aria-hidden={!filesOpen}>
                  <div className="accordion-collapsible-inner">
                    {layout.files.stylesAndScripts.length > 0 ? <ul className={styles.list}>{layout.files.stylesAndScripts.map((f) => fileRow(f))}</ul> : null}
                    {layout.files.resources.length > 0 ? (
                      <div data-testid="review-files-resources">
                        <h4 className={styles.subgroup}>{t('review.resources')}</h4>
                        <ul className={styles.list}>{layout.files.resources.map((f) => fileRow(f))}</ul>
                      </div>
                    ) : null}
                  </div>
                </div>
              </div>
            ) : null}
            <CanvasSnapshotsRow count={(layout.snapshots ?? []).length} testId="review-canvas-snapshots">
              {(open) => <ul className={styles.list}>{(layout.snapshots ?? []).map((f) => fileRow(f, open))}</ul>}
            </CanvasSnapshotsRow>
            {review.requestedChanges.length > 0 ? (
              <ul className={styles.notes} data-testid="review-requested-changes">
                {review.requestedChanges.map((rc, i) => <li key={`${rc.at}-${i}`}><strong>{t('review.changesRequestedBy', { name: rc.by.displayName })}</strong> · {formatVersionWhen(Date.parse(rc.at))}<br />“{rc.note}”</li>)}
              </ul>
            ) : null}
          </aside>
          <div className={styles.compare}>
            {target ? (
              <VersionCompareView key={`${target.from}:${target.to}:${target.path}`} projectId={projectId} from={target.from} to={target.to} initialPath={target.path} beforePath={target.beforePath} workspaceContext={workspaceContext} hidePathPicker />
            ) : null}
          </div>
        </div>
      ) : null}

      {review ? (
        <footer className={styles.actions}>
          {view.actions.requestChanges ? <Button variant="default" size="sm" data-testid="review-request-changes" onClick={() => setNoteOpen((v) => !v)}>{t('review.askForChanges')}</Button> : null}
          {view.actions.unapprove ? <Button variant="default" size="sm" data-testid="review-unapprove" onClick={() => void run('unapprove', () => unapprove(projectId, iid, workspaceContext))}>{t('review.withdrawApproval')}</Button> : null}
          {view.actions.approve ? <Button variant="primary-ghost" size="sm" data-testid="review-approve" onClick={() => void run('approve', (r) => approve(projectId, iid, { expectedLineHead: r.lineHead }, workspaceContext))}>{t('review.approve')}</Button> : null}
          {view.actions.merge ? <Button variant="primary" size="sm" data-testid="review-merge" onClick={() => void run('merge', (r) => merge(projectId, iid, { expectedLineHead: r.lineHead }, workspaceContext))}>{t('review.publishNow')}</Button> : null}
          {view.actions.refresh ? <Button variant="primary-ghost" size="sm" data-testid="review-refresh" onClick={() => { setPath(null); void load(); }}>{t('review.refresh')}</Button> : null}
          {view.actions.updateFromYourWork && props.allowUpdateFromYourWork ? <Button variant="primary-ghost" size="sm" data-testid="review-update-from-your-work" disabled={view.busy !== null} onClick={updateFromYourWork}>{t('review.updateFromYourWork')}</Button> : null}
          {updateNotice ? <span className={styles.sentence} role="status" data-testid="review-update-notice">{updateNotice}</span> : null}
          {view.actions.resolve && props.onResolve ? <Button variant="primary" size="sm" data-testid="review-resolve" onClick={props.onResolve}>{t('review.resolveClashes')}</Button> : null}
          {view.actions.openTeamVersion && props.onOpenTeamVersion ? <Button variant="primary-ghost" size="sm" data-testid="review-open-team-version" onClick={props.onOpenTeamVersion}>{t('review.openTeamVersion')}</Button> : null}
          {noteOpen && view.actions.requestChanges ? (
            <form className={styles.noteForm} data-testid="review-note-form" onSubmit={(ev) => { ev.preventDefault(); const text = note.trim(); if (!text) return; setNoteOpen(false); setNote(''); void run('request-changes', () => requestChanges(projectId, iid, { note: text }, workspaceContext)); }}>
              <label className={styles.noteLabel}>{t('review.askForChangesTitle')}
                <textarea className={styles.note} data-testid="review-note" rows={3} maxLength={16_000} value={note} placeholder={t('review.notePlaceholder', { name: review.author.displayName })} onChange={(ev) => setNote(ev.target.value)} />
              </label>
              <Button type="submit" variant="primary" size="sm" data-testid="review-note-send" disabled={!note.trim()}>{t('review.send')}</Button>
            </form>
          ) : null}
        </footer>
      ) : null}
    </section>
  );
}
