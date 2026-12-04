// F13e §6.3 / F14e §6 — full-width strip above the viewer. Two jobs, one
// slot: (1) the F13e read-only banner while a past version is pinned
// (byte-identical when `work` is absent — K8); (2) the F14e J3 work switcher on
// a GitLab-backed project: states A–G from `switcherState`, the dropdown of
// lines (C), presence dots, "Back to your work", "Compare with your work",
// "Copy pages from here…", and "Update from team" while the own line needs a
// combine (F14e §4.3; a line with nothing ahead follows the team by itself). Stays mounted; toggles a class so the exit
// transition plays (200 ms in / 140 ms out). No ref is ever rendered (K6).

import { useEffect, useRef, useState } from 'react';
import type { ProjectVersionSummary, ProjectWorkResponse, WorkLine, WorkPresenceMember } from '@open-design/contracts';
import { Button } from '@open-design/components';

import { useI18n } from '../i18n';
import { headlinePresence, presenceDotTone, presenceSentenceKey } from '../runtime/team-work/presence-badge';
import { canUpdateFromTeam, currentOwnLine, lineTitle, switcherState } from '../runtime/team-work/work-switcher';
import { lineReviewIid } from '../runtime/team-work/review-pill';
import { Icon } from './Icon';
import { ReviewStatusPill } from './ReviewStatusPill';
import { formatVersionWhen } from './ProjectHistoryPanel';
import styles from './ProjectVersionBanner.module.css';

export interface ProjectVersionBannerProps {
  version: ProjectVersionSummary | null;
  canRestore: boolean;
  onBackToCurrent: () => void;
  onRestore: () => void;
  /** F14e — absent/null keeps the F13e render byte for byte. */
  work?: ProjectWorkResponse | null;
  viewingLine?: WorkLine | null;
  selfMemberId?: string | null;
  onSelectLine?: (line: WorkLine | null) => void;
  onCompareWithMine?: (line: WorkLine) => void;
  onCopyPages?: (line: WorkLine) => void;
  onCompareTwoVersions?: () => void;
  onStartNewLine?: () => void;
  onPublish?: () => void;
  /** F14f — a line in review (a teammate's or your own): "View review" / the review pill open `/projects/:id/review/:iid`. */
  onOpenReview?: (iid: number) => void;
  /** F14g: `WorkLine.resolving` on the current own line → "● Resolving N clashes…" + Continue resolving. */
  onContinueResolving?: () => void;
  /** F14e §4.3: combine the team version into the own line; shown while it is ahead and behind. */
  onUpdateFromTeam?: () => void;
  updatingFromTeam?: boolean;
}

/** The files an automatic team update waits on (only paths the user can save or discard), cut after three. */
function heldFilesLabel(paths: string[]): string {
  const shown = paths.slice(0, 3).join(', ');
  return paths.length > 3 ? `${shown} +${paths.length - 3}` : shown;
}

function PresenceDots({ members, stale, title }: { members: WorkPresenceMember[]; stale: boolean; title: string }) {
  if (members.length === 0) return null;
  return (
    <span className={`${styles.dots}${stale ? ` ${styles.stale}` : ''}`} title={stale ? title : undefined} data-testid="work-presence-dots" data-stale={stale ? 'true' : 'false'}>
      {members.slice(0, 3).map((m) => (
        <span key={m.memberId} className={styles.dot} data-tone={presenceDotTone(m.mode)} title={m.displayName} aria-label={m.displayName} />
      ))}
    </span>
  );
}

export function ProjectVersionBanner(props: ProjectVersionBannerProps) {
  const { version, canRestore, onBackToCurrent, onRestore } = props;
  const work = props.work ?? null;
  const viewingLine = props.viewingLine ?? null;
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const onDoc = (ev: MouseEvent) => { if (menuRef.current && !menuRef.current.contains(ev.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open]);

  // F13e path: no work DTO → exactly the pre-F14e banner.
  if (!work) {
    const active = version !== null;
    return (
      <div className={`${styles.banner}${active ? ` ${styles.active}` : ''}`} data-testid="project-version-banner" data-active={active ? 'true' : 'false'} aria-hidden={!active}>
        <div className={styles.inner}>
          {version ? (
            <div className={styles.strip} role="status" title={t('projectHistory.bannerSendHint')}>
              <span className={styles.icon} aria-hidden="true"><Icon name="history" size={14} /></span>
              <span className={styles.text}>{t('projectHistory.viewingBanner', { when: formatVersionWhen(version.createdAt), title: version.title, who: version.actor.displayName })}</span>
              <span className={styles.actions}>
                <Button variant="default" size="sm" data-testid="project-version-banner-back" onClick={onBackToCurrent}>{t('projectHistory.backToCurrent')}</Button>
                <Button variant="primary-ghost" size="sm" data-testid="project-version-banner-restore" disabled={!canRestore} onClick={onRestore}>{t('projectHistory.restoreVersion')}</Button>
              </span>
            </div>
          ) : null}
        </div>
      </div>
    );
  }

  const state = switcherState(work, viewingLine, props.selfMemberId ?? null);
  const title = (line: WorkLine) => lineTitle(line, t as never);
  const own = currentOwnLine(work);
  const viewingOther = state.kind === 'viewing-team' || state.kind === 'viewing-teammate' || state.kind === 'viewing-published';
  // A past version pinned on the own line (F13e) still shows the F13e sentence inside the strip.
  const pinnedOwnVersion = !viewingOther && version ? version : null;
  const active = true;

  const rowFor = (line: WorkLine) => {
    const head = line.head;
    const presence = headlinePresence(line.presence, props.selfMemberId ?? null);
    const meta: string[] = [];
    if (line.kind === 'mine') {
      if (head) meta.push(t('teamWork.updatedWhen', { when: formatVersionWhen(head.createdAt) }));
      if (line.aheadOfTeam > 0) meta.push(t('teamWork.aheadOfTeam', { n: line.aheadOfTeam }));
    } else if (line.kind === 'team') {
      if (head) meta.push(t('teamWork.updatedBy', { when: formatVersionWhen(head.createdAt), name: head.actor.displayName }));
      else meta.push(t('teamWork.noVersionsYet'));
    } else {
      if (line.mergedInto && head) meta.push(t('teamWork.publishedOn', { when: formatVersionWhen(head.createdAt) }));
      else if (head) meta.push(t('teamWork.updatedWhen', { when: formatVersionWhen(head.createdAt) }));
      if (line.publish) meta.push(t('teamWork.inReview', { current: line.publish.approvals, required: line.publish.required }));
    }
    if (presence && presence.mode !== 'viewing') meta.push(t(presenceSentenceKey(presence.mode), { name: presence.displayName }));
    const reviewIid = lineReviewIid(line);
    const row = (
      <button
        key={line.ref}
        type="button"
        role="menuitemradio"
        aria-checked={viewingLine ? viewingLine.ref === line.ref : line.isCurrent}
        className={styles.menuItem}
        data-testid={`work-line-${line.kind}`}
        data-line-kind={line.kind}
        onClick={() => { setOpen(false); props.onSelectLine?.(line.kind === 'mine' && line.isCurrent ? null : line); }}
      >
        <span className={styles.menuTitle}>{title(line)}{line.kind === 'mine' && line.isCurrent ? ' ✓' : ''}{line.mergedInto && line.kind === 'teammate' ? ` · ${t('teamWork.published')} ✓` : ''}</span>
        <span className={styles.menuMeta}>{meta.join(' · ')}</span>
        <PresenceDots members={line.presence} stale={work.presenceStale} title={t('teamWork.presenceStale')} />
      </button>
    );
    if (reviewIid === null || !props.onOpenReview) return row;
    return (
      <div key={line.ref} className={styles.menuRow}>
        {row}
        <button type="button" role="menuitem" className={styles.menuRowAction} data-testid={`work-line-review-${line.kind}`} onClick={() => { setOpen(false); props.onOpenReview?.(reviewIid); }}>{t('teamWork.viewReview')}</button>
      </div>
    );
  };
  const viewingReviewIid = viewingLine && viewingLine.kind === 'teammate' && !viewingLine.mergedInto && viewingLine.publish && viewingLine.publish.state !== 'published' ? viewingLine.publish.iid : null;

  let sentence = '';
  let dotMembers: WorkPresenceMember[] = [];
  if (state.kind === 'viewing-team') {
    const head = state.line.head;
    sentence = [t('teamWork.viewingTeam'), head ? t('teamWork.updatedBy', { when: formatVersionWhen(head.createdAt), name: head.actor.displayName }) : t('teamWork.noVersionsYet'), t('teamWork.readOnly')].join(' · ');
    dotMembers = state.line.presence;
  } else if (state.kind === 'viewing-teammate') {
    const head = state.line.head;
    const parts = [t('teamWork.viewingLine', { name: state.line.owner?.displayName ?? '' }), head ? t('teamWork.updatedWhen', { when: formatVersionWhen(head.createdAt) }) : t('teamWork.noVersionsYet')];
    if (state.activeEditor) parts.push(t(presenceSentenceKey(state.activeEditor.mode), { name: state.activeEditor.displayName }));
    parts.push(t('teamWork.readOnly'));
    sentence = parts.join(' · ');
    dotMembers = state.line.presence;
  } else if (state.kind === 'viewing-published') {
    const head = state.line.head;
    sentence = [t('teamWork.viewingLine', { name: state.line.owner?.displayName ?? '' }), head ? t('teamWork.publishedOn', { when: formatVersionWhen(head.createdAt) }) : t('teamWork.published'), t('teamWork.readOnly')].join(' · ');
    dotMembers = state.line.presence;
  } else if (pinnedOwnVersion) {
    sentence = t('projectHistory.viewingBanner', { when: formatVersionWhen(pinnedOwnVersion.createdAt), title: pinnedOwnVersion.title, who: pinnedOwnVersion.actor.displayName });
  } else if (state.kind === 'own-in-sync') {
    sentence = t('teamWork.inSync');
    dotMembers = state.line.presence;
  } else if (state.kind === 'own-diverged') {
    // §4.3: an automatic update held back says why (it moves by itself once that clears).
    const hold = state.ahead === 0 && state.behind > 0 ? state.line.autoUpdate ?? null : null;
    const holdSentence = hold?.reason === 'run' ? t('teamWork.autoUpdateWaitsForRun') : hold?.reason === 'unsaved' ? t('teamWork.autoUpdateWaitsForSaveFiles', { files: heldFilesLabel(hold.paths) }) : null;
    sentence = [state.ahead > 0 ? t('teamWork.aheadOfTeam', { n: state.ahead }) : null, state.behind > 0 ? t('teamWork.teamMoved', { n: state.behind }) : null, holdSentence].filter(Boolean).join(' · ');
    dotMembers = state.line.presence;
  }
  // F14g: a live clash resolution on the current own line shows up in the strip only while it lasts.
  const resolving = !viewingOther && !pinnedOwnVersion && own?.resolving ? own.resolving : null;
  if (resolving) sentence = `${t('resolve.strip', { n: resolving.clashes })}${sentence ? ` · ${sentence}` : ''}`;

  return (
    <div className={`${styles.banner} ${styles.active}${viewingOther || pinnedOwnVersion ? ` ${styles.readOnly}` : ''}`} data-testid="project-version-banner" data-active={active ? 'true' : 'false'} data-switcher-state={state.kind} aria-hidden={false}>
      <div className={styles.inner}>
        <div className={styles.strip} role="status" title={viewingOther || pinnedOwnVersion ? t('projectHistory.bannerSendHint') : undefined}>
          <div className={styles.switcher} ref={menuRef}>
            <Button variant="default" size="sm" data-testid="work-switcher-trigger" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
              {viewingLine ? title(viewingLine) : own ? title(own) : t('teamWork.yourWork')} ▾
            </Button>
            {open ? (
              <div className={styles.menu} role="menu" data-testid="work-switcher-menu">
                {work.mine.map(rowFor)}
                {rowFor(work.team)}
                {work.teammates.length > 0 ? <div className={styles.menuSection}>{t('teamWork.teammates')}</div> : null}
                {work.teammates.map(rowFor)}
                <div className={styles.menuDivider} />
                {props.onCompareTwoVersions ? <button type="button" role="menuitem" className={styles.menuAction} onClick={() => { setOpen(false); props.onCompareTwoVersions?.(); }}>{t('teamWork.compareTwoVersions')}</button> : null}
                {props.onStartNewLine ? <button type="button" role="menuitem" className={styles.menuAction} onClick={() => { setOpen(false); props.onStartNewLine?.(); }}>{t('teamWork.startNewLine')}</button> : null}
              </div>
            ) : null}
          </div>
          <span className={styles.icon} aria-hidden="true"><Icon name={viewingOther || pinnedOwnVersion ? 'history' : 'check'} size={14} /></span>
          <span className={styles.text} data-testid="work-switcher-sentence">{sentence}</span>
          <PresenceDots members={dotMembers} stale={work.presenceStale} title={t('teamWork.presenceStale')} />
          {!pinnedOwnVersion ? <ReviewStatusPill work={work} viewingLine={viewingLine} onOpenReview={props.onOpenReview} /> : null}
          <span className={styles.actions}>
            {viewingOther ? (
              <>
                <Button variant="default" size="sm" data-testid="work-back-to-mine" onClick={() => { props.onSelectLine?.(null); onBackToCurrent(); }}>{t('teamWork.backToYourWork')}</Button>
                {own?.head && viewingLine?.head && props.onCompareWithMine ? <Button variant="ghost" size="sm" data-testid="work-compare-mine" onClick={() => props.onCompareWithMine?.(viewingLine)}>{t('teamWork.compareWithYourWork')}</Button> : null}
                {viewingLine?.head && props.onCopyPages ? <Button variant="primary-ghost" size="sm" data-testid="work-copy-pages" onClick={() => props.onCopyPages?.(viewingLine)}>{t('teamWork.copyPagesFromHere')}</Button> : null}
                {viewingReviewIid !== null && props.onOpenReview ? <Button variant="primary-ghost" size="sm" data-testid="work-view-review" onClick={() => props.onOpenReview?.(viewingReviewIid)}>{t('teamWork.viewReview')}</Button> : null}
              </>
            ) : pinnedOwnVersion ? (
              <>
                <Button variant="default" size="sm" data-testid="project-version-banner-back" onClick={onBackToCurrent}>{t('projectHistory.backToCurrent')}</Button>
                <Button variant="primary-ghost" size="sm" data-testid="project-version-banner-restore" disabled={!canRestore} onClick={onRestore}>{t('projectHistory.restoreVersion')}</Button>
              </>
            ) : (
              <>
                {props.onUpdateFromTeam && !pinnedOwnVersion && canUpdateFromTeam(work, viewingLine) ? <Button variant="primary-ghost" size="sm" data-testid="work-update-from-team" disabled={props.updatingFromTeam === true} onClick={props.onUpdateFromTeam}>{props.updatingFromTeam ? t('teamWork.updatingFromTeam') : t('teamWork.updateFromTeam')}</Button> : null}
                {resolving && props.onContinueResolving ? <Button variant="primary-ghost" size="sm" data-testid="work-continue-resolving" onClick={props.onContinueResolving}>{t('resolve.continueResolving')}</Button> : null}
                {props.onPublish ? <Button variant="primary-ghost" size="sm" data-testid="work-publish" onClick={props.onPublish}>{t('teamWork.publishToTeam')}</Button> : null}
                {own?.pagesUrl ? <a className={styles.link} href={own.pagesUrl} target="_blank" rel="noopener noreferrer" data-testid="work-open-pages">{t('teamWork.openPublishedPreview')}</a> : null}
              </>
            )}
          </span>
        </div>
      </div>
    </div>
  );
}
