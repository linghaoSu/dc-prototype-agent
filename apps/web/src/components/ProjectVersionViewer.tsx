// F13e §5 — read-only view of one file as it was at a version (also the F14e
// team / teammate view). HTML renders as a sandboxed srcDoc document whose
// <base> comes from the same helper the compare view uses: a scoped preview
// base minted for this version, so relative CSS/JS/images resolve in that
// version's tree and load without a cookie (the opaque-origin frame has none);
// the version raw route is only the fallback when no scope can be minted. No
// edit, inspect, tweaks, palette or draw is mounted here: a version is
// read-only by construction.
//
// Comments are the exception — they follow the page, not the line, so a
// reviewer comments where they look. The panel lists the page's comments from
// every line; comment mode reuses the in-frame selection bridge (injected
// into the same scoped srcDoc, so anchors are the page's own `data-od-id`
// selectors whatever <base> resolves the subresources), and the host stores
// the comment on the reviewer's own line with the viewed line + version.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PreviewComment, PreviewCommentTarget, ProjectVersionSummary, WorkspaceCollabContext } from '@open-design/contracts';
import { isPreviewCommentResolved } from '@open-design/contracts';

import { Button } from '@open-design/components';

import { useI18n } from '../i18n';
import { fetchProjectVersionFile, projectVersionRawUrl } from '../providers/project-history';
import { fetchProjectPreviewBaseHref } from '../providers/registry';
import { historyFrameBaseHref, mintHistoryPreviewScopeRoot, type MintPreviewScope } from '../runtime/history/version-preview-base';
import { buildSrcdoc } from '../runtime/srcdoc';
import { inferProjectFileKind } from '../api-attachment-context';
import { CommentSidePanel } from './FileViewer';
import type { PreviewCommentsViewState } from './comment-lines';
import styles from './ProjectVersionViewer.module.css';

const NO_COMMENTS: PreviewComment[] = [];
const NO_IDS = new Set<string>();

export interface ProjectVersionViewerProps {
  projectId: string;
  version: ProjectVersionSummary;
  filePath: string;
  isDeck?: boolean;
  workspaceContext?: WorkspaceCollabContext | null;
  /** Test seam. */
  fetchFile?: typeof fetchProjectVersionFile;
  /** Test seam. */
  mintPreviewScope?: MintPreviewScope;
  /** Every comment the project has (any page, any line); this page's are shown. */
  comments?: PreviewComment[];
  commentsView?: PreviewCommentsViewState;
  /** Present when the viewer may comment; the host adds the viewed line + version. */
  onSaveComment?: (target: PreviewCommentTarget, note: string) => Promise<PreviewComment | null>;
  onSetCommentStatus?: (commentId: string, status: 'open' | 'resolved') => void | Promise<void>;
}

type PickedTarget = PreviewCommentTarget;

function pickedTargetFrom(data: Record<string, unknown>, filePath: string): PickedTarget | null {
  const elementId = typeof data.elementId === 'string' ? data.elementId : '';
  const selector = typeof data.selector === 'string' ? data.selector : '';
  const position = data.position as PickedTarget['position'] | undefined;
  if (!elementId || !selector || !position || ![position.x, position.y, position.width, position.height].every(Number.isFinite)) return null;
  return {
    filePath,
    elementId,
    selector,
    label: typeof data.label === 'string' && data.label ? data.label : selector,
    text: typeof data.text === 'string' ? data.text : '',
    position: { x: position.x, y: position.y, width: position.width, height: position.height },
    htmlHint: typeof data.htmlHint === 'string' ? data.htmlHint : '',
    ...(typeof data.slideIndex === 'number' ? { slideIndex: data.slideIndex } : {}),
  };
}

export function ProjectVersionViewer({ projectId, version, filePath, isDeck = false, workspaceContext, fetchFile, mintPreviewScope, comments = NO_COMMENTS, commentsView, onSaveComment, onSetCommentStatus }: ProjectVersionViewerProps) {
  const { t } = useI18n();
  const load = fetchFile ?? fetchProjectVersionFile;
  const mint = mintPreviewScope ?? fetchProjectPreviewBaseHref;
  const kind = inferProjectFileKind(filePath);
  const [source, setSource] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (kind !== 'html' && kind !== 'text' && kind !== 'code') return;
    let cancelled = false;
    setSource(null);
    setError(null);
    load(projectId, version.versionId, filePath, workspaceContext)
      .then((text) => { if (!cancelled) setSource(text); })
      .catch((err) => { if (!cancelled) setError(err instanceof Error ? err.message : String(err)); });
    return () => { cancelled = true; };
  }, [load, projectId, version.versionId, filePath, workspaceContext, kind]);

  // `undefined` while the scope is being minted; `null` = none (raw-route fallback).
  const [scopeRoot, setScopeRoot] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    if (kind !== 'html') return;
    let cancelled = false;
    setScopeRoot(undefined);
    void mintHistoryPreviewScopeRoot(mint, projectId, filePath, workspaceContext, [version.versionId])
      .then((root) => { if (!cancelled) setScopeRoot(root); });
    return () => { cancelled = true; };
  }, [mint, projectId, version.versionId, filePath, workspaceContext, kind]);
  const srcDoc = useMemo(() => (source !== null && scopeRoot !== undefined
    ? buildSrcdoc(source, { baseHref: historyFrameBaseHref(projectId, version.versionId, filePath, scopeRoot), deck: isDeck, previewFocusGuard: true, selectionBridge: true })
    : null), [source, scopeRoot, projectId, version.versionId, filePath, isDeck]);

  // ---- Comments -------------------------------------------------------------
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const [commentMode, setCommentMode] = useState(false);
  const [picked, setPicked] = useState<PickedTarget | null>(null);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const canComment = Boolean(onSaveComment) && kind === 'html';
  const pageComments = useMemo(() => comments.filter((c) => c.filePath === filePath), [comments, filePath]);
  const openComments = useMemo(() => pageComments.filter((c) => !isPreviewCommentResolved(c)), [pageComments]);
  const resolvedComments = useMemo(() => pageComments.filter((c) => isPreviewCommentResolved(c)), [pageComments]);

  const postCommentMode = useCallback((enabled: boolean) => {
    try { frameRef.current?.contentWindow?.postMessage({ type: 'od:comment-mode', enabled, mode: 'picker' }, '*'); } catch { /* frame gone */ }
  }, []);
  const toggleCommentMode = () => {
    const next = !commentMode;
    setCommentMode(next);
    if (!next) { setPicked(null); setDraft(''); }
    postCommentMode(next);
  };
  // A new document (version / page change) boots with picking off; re-sync it.
  useEffect(() => { setPicked(null); setDraft(''); }, [srcDoc]);
  useEffect(() => {
    if (!canComment) return;
    const onMessage = (event: MessageEvent) => {
      if (!frameRef.current || event.source !== frameRef.current.contentWindow) return;
      const data = event.data as Record<string, unknown> | null;
      if (!data || data.type !== 'od:comment-target' || !commentMode) return;
      const target = pickedTargetFrom(data, filePath);
      if (target) { setPicked(target); setDraft(''); }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [canComment, commentMode, filePath]);
  const save = async () => {
    const note = draft.trim();
    if (!picked || !note || !onSaveComment || saving) return;
    setSaving(true);
    try {
      const saved = await onSaveComment(picked, note);
      if (saved) { setPicked(null); setDraft(''); setPanelOpen(true); }
    } finally {
      setSaving(false);
    }
  };

  let body: JSX.Element;
  if (error) body = <p className={styles.status} role="alert">{error}</p>;
  else if (kind === 'html') {
    body = srcDoc !== null ? <iframe ref={frameRef} className={styles.frame} title={filePath} sandbox="allow-scripts allow-downloads" srcDoc={srcDoc} data-testid="project-version-frame" onLoad={() => { if (commentMode) postCommentMode(true); }} /> : <p className={styles.status}>…</p>;
  } else if (kind === 'image' || kind === 'sketch') {
    body = <img className={styles.image} alt={filePath} src={projectVersionRawUrl(projectId, version.versionId, filePath)} />;
  } else if (source !== null) {
    body = <pre className={styles.plain}>{source}</pre>;
  } else {
    body = <p className={styles.status}>{t('projectHistory.preview')}</p>;
  }

  return (
    <div className={styles.viewer} data-testid="project-version-viewer" data-version-id={version.versionId}>
      <div className={styles.frameWrap}>
        {body}
        {kind === 'html' ? (
          <div className={styles.commentTools}>
            {canComment ? (
              <Button size="sm" variant={commentMode ? 'primary' : 'default'}
                data-testid="version-comment-mode-toggle" aria-pressed={commentMode}
                title={t('fileViewer.comment')} onClick={toggleCommentMode}
              >{t('fileViewer.comment')}</Button>
            ) : null}
            <Button size="sm" variant={panelOpen ? 'primary' : 'default'}
              data-testid="version-comment-panel-toggle" aria-pressed={panelOpen}
              aria-label={`${t('chat.tabComments')} (${openComments.length})`}
              onClick={() => setPanelOpen((open) => !open)}
            >{t('chat.tabComments')} <span>{openComments.length}</span></Button>
          </div>
        ) : null}
        {picked ? (
          <div className={styles.composer} data-testid="version-comment-composer" role="dialog" aria-label={t('fileViewer.comment')}>
            <strong>{picked.label}</strong>
            <textarea data-testid="version-comment-input" value={draft} autoFocus
              placeholder={t('chat.comments.placeholder')} onChange={(event) => setDraft(event.target.value)} />
            <div className={styles.composerActions}>
              <Button size="sm" variant="ghost" onClick={() => { setPicked(null); setDraft(''); }}>{t('common.cancel')}</Button>
              <Button size="sm" variant="primary" data-testid="version-comment-save" disabled={!draft.trim() || saving} onClick={() => { void save(); }}>{t('common.save')}</Button>
            </div>
          </div>
        ) : null}
        {panelOpen ? (
          <div className={styles.panel}>
            <CommentSidePanel
              comments={openComments}
              resolvedComments={resolvedComments}
              projectId={projectId}
              selectedIds={NO_IDS}
              activeCommentId={null}
              collapsed={false}
              onCollapsedChange={(collapsed) => { if (collapsed) setPanelOpen(false); }}
              onDismiss={() => setPanelOpen(false)}
              onToggleSelect={() => {}}
              onSelectAll={() => {}}
              onClearSelection={() => {}}
              onReply={() => {}}
              onSendSelected={() => {}}
              canSendComment={() => false}
              allowSendToChat={false}
              renderCreateForm={false}
              sending={false}
              t={t}
              {...(commentsView ? { viewState: commentsView } : {})}
              {...(onSetCommentStatus ? { onSetCommentStatus: (comment: PreviewComment, status: 'open' | 'resolved') => onSetCommentStatus(comment.id, status) } : {})}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}
