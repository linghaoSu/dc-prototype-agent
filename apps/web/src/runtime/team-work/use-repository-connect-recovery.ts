import { useCallback, useEffect, useState } from 'react';
import type { WorkspaceCollabContext } from '@open-design/contracts';

import type { Project } from '../../types';
import { resolveBoundProjectWorkspaceContext } from '../../collab/useWorkspaceContext';
import { authSessionAuthorityGeneration, getAuthSessionSnapshot, type AuthSessionSnapshot } from '../auth/use-auth-session';

interface PendingConnectHint {
  projectId: string;
  actorHubUserId: string;
  sourceWorkspaceId: string;
  destinationWorkspaceId: string;
  repositoryPath?: string;
  mode?: 'existing';
}

/** Daemon-owned metadata only signals a setup read. It grants no authority,
 * supplies no retry input, and never turns this project into GitLab storage. */
export function pendingRepositoryConnectHint(project: Project | null, auth: AuthSessionSnapshot): PendingConnectHint | null {
  const principal = auth.me?.principal;
  if (!project || auth.status !== 'ready' || !auth.fetchedAt
    || auth.me?.mode !== 'multi-user' || principal?.kind !== 'user') return null;
  const metadata = project.metadata as Record<string, unknown> | undefined;
  if (metadata?.gitlab) return null;
  const pending = metadata?.gitlabConnect;
  if (!pending || typeof pending !== 'object' || Array.isArray(pending)) return null;
  const facts = pending as Record<string, unknown>;
  if (facts.provider !== 'gitlab' || facts.scaffoldedBy !== principal.hubUserId
    || typeof facts.workspaceId !== 'string' || !facts.workspaceId.trim()
    || !project.workspaceId?.trim()) return null;
  return {
    projectId: project.id,
    actorHubUserId: principal.hubUserId,
    sourceWorkspaceId: project.workspaceId.trim(),
    destinationWorkspaceId: facts.workspaceId.trim(),
    ...(facts.association && typeof facts.association === 'object' && !Array.isArray(facts.association)
      && (facts.association as Record<string, unknown>).kind === 'existing' ? { mode: 'existing' as const } : {}),
    ...(typeof facts.pathWithNamespace === 'string' && facts.pathWithNamespace.trim()
      ? { repositoryPath: facts.pathWithNamespace.trim() } : {}),
  };
}

export interface RecoveredRepositoryConnect {
  workspaceContext: WorkspaceCollabContext;
  destination: { workspaceId: string; workspaceMemberId: string };
  teamName: string | null;
  pathWithNamespace?: string;
  mode?: 'existing';
}

function exactActiveContext(context: WorkspaceCollabContext | null, workspaceId: string): context is WorkspaceCollabContext {
  return Boolean(context && context.workspaceId === workspaceId && context.workspaceMemberId.trim()
    && context.memberStatus === 'active' && context.lifecycleState !== 'deleted');
}

/** Reopen pending/failed setup using this session's fresh source and target
 * memberships. The existing status reader still has to authorize every read
 * and prove full READY before it may hand the project to its destination. */
export function useRepositoryConnectRecovery(
  project: Project | null,
  auth: AuthSessionSnapshot,
  enabled = true,
  resolveContext = resolveBoundProjectWorkspaceContext,
) {
  const hint = enabled ? pendingRepositoryConnectHint(project, auth) : null;
  const epoch = authSessionAuthorityGeneration();
  const key = hint ? JSON.stringify([hint.projectId, hint.actorHubUserId, hint.sourceWorkspaceId, hint.destinationWorkspaceId, hint.mode ?? 'connect', epoch]) : null;
  const [revision, setRevision] = useState(0);
  const [resolved, setResolved] = useState<{
    key: string;
    connection?: RecoveredRepositoryConnect;
    failure?: 'forbidden' | 'unavailable';
  } | null>(null);
  const retry = useCallback(() => setRevision((value) => value + 1), []);
  const projectId = hint?.projectId;
  const actorHubUserId = hint?.actorHubUserId;
  const sourceWorkspaceId = hint?.sourceWorkspaceId;
  const destinationWorkspaceId = hint?.destinationWorkspaceId;

  useEffect(() => {
    if (!key || !projectId || !actorHubUserId || !sourceWorkspaceId || !destinationWorkspaceId) return;
    let retired = false;
    const current = () => {
      const session = getAuthSessionSnapshot();
      return !retired && epoch === authSessionAuthorityGeneration()
        && session.status === 'ready' && session.fetchedAt > 0
        && session.me?.mode === 'multi-user' && session.me.principal?.kind === 'user'
        && session.me.principal.hubUserId === actorHubUserId;
    };
    setResolved(null);
    void (async () => {
      try {
        const source = await resolveContext(sourceWorkspaceId, { fresh: true });
        if (!current()) return;
        if (!exactActiveContext(source, sourceWorkspaceId)) { setResolved({ key, failure: 'forbidden' }); return; }
        const target = sourceWorkspaceId === destinationWorkspaceId
          ? source : await resolveContext(destinationWorkspaceId, { fresh: true });
        if (!current()) return;
        if (!exactActiveContext(target, destinationWorkspaceId)) { setResolved({ key, failure: 'forbidden' }); return; }
        setResolved({ key, connection: {
          workspaceContext: source,
          destination: { workspaceId: target.workspaceId, workspaceMemberId: target.workspaceMemberId },
          teamName: target.workspaceName ?? target.teamName ?? null,
        } });
      } catch {
        if (current()) setResolved({ key, failure: 'unavailable' });
      }
    })();
    return () => { retired = true; };
  }, [key, projectId, actorHubUserId, sourceWorkspaceId, destinationWorkspaceId, epoch, revision, resolveContext]);

  if (!key) return { loading: false, connection: null, failure: undefined, retry };
  if (resolved?.key !== key) return { loading: true, connection: null, failure: undefined, retry };
  return {
    loading: false,
    connection: resolved.connection ? { ...resolved.connection, pathWithNamespace: hint?.repositoryPath, ...(hint?.mode ? { mode: hint.mode } : {}) } : null,
    failure: resolved.failure,
    retry,
  };
}
