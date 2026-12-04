// F13e §6.2 — the project History panel: a day-grouped, keyboard-navigable
// timeline of versions on the left and the selected version's detail on the
// right. Speaks of versions, runs, restores, compares — never of the
// repository underneath. Live updates arrive through `history-changed`.
// B17: on a team project a line picker (team version / your work / each
// teammate, from the host's `/work` read) lists that line's history read-only
// (`?ref=`); A/B marks survive a line switch, so two lines can be compared.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, MouseEvent } from 'react';
import { foldCanvasSnapshotVersions, foldFlowSnapshotChanges, isCanvasSnapshotVersion } from '@open-design/contracts';
import type {
  ProjectHistoryAvailability,
  ProjectHistoryResponse,
  ProjectVersionDetail,
  ProjectVersionSummary,
  ProjectWorkResponse,
  WorkspaceCollabContext,
} from '@open-design/contracts';
import { Button, VisuallyHidden } from '@open-design/components';

import { useI18n } from '../i18n';
import {
  fetchProjectHistory,
  fetchProjectVersionDetail,
  setProjectHistoryEnabled,
} from '../providers/project-history';
import { groupVersionsByDay, isSubStep, mergeVersionPages, pagesLabel } from '../runtime/history/timeline-grouping';
import { canRestore } from '../runtime/history/restore-eligibility';
import { lineTitle } from '../runtime/team-work/work-switcher';
import { Icon } from './Icon';
import styles from './ProjectHistoryPanel.module.css';
import { copyToClipboard } from '../lib/copy-to-clipboard';
import { CanvasSnapshotsRow } from './CanvasSnapshotsRow';

export interface ProjectHistoryPanelProps {
  projectId: string;
  workspaceContext?: WorkspaceCollabContext | null;
  viewerOnly?: boolean;
  runActive?: boolean;
  /** The version currently pinned in the viewer, if any. */
  viewingVersionId?: string | null;
  /** Bumped by the parent when a `history-changed` event arrives. */
  liveVersion?: { versionId: string; at: number } | null;
  onClose: () => void;
  onPreviewVersion: (version: ProjectVersionSummary) => void;
  /** Reports the listed HEAD (`current`) so the host can CAS its restores. */
  onCurrentVersion?: (versionId: string | null) => void;
  onOpenFileAtVersion: (version: ProjectVersionSummary, path: string) => void;
  onCompare: (from: string, to: string, initialPath?: string | null) => void;
  onRestoreProject: (version: ProjectVersionSummary) => void;
  onRestorePage: (version: ProjectVersionSummary, path: string) => void;
  /** F14d J2: shown when `availability.remote.branch` is set (the requester's own work line). */
  onPublishToTeam?: () => void;
  /** B17: the host's `/work` read — when present, a line picker lists each line's history. */
  work?: ProjectWorkResponse | null;
  /** B17: the line to open on (a pinned teammate line / the team version); null = your own work. */
  initialLineRef?: string | null;
  /** Test seam. */
  fetchHistory?: typeof fetchProjectHistory;
  fetchDetail?: typeof fetchProjectVersionDetail;
  now?: () => number;
}

const KIND_KEY = {
  run: 'projectHistory.kind.run',
  edit: 'projectHistory.kind.edit',
  revert: 'projectHistory.kind.restore',
  restore: 'projectHistory.kind.restore',
  chore: 'projectHistory.kind.chore',
  import: 'projectHistory.kind.import',
} as const;

function formatTime(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function formatVersionWhen(ms: number): string {
  return new Date(ms).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function ProjectHistoryPanel(props: ProjectHistoryPanelProps) {
  const {
    projectId, workspaceContext, viewerOnly = false, runActive = false, viewingVersionId = null, liveVersion = null,
    onClose, onPreviewVersion, onOpenFileAtVersion, onCompare, onRestoreProject, onRestorePage, onCurrentVersion, onPublishToTeam,
    work = null, initialLineRef = null,
  } = props;
  const fetchHistory = props.fetchHistory ?? fetchProjectHistory;
  const fetchDetail = props.fetchDetail ?? fetchProjectVersionDetail;
  const now = props.now ?? Date.now;
  const { t } = useI18n();

  const [availability, setAvailability] = useState<ProjectHistoryAvailability | null>(null);
  const [versions, setVersions] = useState<ProjectVersionSummary[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ProjectVersionDetail | null>(null);
  const [query, setQuery] = useState('');
  const [markA, setMarkA] = useState<string | null>(null);
  const [markB, setMarkB] = useState<string | null>(null);
  const [promptOpen, setPromptOpen] = useState(false);
  // B17: the line listed; null = the requester's own line (the route's default).
  const [lineRef, setLineRef] = useState<string | null>(initialLineRef);
  const lines = useMemo(() => (work ? [work.team, ...work.mine, ...work.teammates] : []), [work]);
  const ownLineRef = work?.mine.find((l) => l.isCurrent)?.ref ?? work?.mine[0]?.ref ?? null;
  const listRef = useRef<HTMLUListElement | null>(null);

  const load = useCallback(async (cursor: string | null) => {
    setLoading(true);
    setError(null);
    try {
      const response: ProjectHistoryResponse = await fetchHistory(projectId, { cursor, limit: 50, ...(lineRef ? { ref: lineRef } : {}) }, workspaceContext);
      setAvailability(response);
      // Restores CAS against the requester's own line; another line's head is never reported as current.
      if (!cursor && !lineRef) onCurrentVersion?.(response.current ?? null);
      setVersions((prev) => (cursor ? mergeVersionPages(prev, response.versions) : response.versions));
      setNextCursor(response.nextCursor);
      // #9: open on the newest real version, not on a folded canvas snapshot.
      if (!cursor && response.versions.length > 0) setSelectedId((prev) => prev ?? (response.versions.find((v) => !isCanvasSnapshotVersion(v)) ?? response.versions[0]!).versionId);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('projectHistory.loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [fetchHistory, projectId, workspaceContext, t, onCurrentVersion, lineRef]);

  const onPickLine = (ref: string) => {
    setLineRef(ref === ownLineRef ? null : ref);
    setVersions([]);
    setNextCursor(null);
    setSelectedId(null);
    setDetail(null);
  };

  useEffect(() => { void load(null); }, [load]);
  // Live: a new version → re-read the first page (thin event, one authority).
  useEffect(() => { if (liveVersion) void load(null); }, [liveVersion, load]);

  useEffect(() => {
    if (!selectedId) { setDetail(null); return; }
    let cancelled = false;
    fetchDetail(projectId, selectedId, workspaceContext)
      .then((d) => { if (!cancelled) setDetail(d); })
      .catch(() => { if (!cancelled) setDetail(null); });
    return () => { cancelled = true; };
  }, [fetchDetail, projectId, selectedId, workspaceContext]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return versions;
    return versions.filter((v) => v.title.toLowerCase().includes(q) || v.actor.displayName.toLowerCase().includes(q) || v.files.pages.some((p) => p.toLowerCase().includes(q)));
  }, [versions, query]);
  const groups = useMemo(() => groupVersionsByDay(filtered, now()).map((g) => ({ ...g, rows: foldCanvasSnapshotVersions(g.versions) })), [filtered, now]);
  // #9: each day's Flow saves fold into one row; ↑/↓ walk only what is shown.
  const [openSnapshots, setOpenSnapshots] = useState<ReadonlySet<string>>(new Set());
  const flat = useMemo(() => groups.flatMap((g) => g.rows.flatMap((row) => row.type === 'version' ? [row.version] : openSnapshots.has(row.key) ? row.versions : [])), [groups, openSnapshots]);
  const selected = flat.find((v) => v.versionId === selectedId) ?? versions.find((v) => v.versionId === selectedId) ?? null;

  const onRowClick = (v: ProjectVersionSummary, ev: MouseEvent) => {
    if (ev.shiftKey) {
      if (!markA || (markA && markB)) { setMarkA(v.versionId); setMarkB(null); }
      else if (markA !== v.versionId) setMarkB(v.versionId);
      return;
    }
    setSelectedId(v.versionId);
  };

  const onKeyDown = (ev: KeyboardEvent<HTMLUListElement>) => {
    if (flat.length === 0) return;
    const idx = Math.max(0, flat.findIndex((v) => v.versionId === selectedId));
    if (ev.key === 'ArrowDown') { ev.preventDefault(); setSelectedId(flat[Math.min(flat.length - 1, idx + 1)]!.versionId); }
    else if (ev.key === 'ArrowUp') { ev.preventDefault(); setSelectedId(flat[Math.max(0, idx - 1)]!.versionId); }
    else if (ev.key === 'Enter' && selected) { ev.preventDefault(); onPreviewVersion(selected); }
    else if (ev.key === 'Escape') { ev.preventDefault(); onClose(); }
  };

  const detailFiles = foldFlowSnapshotChanges(detail?.files ?? [], (f) => f.path);
  const restoreAllowed = canRestore({ availability, version: selected, viewerOnly, runActive });
  // Another line is browsed read-only (F14e K1); the imported-folder sentence is only for imported folders.
  const readOnly = (availability?.available === true && availability.readOnly) || lineRef !== null;

  const versionRow = (v: ProjectVersionSummary, previous: ProjectVersionSummary | undefined) => {
    const pages = pagesLabel(v.files);
    const ab = v.versionId === markA ? 'A' : v.versionId === markB ? 'B' : null;
    return (
      <li
        key={v.versionId}
        role="option"
        aria-selected={v.versionId === selectedId}
        className={`${styles.row}${isSubStep(v, previous) ? ` ${styles.subStep}` : ''}`}
        data-testid="project-history-row"
        data-kind={v.kind}
        onClick={(ev) => onRowClick(v, ev)}
        onDoubleClick={() => onPreviewVersion(v)}
      >
        <span className={styles.dot} data-kind={v.kind} aria-hidden="true" />
        <span className={styles.time}>{formatTime(v.createdAt)}</span>
        <span className={styles.main}>
          <span className={styles.title}>{v.kind === 'revert' || v.kind === 'restore' ? `${t('projectHistory.kind.restore')} · ${v.title}` : v.title}</span>
          <span className={styles.meta}>
            <span>{v.actor.displayName}</span>
            {v.run?.agentId ? <span>· {v.run.agentId}</span> : null}
            {pages.shown.length > 0 ? <span>· {pages.shown.join(', ')}{pages.more > 0 ? ` +${pages.more}` : ''}</span> : null}
          </span>
        </span>
        <span className={styles.badges}>
          <span className={styles.chip}>{t(KIND_KEY[v.kind])}</span>
          {v.mergedInto ? <span className={styles.chip} data-testid="history-published-tag">{t('teamWork.published')}</span> : null}
          {v.isCurrent ? <span className={styles.chip} data-tone="current">{t('projectHistory.current')}</span> : null}
          {ab ? <span className={styles.chip} data-tone="ab">{ab}</span> : null}
          {v.contended ? <span className={styles.chip} data-tone="warn">{t('projectHistory.sharedWithRun')}</span> : null}
          {v.skipped.length > 0 ? <span className={styles.chip} data-tone="warn">{t('projectHistory.largeFileSkipped', { count: v.skipped.length })}</span> : null}
        </span>
      </li>
    );
  };

  let body: JSX.Element;
  if (availability && !availability.available) {
    const reason = availability.reason;
    body = (
      <p className={styles.notice} role="status">
        {reason === 'git-missing' ? t('projectHistory.unavailable')
          : reason === 'quota' ? t('projectHistory.quota')
            : reason === 'repo-invalid' ? t('projectHistory.repoInvalid')
            : reason === 'mirror' ? t('projectHistory.mirror')
              : t('projectHistory.readOnlyImported')}
        {reason === 'not-enabled' && !viewerOnly ? (
          <>
            {' '}
            <Button variant="subtle" size="sm" onClick={() => { void setProjectHistoryEnabled(projectId, true, workspaceContext).then(() => load(null)).catch((err) => setError(err instanceof Error ? err.message : String(err))); }}>
              {t('projectHistory.enableForFolder')}
            </Button>
          </>
        ) : null}
      </p>
    );
  } else if (error) {
    body = <p className={`${styles.notice} ${styles.error}`} role="alert">{error}</p>;
  } else if (!loading && versions.length === 0) {
    body = <p className={`${styles.notice} ${styles.empty}`} role="status">{t('projectHistory.emptyState')}</p>;
  } else {
    body = (
      <div className={styles.columns}>
        <div className={styles.timeline}>
          {readOnly && !lineRef ? <p className={styles.notice}>{t('projectHistory.readOnlyImported')}</p> : null}
          <ul ref={listRef} className={styles.list} role="listbox" aria-label={t('projectHistory.title')} tabIndex={0} onKeyDown={onKeyDown}>
            {groups.map((group) => (
              <li key={group.key} role="presentation">
                <div className={styles.dayHeader}>
                  {group.bucket === 'today' ? t('projectHistory.today') : group.bucket === 'yesterday' ? t('projectHistory.yesterday') : new Date(group.dayStart).toLocaleDateString()}
                </div>
                <ul className={styles.list} role="group">
                  {group.rows.map((row) => row.type === 'version'
                    ? versionRow(row.version, group.versions[group.versions.indexOf(row.version) - 1])
                    : (
                      <li key={row.key} role="presentation">
                        <CanvasSnapshotsRow count={row.versions.length} testId={row.fold === 'outline' ? 'history-outline-curation' : 'history-canvas-snapshots'} open={openSnapshots.has(row.key)}
                          {...(row.fold === 'outline' ? { label: t('outline.historyRow', { count: row.versions.length }) } : {})}
                          onOpenChange={(open) => setOpenSnapshots((prev) => { const next = new Set(prev); if (open) next.add(row.key); else next.delete(row.key); return next; })}>
                          {(open) => open ? <ul className={styles.list} role="group">{row.versions.map((v, j) => versionRow(v, row.versions[j - 1]))}</ul> : null}
                        </CanvasSnapshotsRow>
                      </li>
                    ))}
                </ul>
              </li>
            ))}
          </ul>
          {nextCursor ? (
            <div className={styles.more}>
              <Button variant="ghost" size="sm" disabled={loading} onClick={() => void load(nextCursor)}>{t('projectHistory.showEarlier')}</Button>
            </div>
          ) : null}
        </div>
        <div className={styles.detail} data-testid="project-history-detail">
          {selected ? (
            <>
              <h4>{selected.title}</h4>
              <p className={styles.muted}>
                {t(KIND_KEY[selected.kind])}
                {selected.run?.agentId ? ` · ${selected.run.agentId}${selected.run.model ? ` / ${selected.run.model}` : ''}` : ''}
                <br />
                {formatVersionWhen(selected.createdAt)} · {t('projectHistory.byActor', { who: selected.actor.displayName })}
                {selected.designSystem ? <><br />{t('projectHistory.designSystem')}: {selected.designSystem.id} {selected.designSystem.version}</> : null}
              </p>
              {detail?.prompt ? (
                <div>
                  <Button variant="ghost" size="sm" aria-expanded={promptOpen} onClick={() => setPromptOpen((o) => !o)}>▸ {t('projectHistory.prompt')}</Button>
                  {' '}
                  <Button variant="ghost" size="sm" onClick={() => { void copyToClipboard(detail.prompt ?? ''); }}>{t('projectHistory.copyPrompt')}</Button>
                  {promptOpen ? <pre className={styles.prompt}>{detail.prompt}</pre> : null}
                </div>
              ) : null}
              <div>
                <div className={styles.muted}>{t('projectHistory.changedPages')}</div>
                <ul className={styles.files}>
                  {detailFiles.files.map((f) => (
                    <li key={`${f.status}:${f.path}`} className={styles.fileRow}>
                      <span className={styles.fileStatus}>{t(`projectHistory.status.${f.status}` as const)}</span>
                      <span className={styles.filePath}>{f.path}</span>
                      <span className={styles.fileActions}>
                        {f.status !== 'deleted' ? <Button variant="ghost" size="sm" onClick={() => onOpenFileAtVersion(selected, f.path)}>{t('projectHistory.openAtVersion')}</Button> : null}
                        {/* B17: pages compare rendered; any other file opens a text diff in the same view. */}
                        {f.status !== 'deleted' ? <Button variant="ghost" size="sm" onClick={() => onCompare(selected.versionId, 'working', f.path)}>{t('projectHistory.compareTitle')}</Button> : null}
                      </span>
                    </li>
                  ))}
                </ul>
                {detailFiles.curation.length > 0 ? <p className={styles.muted} data-testid="history-detail-outline-curation">{t('outline.historyRow', { count: detailFiles.curation.length })}</p> : null}
                <CanvasSnapshotsRow count={detailFiles.snapshots.length} testId="history-detail-canvas-snapshots">
                  {() => <ul className={styles.files}>{detailFiles.snapshots.map((f) => (
                    <li key={`${f.status}:${f.path}`} className={styles.fileRow}>
                      <span className={styles.fileStatus}>{t(`projectHistory.status.${f.status}` as const)}</span>
                      <span className={styles.filePath}>{f.path}</span>
                    </li>
                  ))}</ul>}
                </CanvasSnapshotsRow>
              </div>
              <div className={styles.actions}>
                <Button variant="default" size="sm" data-testid="project-history-preview" onClick={() => onPreviewVersion(selected)}>{t('projectHistory.preview')}</Button>
                {markA && markB ? <Button variant="default" size="sm" data-testid="project-history-compare-ab" onClick={() => onCompare(markA, markB, null)}>{t('projectHistory.compareSelected')}</Button> : null}
                {!selected.isCurrent ? <Button variant="ghost" size="sm" onClick={() => onCompare(selected.versionId, 'working', null)}>{t('projectHistory.compareWithCurrent')}</Button> : null}
                {!readOnly && !viewerOnly ? (
                  <Button variant="primary-ghost" size="sm" data-testid="project-history-restore" disabled={!restoreAllowed} title={runActive ? t('projectHistory.restoreBlockedRunning') : undefined} onClick={() => onRestoreProject(selected)}>
                    {t('projectHistory.restoreProject')}
                  </Button>
                ) : null}
                {!readOnly && !viewerOnly && detail?.files.some((f) => f.kind === 'html' && f.status !== 'deleted') && !selected.isCurrent ? (
                  <Button variant="ghost" size="sm" disabled={!restoreAllowed} onClick={() => onRestorePage(selected, detail!.files.find((f) => f.kind === 'html' && f.status !== 'deleted')!.path)}>
                    {t('projectHistory.restorePage')}
                  </Button>
                ) : null}
              </div>
            </>
          ) : <p className={styles.muted}>{t('projectHistory.emptyState')}</p>}
        </div>
      </div>
    );
  }

  // #9: the main count is real versions; Flow saves are named beside it, as in the list.
  const snapshotCount = versions.filter(isCanvasSnapshotVersion).length;
  const versionCount = versions.length - snapshotCount;
  const snapshotSuffix = snapshotCount > 0 ? ` · ${t('canvasSnapshots.row', { count: snapshotCount })}` : '';
  // F14d: `remote.branch` is the requester's own work line → header reads "Your work" and offers Publish.
  const ownLine = Boolean(availability && availability.available && availability.remote?.branch) && !lineRef;

  return (
    <section id="project-history-panel" className={styles.panel} aria-label={t('projectHistory.title')} data-testid="project-history-panel">
      <div className={styles.header}>
        {ownLine ? (
          <h3 data-testid="history-own-work-header">{t('teamWork.historyHeader', { count: versionCount })}{snapshotSuffix}</h3>
        ) : (
          <h3 data-testid="history-header">{t('projectHistory.title')}{versions.length > 0 ? ` · ${t('projectHistory.count', { count: versionCount })}${snapshotSuffix}` : ''}</h3>
        )}
        <VisuallyHidden><span role="status" aria-live="polite" data-testid="history-count-live">{t('projectHistory.count', { count: versionCount })}{snapshotSuffix}</span></VisuallyHidden>
        <div className={styles.headerActions}>
          {ownLine && onPublishToTeam ? <Button variant="primary" size="sm" onClick={onPublishToTeam} data-testid="history-publish-to-team">{t('teamWork.publishToTeam')}</Button> : null}
          {lines.length > 0 ? (
            <select className={styles.search} data-testid="project-history-line" aria-label={t('projectHistory.lineLabel')} value={lineRef ?? ownLineRef ?? ''} onChange={(ev) => onPickLine(ev.target.value)}>
              {lines.map((l) => <option key={l.ref} value={l.ref}>{lineTitle(l, t as never)}</option>)}
            </select>
          ) : null}
          <input className={styles.search} type="search" value={query} placeholder={t('projectHistory.search')} aria-label={t('projectHistory.search')} onChange={(ev) => setQuery(ev.target.value)} />
          <Button variant="ghost" size="icon" aria-label={t('projectHistory.refresh')} title={t('projectHistory.refresh')} disabled={loading} onClick={() => void load(null)}><Icon name="refresh" size={16} /></Button>
          <Button variant="ghost" size="icon" aria-label={t('projectHistory.close')} title={t('projectHistory.close')} onClick={onClose}><Icon name="close" size={16} /></Button>
        </div>
      </div>
      {viewingVersionId ? <p className={styles.muted}>{t('projectHistory.bannerSendHint')}</p> : null}
      {body}
    </section>
  );
}
