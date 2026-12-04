import { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@open-design/components';
import type {
  WorkspaceCollabContext,
  PublicGitLabComment,
  PublicGitLabCommentWriteRequest,
  PublicGitLabProjectResponse,
} from '@open-design/contracts';

import type { Project } from '../types';
import {
  createPublicGitLabProjectComment,
  deletePublicGitLabProjectComment,
  fetchPublicGitLabProjectComments,
  publicGitLabProjectFileUrl,
  publicGitLabProjectPageUrl,
  publicGitLabProjectTreeUrl,
  updatePublicGitLabProjectComment,
} from '../providers/registry';
import { useI18n } from '../i18n';
import { loginRedirectUrl } from '../runtime/auth/principal-gate';
import { lastResolvedWorkspaceContext } from '../collab/useWorkspaceContext';
import {
  authSessionAuthorityGeneration,
  principalUser,
  useAuthSession,
} from '../runtime/auth/use-auth-session';

interface Props {
  project: Project;
  routeFileName?: string | null;
  /**
   * A pinned commit from a share link (`?version=<40-hex>`). When GitLab no
   * longer has it the view says so and shows the latest version instead.
   */
  version?: string | null;
  onBack: () => void;
  backLabel: string;
  loadingLabel: string;
  unavailableLabel: string;
  retryLabel: string;
  /** Test seam; production follows the Native Hub login route in this tab. */
  navigate?: (url: string) => void;
  /**
   * The shell's Workspace identity, sent so the daemon can recognize the bound
   * Workspace's owner/admin as a comment moderator (B10). Defaults to the
   * context the shell last resolved; this view never starts its own read.
   */
  workspaceContext?: WorkspaceCollabContext | null;
}

function isResponse(value: unknown, projectId: string): value is PublicGitLabProjectResponse {
  if (!value || typeof value !== 'object') return false;
  const body = value as Partial<PublicGitLabProjectResponse>;
  return body.project?.id === projectId
    && body.project.publicReadOnly === true
    && body.gitlab?.visibility === 'public'
    && Array.isArray(body.entries);
}

function commentInputForFile(filePath: string, note: string): PublicGitLabCommentWriteRequest {
  return {
    target: {
      filePath,
      elementId: 'public-file',
      selector: 'html',
      label: filePath,
      text: '',
      position: { x: 0, y: 0, width: 0, height: 0 },
      htmlHint: '',
    },
    note,
  };
}

function commentInputForEdit(comment: PublicGitLabComment, note: string): PublicGitLabCommentWriteRequest {
  return {
    target: comment.target,
    note,
    ...(comment.kind === undefined ? {} : { kind: comment.kind }),
    ...(comment.suggestion === undefined ? {} : { suggestion: comment.suggestion }),
    ...(comment.attachments === undefined ? {} : { attachments: comment.attachments }),
  };
}

/**
 * Provider-backed, read-only public view. It never mounts ProjectView, so an
 * anonymous visitor cannot fan out membership-gated conversations, runs,
 * clones, presence, or mutation requests.
 */
export function PublicGitLabProjectView(props: Props) {
  const { t } = useI18n();
  const auth = useAuthSession();
  const workspaceContext = props.workspaceContext !== undefined
    ? props.workspaceContext
    : lastResolvedWorkspaceContext();
  const workspaceContextRef = useRef(workspaceContext);
  workspaceContextRef.current = workspaceContext;
  const hubUserId = auth.status === 'ready' ? principalUser(auth.me)?.hubUserId ?? null : null;
  const signedIn = hubUserId !== null;
  const commentScopeRef = useRef({ hubUserId, projectId: props.project.id });
  commentScopeRef.current = { hubUserId, projectId: props.project.id };
  const [response, setResponse] = useState<PublicGitLabProjectResponse | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'unavailable'>('loading');
  const [revision, setRevision] = useState(0);
  const [versionMissing, setVersionMissing] = useState(false);
  useEffect(() => { setVersionMissing(false); }, [props.version]);
  const version = props.version && !versionMissing ? props.version : null;
  const [comments, setComments] = useState<PublicGitLabComment[]>([]);
  const [commentsState, setCommentsState] = useState<'idle' | 'loading' | 'ready' | 'login-required' | 'unavailable'>('idle');
  const [commentDraft, setCommentDraft] = useState('');
  const [editingCommentId, setEditingCommentId] = useState<string | null>(null);
  const [commentSaving, setCommentSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setState('loading');
    void fetch(publicGitLabProjectTreeUrl(props.project.id, version), { cache: 'no-store' })
      .then(async (result) => {
        if (result.status === 404 && version) {
          if (!cancelled) setVersionMissing(true);
          return;
        }
        if (!result.ok) throw new Error(`public project read failed (${result.status})`);
        const body: unknown = await result.json();
        if (!isResponse(body, props.project.id)) throw new Error('invalid public project response');
        if (cancelled) return;
        setResponse(body);
        setState('ready');
      })
      .catch(() => {
        if (!cancelled) setState('unavailable');
      });
    return () => { cancelled = true; };
  }, [props.project.id, revision, version]);

  const files = useMemo(
    () => response?.entries.filter((entry) => entry.type === 'blob') ?? [],
    [response],
  );
  const selectedPath = (() => {
    const requested = props.routeFileName?.replace(/^\/+/, '').replace(/^preview\//u, '');
    if (requested && files.some((entry) => entry.path === requested)) return requested;
    return files.find((entry) => /\.html?$/iu.test(entry.path))?.path ?? files[0]?.path ?? null;
  })();

  const visibleComments = useMemo(
    () => selectedPath === null
      ? []
      : comments.filter((comment) => comment.target.filePath === selectedPath),
    [comments, selectedPath],
  );

  useEffect(() => {
    setEditingCommentId(null);
    setCommentDraft('');
  }, [selectedPath]);

  useEffect(() => {
    let cancelled = false;
    // Comments are account-bound. Clear the previous subject's state before
    // starting the new request so an A -> B session change cannot retain A's
    // comments or editor draft while B's request is in flight.
    setComments([]);
    setCommentsState(hubUserId === null ? 'idle' : 'loading');
    setEditingCommentId(null);
    setCommentDraft('');
    setCommentSaving(false);
    if (hubUserId === null) {
      return () => { cancelled = true; };
    }
    void fetchPublicGitLabProjectComments(props.project.id, workspaceContextRef.current).then((result) => {
      if (cancelled) return;
      if (result.kind === 'principal-required') {
        setCommentsState('login-required');
        return;
      }
      if (result.kind === 'error') {
        setCommentsState('unavailable');
        return;
      }
      setComments(result.comments);
      setCommentsState('ready');
    });
    return () => { cancelled = true; };
  }, [hubUserId, props.project.id]);

  const beginEdit = (comment: PublicGitLabComment): void => {
    setEditingCommentId(comment.id);
    setCommentDraft(comment.note);
  };

  const resetComposer = (): void => {
    setEditingCommentId(null);
    setCommentDraft('');
  };

  const submitComment = async (): Promise<void> => {
    const note = commentDraft.trim();
    if (!signedIn || !selectedPath || !note || commentSaving) return;
    const requestHubUserId = hubUserId;
    const requestProjectId = props.project.id;
    const requestAuthorityGeneration = authSessionAuthorityGeneration();
    const authorityIsCurrent = (): boolean => {
      const current = commentScopeRef.current;
      return current.hubUserId === requestHubUserId
        && current.projectId === requestProjectId
        && authSessionAuthorityGeneration() === requestAuthorityGeneration;
    };
    setCommentSaving(true);
    try {
      const existing = editingCommentId
        ? comments.find((comment) => comment.id === editingCommentId) ?? null
        : null;
      const result = existing
        ? await updatePublicGitLabProjectComment(
          props.project.id,
          existing.id,
          commentInputForEdit(existing, note),
        )
        : await createPublicGitLabProjectComment(
          props.project.id,
          commentInputForFile(selectedPath, note),
        );
      if (!authorityIsCurrent()) return;
      if (result.kind === 'principal-required') {
        setCommentsState('login-required');
        return;
      }
      if (result.kind === 'error') {
        setCommentsState('unavailable');
        return;
      }
      const saved = result.comment;
      setComments((current) => existing
        ? current.map((comment) => comment.id === saved.id ? saved : comment)
        : [saved, ...current]);
      setCommentsState('ready');
      resetComposer();
    } finally {
      if (authorityIsCurrent()) setCommentSaving(false);
    }
  };

  const removeComment = async (comment: PublicGitLabComment): Promise<void> => {
    if (!signedIn || !(comment.canDelete ?? comment.canEdit) || commentSaving) return;
    const requestHubUserId = hubUserId;
    const requestProjectId = props.project.id;
    const requestAuthorityGeneration = authSessionAuthorityGeneration();
    const authorityIsCurrent = (): boolean => {
      const current = commentScopeRef.current;
      return current.hubUserId === requestHubUserId
        && current.projectId === requestProjectId
        && authSessionAuthorityGeneration() === requestAuthorityGeneration;
    };
    setCommentSaving(true);
    try {
      const result = await deletePublicGitLabProjectComment(props.project.id, comment.id, workspaceContextRef.current);
      if (!authorityIsCurrent()) return;
      if (result.kind === 'principal-required') {
        setCommentsState('login-required');
        return;
      }
      if (result.kind === 'error') {
        setCommentsState('unavailable');
        return;
      }
      setComments((current) => current.filter((entry) => entry.id !== comment.id));
      if (editingCommentId === comment.id) resetComposer();
      setCommentsState('ready');
    } finally {
      if (authorityIsCurrent()) setCommentSaving(false);
    }
  };

  const signInToComment = (): void => {
    if (typeof window === 'undefined') return;
    const url = loginRedirectUrl(window.location);
    (props.navigate ?? ((next: string) => window.location.assign(next)))(url);
  };

  if (state !== 'ready' || !response) {
    return (
      <div className="entry-shell entry-shell--no-header">
        <div className="centered-loader">
          <span role={state === 'unavailable' ? 'alert' : 'status'}>
            {state === 'unavailable' ? props.unavailableLabel : props.loadingLabel}
          </span>
          {state === 'unavailable' ? (
            <Button onClick={() => setRevision((current) => current + 1)}>{props.retryLabel}</Button>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div className="entry-shell entry-shell--no-header" data-public-gitlab-project={props.project.id}>
      <header style={{ display: 'flex', alignItems: 'center', gap: 16, padding: '16px 20px', borderBottom: '1px solid var(--border-subtle)' }}>
        <Button onClick={props.onBack}>{props.backLabel}</Button>
        <div style={{ minWidth: 0 }}>
          <h1 style={{ margin: 0, fontSize: 18 }}>{response.project.name}</h1>
          <a href={response.gitlab.webUrl} target="_blank" rel="noreferrer" style={{ fontSize: 12 }}>
            {response.gitlab.pathWithNamespace}
          </a>
        </div>
      </header>
      {version || versionMissing ? (
        <div role="status" data-testid="public-gitlab-version" style={{ padding: '8px 20px', fontSize: 12, color: 'var(--text-muted)', borderBottom: '1px solid var(--border-subtle)' }}>
          {versionMissing ? t('publicProject.versionUnavailable') : (
            <>
              {t('publicProject.viewingVersion', { version: version!.slice(0, 8) })}{' '}
              <a href={publicGitLabProjectPageUrl(props.project.id, selectedPath ?? undefined)}>{t('publicProject.viewLatest')}</a>
            </>
          )}
        </div>
      ) : null}
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(180px, 260px) minmax(0, 1fr) minmax(260px, 340px)', minHeight: 0, flex: 1 }}>
        <nav aria-label="GitLab" style={{ overflow: 'auto', borderRight: '1px solid var(--border-subtle)', padding: 12 }}>
          {files.map((entry) => (
            <a
              key={entry.path}
              href={publicGitLabProjectPageUrl(props.project.id, entry.path, version)}
              style={{ display: 'block', padding: '7px 8px', fontWeight: entry.path === selectedPath ? 600 : 400, overflowWrap: 'anywhere' }}
            >
              {entry.path}
            </a>
          ))}
        </nav>
        <main style={{ minWidth: 0, minHeight: 0 }}>
          {selectedPath ? (
            <iframe
              title={selectedPath}
              src={publicGitLabProjectFileUrl(props.project.id, selectedPath, version)}
              sandbox="allow-scripts"
              style={{ display: 'block', width: '100%', height: '100%', minHeight: '70vh', border: 0 }}
            />
          ) : (
            <div className="centered-loader"><span role="status">{props.unavailableLabel}</span></div>
          )}
        </main>
        <aside
          aria-label={t('chat.comments.comment')}
          data-testid="public-gitlab-comments"
          style={{ borderLeft: '1px solid var(--border-subtle)', padding: 16, overflow: 'auto' }}
        >
          <h2 style={{ margin: '0 0 12px', fontSize: 16 }}>{t('chat.comments.comment')}</h2>
          {!signedIn || commentsState === 'login-required' ? (
            <Button data-testid="public-comment-login" onClick={signInToComment}>
              {t('publicProject.signInToComment')}
            </Button>
          ) : (
            <>
              <label style={{ display: 'grid', gap: 8 }}>
                <span style={{ fontSize: 12 }}>{selectedPath ?? t('chat.comments.targetPage')}</span>
                <textarea
                  aria-label={t('chat.comments.comment')}
                  value={commentDraft}
                  onChange={(event) => setCommentDraft(event.currentTarget.value)}
                  placeholder={t('chat.comments.placeholder')}
                  rows={4}
                  style={{ width: '100%', resize: 'vertical' }}
                />
              </label>
              <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                <Button
                  data-testid="public-comment-submit"
                  disabled={!selectedPath || !commentDraft.trim() || commentSaving}
                  onClick={() => { void submitComment(); }}
                >
                  {editingCommentId ? t('common.save') : t('chat.comments.add')}
                </Button>
                {editingCommentId ? (
                  <Button onClick={resetComposer}>{t('common.cancel')}</Button>
                ) : null}
              </div>
              {commentsState === 'loading' ? <p role="status">{props.loadingLabel}</p> : null}
              {commentsState === 'unavailable' ? <p role="alert">{props.unavailableLabel}</p> : null}
              {commentsState === 'ready' ? (
                <div style={{ display: 'grid', gap: 10, marginTop: 16 }}>
                  {visibleComments.map((comment) => {
                    const owned = comment.canEdit && comment.author.isCurrentUser;
                    // Moderators (bound Workspace owner/admin) may delete, never edit.
                    const deletable = owned || comment.canDelete === true;
                    return (
                      <article key={comment.id} data-comment-id={comment.id} style={{ border: '1px solid var(--border-subtle)', borderRadius: 8, padding: 10 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 11 }}>
                          <span style={{ overflowWrap: 'anywhere' }}>{comment.target.filePath}</span>
                          <span>{t(comment.author.role === 'current-user' ? 'publicProject.commentAuthorYou' : 'publicProject.commentAuthorSignedIn')}</span>
                        </div>
                        <p style={{ margin: '6px 0', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{comment.note}</p>
                        {deletable ? (
                          <div style={{ display: 'flex', gap: 6 }}>
                            {owned ? <Button onClick={() => beginEdit(comment)}>{t('common.edit')}</Button> : null}
                            <Button onClick={() => { void removeComment(comment); }}>{t('common.delete')}</Button>
                          </div>
                        ) : null}
                      </article>
                    );
                  })}
                </div>
              ) : null}
            </>
          )}
        </aside>
      </div>
    </div>
  );
}
