import type { FeishuDocComment, WorkspaceCollabContext } from '@open-design/contracts';
import { useCallback, useEffect, useState } from 'react';
import { FeishuWorkbenchError, fetchRequirementComments } from '../providers/feishu-workbench';
import { mergeRemoteFeishuComments } from './persistence';
import type { FeishuCommentItem, FeishuCommentsStatus } from './types';

const COMMENT_REFRESH_INTERVAL_MS = 30_000;

function activityIds(comments: readonly FeishuDocComment[]): string[] {
  return comments.flatMap(({ commentId, replies }) => [
    JSON.stringify([commentId]),
    ...replies.map(({ replyId }) => JSON.stringify([commentId, replyId])),
  ]);
}

export function useWorkbenchFeishuComments({
  projectId,
  reqId,
  docToken,
  workspaceContext,
  onNewComments,
}: {
  projectId: string | null;
  reqId: string | undefined;
  docToken: string | undefined;
  workspaceContext: WorkspaceCollabContext | null;
  onNewComments: () => void;
}) {
  const scope = projectId && reqId && docToken ? JSON.stringify([projectId, reqId, docToken]) : null;
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ scope: string; revision: number; items: FeishuCommentItem[] | null } | null>(null);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);

  useEffect(() => {
    if (!scope || !projectId || !reqId || !docToken) return;
    const identity = { scope, projectId, reqId, docToken };
    const controller = new AbortController();
    const { signal } = controller;
    let refreshing = false;
    let autoRefresh = false;
    let knownActivity: Set<string> | null = null;
    let timer: number | undefined;
    let nextRefreshAt = 0;

    function scheduleRefresh() {
      window.clearTimeout(timer);
      if (!autoRefresh || signal.aborted || refreshing || document.hidden) return;
      timer = window.setTimeout(() => void load(true), Math.max(0, nextRefreshAt - Date.now()));
    }

    async function load(background: boolean) {
      if (signal.aborted || refreshing) return;
      refreshing = true;
      let delay = COMMENT_REFRESH_INTERVAL_MS;
      try {
        const response = await fetchRequirementComments(identity.projectId, identity.reqId, 'all', workspaceContext, signal);
        if (signal.aborted) return;
        if (response.docToken !== identity.docToken || response.reqId !== identity.reqId) {
          autoRefresh = false;
          setResult({ scope: identity.scope, revision, items: null });
          return;
        }

        const latest = activityIds(response.items);
        const previous = knownActivity;
        const newActivity = previous !== null && latest.some((id) => !previous.has(id));
        knownActivity = new Set(latest);
        autoRefresh = response.autoRefresh === true;
        setResult({ scope: identity.scope, revision, items: mergeRemoteFeishuComments([], identity.reqId, response.items) });
        if (background && autoRefresh && newActivity) onNewComments();
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof FeishuWorkbenchError) {
          if (error.status < 500 && error.status !== 429) autoRefresh = false;
          const retryAfter = error.details?.retryAfterSec;
          if (typeof retryAfter === 'number' && Number.isFinite(retryAfter)) {
            delay = Math.max(delay, Math.min(retryAfter * 1000, 2_147_483_647));
          }
        }
        // A failed live read must not count as a review with no unresolved comments.
        setResult({ scope: identity.scope, revision, items: null });
      } finally {
        refreshing = false;
        nextRefreshAt = Date.now() + delay;
        scheduleRefresh();
      }
    }

    document.addEventListener('visibilitychange', scheduleRefresh);
    void load(false);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', scheduleRefresh);
    };
  }, [docToken, onNewComments, projectId, reqId, revision, scope, workspaceContext]);

  const current = result && result.scope === scope && result.revision === revision ? result : null;
  const status: FeishuCommentsStatus = !scope ? 'unbound' : !current ? 'loading' : current.items ? 'ready' : 'unavailable';
  return { status, items: current?.items ?? null, refresh };
}
