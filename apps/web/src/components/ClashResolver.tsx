// F14g §8 — J6 by state. Owns the session (`POST /resolve` → picks → combine →
// accept → discard), the pure view (`runtime/resolve/resolve-state.ts`) and
// the row list. Only the expanded row mounts iframes (ONE `VersionCompareView`,
// `embedded`); S3 adds the Combined pane through `extraPane`. Every id the UI
// holds (heads, blobs, staging) is an opaque token fed back to the daemon and
// never rendered. Vocabulary: clash / your work / team version / Keep yours /
// Take team's / Combine with the agent / Accept resolution.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ResolutionClash, ResolutionSession, ResolveAcceptResult, WorkspaceCollabContext } from '@open-design/contracts';
import { Button, Textarea } from '@open-design/components';

import { useI18n } from '../i18n';
import { fetchProjectVersionFile } from '../providers/project-history';
import {
  acceptResolve,
  combineResolve,
  discardResolve,
  fetchResolve,
  openResolve,
  pickResolve,
  ProjectGitLabRequestError,
} from '../providers/project-gitlab';
import { isResolved, pickOf, resolveView, rowLabels, sideLabels, summaryLabelKey, unresolvedReasonKey, type ResolvePhase } from '../runtime/resolve/resolve-state';
import { Icon } from './Icon';
import { formatVersionWhen } from './ProjectHistoryPanel';
import { VersionCompareView } from './VersionCompareView';
import styles from './ClashResolver.module.css';

export interface ClashResolverProps {
  projectId: string;
  projectName: string;
  workspaceContext?: WorkspaceCollabContext | null;
  /** Bumped by the host on `resolve-changed` for this project. */
  liveVersion?: number;
  onClose: () => void;
  /** Accepted → the host reopens the PublishSheet (which re-preflights clean). */
  onAccepted?: (result: ResolveAcceptResult) => void;
  /** S2 "Open in chat ↗". */
  onOpenConversation?: (conversationId: string) => void;
  /** S2 "Cancel combining" → `POST /api/runs/:id/cancel` (host-owned). */
  onCancelRun?: (runId: string) => Promise<void>;
  /** Test seams. */
  open?: typeof openResolve;
  fetchSession?: typeof fetchResolve;
  pick?: typeof pickResolve;
  combine?: typeof combineResolve;
  accept?: typeof acceptResolve;
  discard?: typeof discardResolve;
  fetchVersionFile?: typeof fetchProjectVersionFile;
}

function bytesLabel(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function ClashResolver(props: ClashResolverProps) {
  const { projectId, projectName, workspaceContext, onClose } = props;
  const open = props.open ?? openResolve;
  const fetchSession = props.fetchSession ?? fetchResolve;
  const pick = props.pick ?? pickResolve;
  const combine = props.combine ?? combineResolve;
  const accept = props.accept ?? acceptResolve;
  const discard = props.discard ?? discardResolve;
  const fetchVersionFile = props.fetchVersionFile ?? fetchProjectVersionFile;
  const { t } = useI18n();
  const [phase, setPhase] = useState<ResolvePhase>({ kind: 'checking' });
  const [expanded, setExpanded] = useState<string | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [noteFor, setNoteFor] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [texts, setTexts] = useState<Record<string, { mine: string | null; theirs: string | null }>>({});
  const reopened = useRef(0);
  const seq = useRef(0);

  const fail = useCallback((err: unknown, session: ResolutionSession | null) => {
    const e = err instanceof ProjectGitLabRequestError ? err : null;
    setPhase({ kind: 'error', code: e?.code ?? 'GITLAB_UNAVAILABLE', message: err instanceof Error ? err.message : String(err), details: e?.details ?? null, session });
  }, []);

  const start = useCallback(async () => {
    const mine = ++seq.current;
    setPhase({ kind: 'checking' });
    try {
      const s = await open(projectId, workspaceContext);
      if (mine !== seq.current) return;
      setPhase({ kind: 'list', session: s, busyPath: null });
      setExpanded((cur) => cur ?? s.clashes.find((c) => c.fileKind === 'page')?.path ?? s.clashes[0]?.path ?? null);
    } catch (err) {
      if (mine !== seq.current) return;
      fail(err, null);
    }
  }, [open, projectId, workspaceContext, fail]);

  useEffect(() => { void start(); }, [start]);

  const view = useMemo(() => resolveView(phase), [phase]);
  const session: ResolutionSession | null = phase.kind === 'list' || phase.kind === 'combining' || phase.kind === 'check' || phase.kind === 'summary' ? phase.session : phase.kind === 'error' ? phase.session : null;

  // Live refresh (resolve-changed): a combine finished or another tab picked.
  useEffect(() => {
    if (!session || props.liveVersion === undefined) return;
    let cancelled = false;
    fetchSession(projectId, workspaceContext).then((s) => {
      if (cancelled) return;
      setPhase((p) => {
        if (p.kind === 'combining') {
          const pk = s.picks[p.path];
          if (pk?.choice === 'combined') return { kind: 'check', session: s, path: p.path };
          if (pk?.choice === 'combining') return { kind: 'combining', session: s, path: p.path };
          return { kind: 'list', session: s, busyPath: null };
        }
        if (p.kind === 'check') return { kind: 'check', session: s, path: p.path };
        if (p.kind === 'summary') return { kind: 'summary', session: s, accepting: false };
        return { kind: 'list', session: s, busyPath: null };
      });
    }).catch((err) => {
      const e = err instanceof ProjectGitLabRequestError ? err : null;
      if (!cancelled && e && (e.code === 'HISTORY_REF_MOVED' || e.code === 'RESOLVE_NO_SESSION')) fail(err, session);
    });
    return () => { cancelled = true; };
  }, [props.liveVersion]); // eslint-disable-line react-hooks/exhaustive-deps

  // Team moved / own head moved → re-detect once with the picks carried over server-side.
  useEffect(() => {
    if (view.autoReopen && reopened.current < 2) {
      reopened.current += 1;
      void start();
    }
  }, [view.autoReopen, start]);

  // Text previews for non-page clashes (code): both blobs through the raw route.
  useEffect(() => {
    if (!session || !expanded) return;
    const c = session.clashes.find((x) => x.path === expanded);
    if (!c || rowLabels(c).preview !== 'text' || texts[expanded]) return;
    let cancelled = false;
    Promise.all([
      c.mine ? fetchVersionFile(projectId, session.ownHead, c.path, workspaceContext).catch(() => null) : Promise.resolve(null),
      c.theirs ? fetchVersionFile(projectId, session.teamHead, c.path, workspaceContext).catch(() => null) : Promise.resolve(null),
    ]).then(([mine, theirs]) => { if (!cancelled) setTexts((prev) => ({ ...prev, [expanded]: { mine, theirs } })); });
    return () => { cancelled = true; };
  }, [session, expanded, texts, fetchVersionFile, projectId, workspaceContext]);

  const doPick = async (path: string, choice: 'mine' | 'theirs') => {
    if (!session) return;
    setPhase({ kind: 'list', session, busyPath: path });
    try {
      const s = await pick(projectId, { path, choice }, workspaceContext);
      setPhase({ kind: 'list', session: s, busyPath: null });
    } catch (err) { fail(err, session); }
  };

  const doCombine = async (path: string, noteText?: string) => {
    if (!session) return;
    setPhase({ kind: 'list', session, busyPath: path });
    try {
      const r = await combine(projectId, { path, ...(noteText?.trim() ? { note: noteText.trim() } : {}) }, workspaceContext);
      setNoteFor(null); setNote('');
      setPhase({ kind: 'combining', session: r.session, path });
    } catch (err) { fail(err, session); }
  };

  const doAccept = async () => {
    if (!session) return;
    setPhase({ kind: 'summary', session, accepting: true });
    try {
      const result = await accept(projectId, { expectedOwnHead: session.ownHead, expectedTeamHead: session.teamHead }, workspaceContext);
      // Every file the resolution changed in your work (pages AND code/assets), not pages only.
      setPhase({ kind: 'accepted', files: result.materialized.length });
      props.onAccepted?.(result);
    } catch (err) { fail(err, session); }
  };

  const doDiscard = async () => {
    try { await discard(projectId, workspaceContext); } catch { /* the session may already be gone */ }
    onClose();
  };

  // The discard confirmation is a small dialog: focus moves in on open (first button),
  // Escape closes it, and focus returns to the element that opened it.
  const confirmRef = useRef<HTMLDivElement | null>(null);
  const confirmOpener = useRef<HTMLElement | null>(null);
  const onCancel = () => {
    if (view.confirmDiscard) {
      confirmOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setConfirmDiscard(true);
    } else void doDiscard();
  };
  const closeConfirm = () => {
    setConfirmDiscard(false);
    const back = confirmOpener.current;
    confirmOpener.current = null;
    if (back && back.isConnected) back.focus();
  };
  useEffect(() => {
    if (!confirmDiscard) return;
    const first = confirmRef.current?.querySelector<HTMLElement>('button');
    (first ?? confirmRef.current)?.focus();
  }, [confirmDiscard]);

  // Labels are composed in code from separate nouns (no regex over translated text — CJK punctuation stays intact).
  const nouns = { team: t('resolve.teamVersion'), mine: t('resolve.yourWork'), today: t('resolve.today') };
  const teamLabel = (c: ResolutionClash | null) => sideLabels(c, nouns, formatVersionWhen).theirs;
  const mineLabel = (c: ResolutionClash | null) => sideLabels(c, nouns, formatVersionWhen).mine;
  const combinedLabel = (when: number) => `${t('resolve.combined')} (${formatVersionWhen(when)})`;

  const sentence = t(view.sentenceKey, view.sentenceVars as never);

  const renderRow = (c: ResolutionClash) => {
    if (!session) return null;
    const labels = rowLabels(c);
    const current = pickOf(session, c.path);
    const isOpen = expanded === c.path;
    const busy = phase.kind === 'list' && phase.busyPath === c.path;
    const reason = unresolvedReasonKey(current);
    const text = texts[c.path];
    return (
      <li key={c.path} className={styles.row} data-testid={`resolve-row-${c.path}`} data-kind={c.kind} data-pick={current.choice}>
        <div className={styles.rowHead}>
          <button type="button" className={styles.disclosure} aria-expanded={isOpen} onClick={() => setExpanded(isOpen ? null : c.path)}>
            <Icon name={isOpen ? 'chevron-down' : 'chevron-right'} size={14} />
            <span className={styles.path}>{c.path}</span>
            <span className={styles.kind}>{t(labels.kindKey)}{labels.preview === 'text' ? ` · ${t('resolve.text')}` : labels.preview === 'binary' ? ` · ${t('resolve.binary', { size: bytesLabel(Math.max(c.mine?.size ?? 0, c.theirs?.size ?? 0)) })}` : ''}</span>
          </button>
          <span className={styles.picks} role="radiogroup" aria-label={c.path}>
            <label className={styles.pick}><input type="radio" name={`pick-${c.path}`} checked={current.choice === 'mine'} disabled={busy || current.choice === 'combining'} onChange={() => void doPick(c.path, 'mine')} /> {t(labels.mineKey)}</label>
            {c.theirs || c.kind === 'theirs-deleted' ? <label className={styles.pick}><input type="radio" name={`pick-${c.path}`} checked={current.choice === 'theirs'} disabled={busy || current.choice === 'combining'} onChange={() => void doPick(c.path, 'theirs')} /> {t(labels.theirsKey)}</label> : null}
            {labels.combineAllowed ? <label className={styles.pick}><input type="radio" name={`pick-${c.path}`} checked={current.choice === 'combined' || current.choice === 'combining'} disabled={busy || current.choice === 'combining'} onChange={() => void doCombine(c.path)} data-testid={`resolve-combine-${c.path}`} /> {t('resolve.pick.combine')}</label> : null}
          </span>
        </div>
        {reason ? (
          <p className={styles.reason} role="alert" data-testid={`resolve-failure-${c.path}`}>
            <span>{t(reason, { path: c.path })}</span>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void doCombine(c.path)}>{t('resolve.tryAgain')}</Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void doPick(c.path, 'mine')}>{t(labels.mineKey)}</Button>
            {c.theirs || c.kind === 'theirs-deleted' ? <Button size="sm" variant="ghost" disabled={busy} onClick={() => void doPick(c.path, 'theirs')}>{t(labels.theirsKey)}</Button> : null}
          </p>
        ) : null}
        {current.choice === 'combined' ? <p className={styles.muted}><Button size="sm" variant="ghost" data-testid={`resolve-review-${c.path}`} onClick={() => setPhase({ kind: 'check', session, path: c.path })}>{t('resolve.review')}</Button></p> : null}
        {isOpen ? (
          <div className={styles.rowBody}>
            {labels.preview === 'iframe' && c.mine && c.theirs ? (
              <VersionCompareView projectId={projectId} from={session.teamHead} to={session.ownHead} initialPath={c.path} workspaceContext={workspaceContext} embedded sideLabels={{ before: teamLabel(c), after: mineLabel(c) }} />
            ) : labels.preview === 'text' ? (
              <div className={styles.texts}>
                <div><span className={styles.paneLabel}>{teamLabel(c)}</span><pre className={styles.pre}>{text?.theirs ?? (c.theirs ? '…' : '—')}</pre></div>
                <div><span className={styles.paneLabel}>{mineLabel(c)}</span><pre className={styles.pre}>{text?.mine ?? (c.mine ? '…' : '—')}</pre></div>
              </div>
            ) : (
              <p className={styles.muted}>{t('resolve.binary', { size: bytesLabel(Math.max(c.mine?.size ?? 0, c.theirs?.size ?? 0)) })}</p>
            )}
          </div>
        ) : null}
      </li>
    );
  };

  const combiningClash = phase.kind === 'combining' || phase.kind === 'check' ? session?.clashes.find((c) => c.path === phase.path) ?? null : null;
  const combiningPick = combiningClash && session ? pickOf(session, combiningClash.path) : null;

  return (
    <section className={styles.root} aria-label={t('resolve.cta.open')} data-testid="clash-resolver" data-screen={view.screen}>
      <header className={styles.header}>
        <div className={styles.titleRow}>
          <h2 className={styles.title} data-testid="resolve-title">{t('resolve.title', { name: projectName, pages: view.pages, files: view.files })}</h2>
          <Button variant="ghost" size="icon" aria-label={t('resolve.close')} onClick={onCancel}><Icon name="close" size={16} /></Button>
        </div>
        <p className={styles.sentence} data-testid="resolve-sentence" role={view.screen === 'error' ? 'alert' : 'status'}>
          <span aria-hidden="true">{view.screen === 'error' ? '⚠ ' : view.screen === 'S2' ? '● ' : 'ⓘ '}</span>{sentence}
        </p>
      </header>

      {view.screen === 'S1' && session ? (
        <>
          <ul className={styles.rows} data-testid="resolve-rows">{session.clashes.map(renderRow)}</ul>
          <p className={styles.hint}>{t('resolve.combineHint')}</p>
        </>
      ) : null}

      {view.screen === 'S2' && combiningClash && combiningPick?.choice === 'combining' ? (
        <div className={styles.combining} data-testid="resolve-combining">
          <div className={styles.prompts}>
            <div><span className={styles.paneLabel}>{t('resolve.requestTeam')}</span><p>{combiningClash.prompts.theirs?.excerpt || t('resolve.noRequest')}</p></div>
            <div><span className={styles.paneLabel}>{t('resolve.requestMine')}</span><p>{combiningClash.prompts.mine?.excerpt || t('resolve.noRequest')}</p></div>
          </div>
          <div className={styles.actions}>
            {props.onOpenConversation ? <Button variant="ghost" size="sm" onClick={() => props.onOpenConversation?.(combiningPick.conversationId)}>{t('resolve.openInChat')}</Button> : null}
            {props.onCancelRun ? <Button variant="default" size="sm" data-testid="resolve-cancel-combining" onClick={() => void props.onCancelRun?.(combiningPick.runId)}>{t('resolve.cancelCombining')}</Button> : null}
          </div>
        </div>
      ) : null}

      {view.screen === 'S3' && combiningClash && session ? (
        <div className={styles.check} data-testid="resolve-check">
          <VersionCompareView
            projectId={projectId}
            from={session.teamHead}
            to={session.ownHead}
            initialPath={combiningClash.path}
            workspaceContext={workspaceContext}
            embedded
            sideLabels={{ before: teamLabel(combiningClash), after: mineLabel(combiningClash) }}
            extraPane={session.staging ? { ref: session.staging, label: combinedLabel(session.updatedAt) } : null}
          />
          <div className={styles.actions}>
            <Button variant="default" size="sm" onClick={() => { void doPick(combiningClash.path, 'theirs'); }}>{t(rowLabels(combiningClash).theirsKey)}</Button>
            <Button variant="default" size="sm" onClick={() => { void doPick(combiningClash.path, 'mine'); }}>{t(rowLabels(combiningClash).mineKey)}</Button>
            <Button variant="ghost" size="sm" onClick={() => setNoteFor(combiningClash.path)}>{t('resolve.redoWithNote')}</Button>
            <Button variant="primary" size="sm" data-testid="resolve-accept-combined" onClick={() => setPhase({ kind: 'list', session, busyPath: null })}>{t('resolve.acceptCombined')}</Button>
          </div>
          {noteFor === combiningClash.path ? (
            <div className={styles.noteForm}>
              <label className={styles.field}><span>{t('resolve.noteLabel')}</span><Textarea rows={3} value={note} onChange={(e) => setNote(e.target.value)} data-testid="resolve-note" /></label>
              <Button variant="primary" size="sm" onClick={() => void doCombine(combiningClash.path, note)}>{t('resolve.pick.combine')}</Button>
            </div>
          ) : null}
        </div>
      ) : null}

      {view.screen === 'S4' && session ? (
        <ul className={styles.summary} data-testid="resolve-summary">
          {session.clashes.map((c) => {
            const p = pickOf(session, c.path);
            return (
              <li key={c.path} className={styles.summaryRow} data-pick={p.choice}>
                <span className={styles.path}>{c.path}</span>
                <span>{t(summaryLabelKey(p, c))}</span>
                {p.choice === 'combined' ? <Button size="sm" variant="ghost" onClick={() => setPhase({ kind: 'check', session, path: c.path })}>{t('resolve.review')}</Button> : null}
              </li>
            );
          })}
          {session.autoKept.map((p) => <li key={`auto-${p}`} className={`${styles.summaryRow} ${styles.muted}`}>{t('resolve.autoKept', { path: p })}</li>)}
          {session.extraWrites.length > 0 ? <li className={`${styles.summaryRow} ${styles.muted}`} data-testid="resolve-extra-writes">{t('resolve.extraWrites', { paths: session.extraWrites.join(', ') })}</li> : null}
        </ul>
      ) : null}

      {view.screen === 'done' ? <p className={styles.done} data-testid="resolve-done">{sentence}</p> : null}

      {confirmDiscard ? (
        <div
          ref={confirmRef}
          className={styles.confirm}
          role="dialog"
          aria-modal="true"
          aria-labelledby="resolve-discard-confirm-text"
          data-testid="resolve-discard-confirm"
          tabIndex={-1}
          onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); closeConfirm(); } }}
        >
          <p id="resolve-discard-confirm-text">{t('resolve.discardConfirm')}</p>
          <div className={styles.actions}>
            <Button variant="ghost" size="sm" data-testid="resolve-discard-back" onClick={closeConfirm}>{t('resolve.back')}</Button>
            <Button variant="primary" size="sm" data-testid="resolve-discard-yes" onClick={() => void doDiscard()}>{t('resolve.discardYes')}</Button>
          </div>
        </div>
      ) : null}

      <footer className={styles.footer}>
        {view.screen === 'S4' ? <Button variant="ghost" size="sm" onClick={() => session && setPhase({ kind: 'list', session, busyPath: null })}>{t('resolve.back')}</Button> : null}
        {view.screen === 'done' || view.screen === 'error' ? <Button variant="ghost" size="sm" onClick={onClose}>{t('resolve.close')}</Button> : <Button variant="ghost" size="sm" data-testid="resolve-cancel" onClick={onCancel}>{t('resolve.cancel')}</Button>}
        {view.screen === 'S1' && session ? <Button variant="primary" size="sm" disabled={!view.continueEnabled} data-testid="resolve-continue" onClick={() => setPhase({ kind: 'summary', session, accepting: false })}>{t('resolve.continue')}</Button> : null}
        {view.screen === 'S4' ? <Button variant="primary" size="sm" disabled={!view.acceptEnabled} data-testid="resolve-accept" onClick={() => void doAccept()}>{t('resolve.accept')}</Button> : null}
        {view.screen === 'error' && !view.autoReopen && phase.kind === 'error' && phase.code !== 'GITLAB_CONFLICTS_GIT_TOO_OLD' && phase.code !== 'RESOLVE_NO_CLASHES' ? <Button variant="primary-ghost" size="sm" onClick={() => void start()}>{t('resolve.tryAgain')}</Button> : null}
      </footer>
    </section>
  );
}

export { isResolved };
