// F14h / F16 — the exact local authority of a design system that lives in
// GitLab. Two namespace kinds are supported:
//
// - a GitLab Group: the design system belongs to the team workspace bound to
//   that Group (hidden project, canonical resource and `design_system_gitlab`
//   row all name it, visibility `team`);
// - the owner's personal GitLab namespace: the design system belongs to the
//   owner's personal workspace (same three authorities, visibility
//   `personal`, no `groupId`). GitLab decides who else can reach the
//   repository; inside Design Loom only the owner's personal workspace can.
//
// Every route that acts on such a design system re-checks this authority
// against the requester's freshly resolved workspace before it runs.

import type { GitLabProjectMetadata } from '@open-design/contracts';
import type { Request, Response } from 'express';

import {
  getDesignSystemGitLab,
  getProject,
  getWorkspaceProjectByProjectId,
  getWorkspaceResourceByResourceId,
  type DesignSystemGitLabRow,
} from '../../../db.js';
import type { GitLabWorkspaceDestination } from '../../gitlab/workspace-destination.js';
import { designSystemCloneId, type DesignSystemGitLabRecord } from './layout.js';

type Db = Parameters<typeof getProject>[0];

export interface PersonalDesignSystemGitLabBinding {
  gitlab: GitLabProjectMetadata & { kind: 'design-system'; workspaceId: string };
  row: DesignSystemGitLabRow;
  workspaceId: string;
}

/**
 * The local binding of a design system in its owner's personal GitLab
 * namespace, or null when the hidden project, the `design_system_gitlab` row,
 * the hidden project's workspace binding and the canonical resource do not
 * all name the same personal workspace and repository.
 */
export function personalDesignSystemGitLabBinding(db: Db, designSystemId: string): PersonalDesignSystemGitLabBinding | null {
  const projectId = designSystemCloneId(designSystemId);
  const hidden = getProject(db, projectId);
  const gitlab = hidden?.metadata?.gitlab as GitLabProjectMetadata | undefined;
  const row = getDesignSystemGitLab(db, designSystemId);
  const backing = getWorkspaceProjectByProjectId(db, projectId);
  const canonical = getWorkspaceResourceByResourceId(db, 'design_system', `user:${designSystemId}`);
  const workspaceId = gitlab?.workspaceId;
  if (!hidden
    || hidden.designSystemId !== `user:${designSystemId}`
    || !gitlab || gitlab.provider !== 'gitlab'
    || (gitlab as { kind?: unknown }).kind !== 'design-system'
    || gitlab.namespaceKind !== 'personal'
    || (gitlab.groupId !== null && gitlab.groupId !== undefined)
    || typeof workspaceId !== 'string' || !workspaceId
    || !row
    || row.workspaceId !== workspaceId
    || row.gitlabProjectId !== gitlab.projectId
    || row.pathWithNamespace !== gitlab.pathWithNamespace
    || row.defaultBranch !== gitlab.defaultBranch
    || backing?.workspaceId !== workspaceId
    || backing.resourceState !== 'active'
    || backing.visibility !== 'personal'
    || canonical?.workspaceId !== workspaceId
    || canonical.resourceState !== 'active'
    || canonical.visibility !== 'personal') return null;
  return {
    gitlab: gitlab as PersonalDesignSystemGitLabBinding['gitlab'],
    row,
    workspaceId,
  };
}

type RequestedWorkspace = Pick<GitLabWorkspaceDestination, 'workspaceId' | 'workspaceMemberId' | 'workspaceType'>;

export interface DesignSystemGitLabAuthorityGateDeps {
  db: Db;
  /** Registry row read (runs the binding repair the registry already applies). */
  row: (designSystemId: string) => DesignSystemGitLabRow | null;
  /** The requester's fresh GitLab destination for a namespace (`gitLabDestinationForRequest`). */
  destinationFor: (req: Request, namespace: 'personal' | { groupId: number }, minAccessLevel: number) => Promise<GitLabWorkspaceDestination>;
  /** The requester's verified design-system workspace context, or null for a headerless request. */
  requestedContext: (req: Request) => Promise<RequestedWorkspace | null>;
  sendApiError: (res: Response, status: number, code: string, message: string, extra?: Record<string, unknown>) => void;
}

export type DesignSystemGitLabAuthorityGate = (
  req: Request,
  res: Response,
  ds: DesignSystemGitLabRecord,
  minAccessLevel: 20 | 30 | 40,
) => Promise<boolean>;

export function createDesignSystemGitLabAuthorityGate(deps: DesignSystemGitLabAuthorityGateDeps): DesignSystemGitLabAuthorityGate {
  const { db, sendApiError } = deps;

  async function personal(req: Request, res: Response, ds: DesignSystemGitLabRecord): Promise<boolean> {
    const binding = personalDesignSystemGitLabBinding(db, ds.designSystemId);
    if (!binding
      || binding.gitlab.projectId !== ds.metadata.gitlab.projectId
      || binding.gitlab.pathWithNamespace !== ds.metadata.gitlab.pathWithNamespace
      || binding.gitlab.defaultBranch !== ds.metadata.gitlab.defaultBranch
      || ds.metadata.gitlab.workspaceId !== binding.workspaceId) {
      sendApiError(res, 409, 'DS_GITLAB_AUTHORITY_STALE', 'the design system personal GitLab binding changed; refresh and try again');
      return false;
    }
    let destination: GitLabWorkspaceDestination;
    let requested: RequestedWorkspace | null;
    try {
      // GitLab decides access to the repository; the personal destination
      // carries no access floor of its own.
      destination = await deps.destinationFor(req, 'personal', 30);
      requested = await deps.requestedContext(req);
    } catch {
      sendApiError(res, 503, 'GITLAB_UNAVAILABLE', 'the personal GitLab namespace authority could not be refreshed', { retryable: true });
      return false;
    }
    if (!requested
      || requested.workspaceType !== 'personal'
      || destination.workspaceType !== 'personal'
      || requested.workspaceId !== destination.workspaceId
      || requested.workspaceMemberId !== destination.workspaceMemberId
      || destination.workspaceId !== binding.workspaceId) {
      sendApiError(res, 403, 'WORKSPACE_ACCESS_DENIED', 'this design system lives in another person\'s personal GitLab namespace; only its owner can use it here');
      return false;
    }
    // Re-read after the provider round trip: a concurrent move or unbind wins.
    const current = personalDesignSystemGitLabBinding(db, ds.designSystemId);
    if (!current
      || current.workspaceId !== destination.workspaceId
      || current.gitlab.projectId !== binding.gitlab.projectId
      || current.gitlab.pathWithNamespace !== binding.gitlab.pathWithNamespace
      || current.gitlab.defaultBranch !== binding.gitlab.defaultBranch) {
      sendApiError(res, 409, 'DS_GITLAB_AUTHORITY_STALE', 'the design system personal GitLab binding changed; refresh and try again');
      return false;
    }
    return true;
  }

  async function group(req: Request, res: Response, ds: DesignSystemGitLabRecord, minAccessLevel: 20 | 30 | 40): Promise<boolean> {
    const groupId = ds.metadata.gitlab.groupId;
    if (!Number.isSafeInteger(groupId) || (groupId ?? 0) <= 0) {
      sendApiError(res, 409, 'DS_GITLAB_AUTHORITY_STALE', 'the design system has no exact GitLab Group authority');
      return false;
    }
    try {
      const destination = await deps.destinationFor(req, { groupId: groupId! }, minAccessLevel);
      const requested = await deps.requestedContext(req);
      const hiddenBinding = getWorkspaceProjectByProjectId(db, ds.id);
      const canonical = getWorkspaceResourceByResourceId(db, 'design_system', `user:${ds.designSystemId}`);
      const row = deps.row(ds.designSystemId);
      const hidden = getProject(db, ds.id);
      const hiddenGitLab = hidden?.metadata?.gitlab as GitLabProjectMetadata | undefined;
      if (!requested
        || requested.workspaceId !== destination.workspaceId
        || requested.workspaceMemberId !== destination.workspaceMemberId
        || requested.workspaceType !== 'team'
        || destination.workspaceType !== 'team'
        || hidden?.designSystemId !== `user:${ds.designSystemId}`
        || hiddenGitLab?.provider !== 'gitlab'
        || (hiddenGitLab as { kind?: unknown } | undefined)?.kind !== 'design-system'
        || hiddenGitLab.namespaceKind !== 'group'
        || hiddenGitLab.namespaceId !== groupId
        || hiddenGitLab.groupId !== groupId
        || hiddenGitLab.workspaceId !== destination.workspaceId
        || hiddenGitLab.projectId !== ds.metadata.gitlab.projectId
        || hiddenGitLab.pathWithNamespace !== ds.metadata.gitlab.pathWithNamespace
        || hiddenGitLab.defaultBranch !== ds.metadata.gitlab.defaultBranch
        || ds.metadata.gitlab.workspaceId !== destination.workspaceId
        || row?.workspaceId !== destination.workspaceId
        || row.gitlabProjectId !== hiddenGitLab.projectId
        || row.pathWithNamespace !== hiddenGitLab.pathWithNamespace
        || row.defaultBranch !== hiddenGitLab.defaultBranch
        || hiddenBinding?.workspaceId !== destination.workspaceId
        || hiddenBinding.resourceState !== 'active'
        || hiddenBinding.visibility !== 'team'
        || canonical?.workspaceId !== destination.workspaceId
        || canonical.resourceState !== 'active'
        || canonical.visibility !== 'team') {
        sendApiError(res, 409, 'DS_GITLAB_AUTHORITY_STALE', 'the design system workspace or GitLab Group binding changed; refresh and try again');
        return false;
      }
      return true;
    } catch {
      sendApiError(res, 503, 'GITLAB_UNAVAILABLE', 'the GitLab Group authority could not be refreshed', { retryable: true });
      return false;
    }
  }

  return async (req, res, ds, minAccessLevel) => (
    ds.metadata.gitlab.namespaceKind === 'personal'
      ? personal(req, res, ds)
      : group(req, res, ds, minAccessLevel)
  );
}
