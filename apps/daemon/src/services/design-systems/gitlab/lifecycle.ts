import { lstatSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import type { GitLabProjectMetadata } from '@open-design/contracts';
import {
  assertNoProjectGitLabRelocation,
  deleteDesignSystemGitLab,
  deleteProject,
  deleteProjectGitLabScaffold,
  deleteProjectGitLabSync,
  deleteWorkspaceProject,
  deleteWorkspaceResourceByResourceId,
  getDesignSystemGitLab,
  getProject,
  getProjectGitLabScaffold,
  getProjectGitLabRelocation,
  getWorkspaceProjectByProjectId,
  getWorkspaceResourceByResourceId,
  listDesignSystemGitLab,
  updateProject,
  upsertDesignSystemGitLab,
} from '../../../db.js';
import { teamResourceWorkspaceRoot } from '../../../collab/team-resource-materialization.js';
import { workspaceTeamDesignSystemBindingResourceId } from '../../../design-systems/workspace-team-binding.js';
import { cloneRootFor } from '../../gitlab/layout.js';
import { isValidHubUserId } from '../../user-runtime-homes.js';
import { designSystemCloneId, designSystemIdFromCloneId } from './layout.js';
import { recoverDesignSystemCatalogue } from './catalogue-refresh.js';

type Db = Parameters<typeof getProject>[0];
interface BindingDeps {
  db: Db;
  /** `RUNTIME_DATA_DIR/design-systems`; the data root is its parent. */
  userDesignSystemsRoot: string;
  gitlabUrl?: () => string | null;
  log?: (message: string) => void;
}

/**
 * Daemon-side remnants of a deleted GitLab design system: the bare tag mirror
 * `design-systems/gitlab/<id>.git` and every user's `clones/ds-<id>{,.git}`.
 * The provider repository is never touched.
 */
async function removeDesignSystemGitLabRemnants(deps: BindingDeps, id: string): Promise<void> {
  const projectId = designSystemCloneId(id);
  const dataDir = path.dirname(deps.userDesignSystemsRoot);
  await rm(path.join(deps.userDesignSystemsRoot, 'gitlab', `${id}.git`), { recursive: true, force: true });
  const users = await readdir(path.join(dataDir, 'users'), { withFileTypes: true }).catch(() => []);
  for (const user of users) {
    if (!user.isDirectory() || !isValidHubUserId(user.name)) continue;
    const { root, gitDir } = cloneRootFor(dataDir, user.name, projectId);
    await rm(gitDir, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
}

function hasCatalogue(root: string, id: string): boolean {
  try {
    return lstatSync(path.join(root, id)).isDirectory()
      && lstatSync(path.join(root, id, 'DESIGN.md')).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Local evidence repairs legacy identity; namespace IDs remain provider-verified facts. */
export function repairDesignSystemGitLabBinding(deps: BindingDeps, id: string): void {
  const projectId = designSystemCloneId(id);
  const project = getProject(deps.db, projectId);
  const gitlab = project?.metadata?.gitlab as GitLabProjectMetadata | undefined;
  if (!project || (project.designSystemId && project.designSystemId !== `user:${id}`) || gitlab?.provider !== 'gitlab') return;
  if (getProjectGitLabRelocation(deps.db, projectId)) return;
  const canonical = getWorkspaceResourceByResourceId(deps.db, 'design_system', `user:${id}`);
  const workspaceId = canonical?.workspaceId ?? gitlab.workspaceId ?? '';
  const root = deps.userDesignSystemsRoot;
  if (!hasCatalogue(root, id) && !(workspaceId && hasCatalogue(teamResourceWorkspaceRoot(root, workspaceId), id))) return;
  const scaffold = getProjectGitLabScaffold(deps.db, projectId);
  const row = getDesignSystemGitLab(deps.db, id);
  if (!row && !scaffold) return;
  const projectIdValue = scaffold?.state === 'ready' ? scaffold.gitlabProjectId ?? gitlab.projectId : gitlab.projectId;
  const namespacePath = scaffold?.state === 'ready' ? scaffold.pathWithNamespace ?? gitlab.pathWithNamespace : gitlab.pathWithNamespace;
  // A READY scaffold is the authority for the repository it created; a
  // binding that never learned it (projectId 0, empty path) cannot fetch or push.
  const identityMissing = scaffold?.state === 'ready'
    && (!(gitlab.projectId > 0) || !gitlab.pathWithNamespace)
    && projectIdValue > 0 && Boolean(namespacePath);
  const base = deps.gitlabUrl?.()?.replace(/\/+$/u, '') ?? '';
  deps.db.transaction(() => {
    if (identityMissing || project.designSystemId !== `user:${id}` || project.metadata?.kind !== 'design-system' || (gitlab as { kind?: string }).kind !== 'design-system') {
      updateProject(deps.db, projectId, { designSystemId: `user:${id}`, metadata: {
        ...project.metadata, kind: 'design-system', gitlab: {
          ...gitlab,
          kind: 'design-system',
          ...(identityMissing ? {
            projectId: projectIdValue,
            pathWithNamespace: namespacePath,
            ...(!gitlab.webUrl && base ? { webUrl: `${base}/${namespacePath}` } : {}),
          } : {}),
        },
      }, updatedAt: project.updatedAt });
    }
    if (!row || row.gitlabProjectId <= 0 || !row.pathWithNamespace) {
      upsertDesignSystemGitLab(deps.db, { designSystemId: id, gitlabProjectId: projectIdValue,
        pathWithNamespace: namespacePath, defaultBranch: gitlab.defaultBranch,
        workspaceId: row?.workspaceId ?? workspaceId, updatedAt: scaffold?.updatedAt ?? project.updatedAt });
    }
  })();
}

/** Deletes local GitLab DS state only; the provider repository and per-user clones stay untouched. */
export async function deleteDesignSystemGitLabBinding(
  deps: BindingDeps,
  id: string,
  bindingResourceId = `user:${id}`,
): Promise<boolean> {
  const row = getDesignSystemGitLab(deps.db, id);
  if (!row) return false;
  const canonicalId = `user:${id}`;
  const teamId = workspaceTeamDesignSystemBindingResourceId(row.workspaceId, canonicalId);
  if (bindingResourceId !== canonicalId && bindingResourceId !== teamId) return false;
  const canonical = getWorkspaceResourceByResourceId(deps.db, 'design_system', canonicalId);
  const ownsCanonical = !canonical || canonical.workspaceId === row.workspaceId;
  if (bindingResourceId === canonicalId && !ownsCanonical) return false;
  const projectId = designSystemCloneId(id);
  assertNoProjectGitLabRelocation(deps.db, projectId);
  const project = getProject(deps.db, projectId);
  if (ownsCanonical) await rm(path.join(deps.userDesignSystemsRoot, id), { recursive: true, force: true });
  if (row.workspaceId) await rm(path.join(teamResourceWorkspaceRoot(deps.userDesignSystemsRoot, row.workspaceId), id), { recursive: true, force: true });
  deps.db.transaction(() => {
    const backing = getWorkspaceProjectByProjectId(deps.db, projectId);
    if (!project || project.designSystemId === canonicalId && (!backing || backing.workspaceId === row.workspaceId)) {
      if (backing) deleteWorkspaceProject(deps.db, backing.workspaceId, projectId);
      deleteProject(deps.db, projectId);
    }
    // Proposals and upgrade jobs go with the registry row.
    deleteDesignSystemGitLab(deps.db, id);
    deleteProjectGitLabScaffold(deps.db, projectId);
    deleteProjectGitLabSync(deps.db, projectId);
    if (ownsCanonical) deleteWorkspaceResourceByResourceId(deps.db, 'design_system', canonicalId);
    deleteWorkspaceResourceByResourceId(deps.db, 'design_system', teamId);
  })();
  try {
    await removeDesignSystemGitLabRemnants(deps, id);
  } catch (error) {
    (deps.log ?? ((m: string) => console.warn(m)))(`[ds-gitlab] ${id}: could not remove local clones or mirror: ${(error as Error).message}`);
  }
  return true;
}

/** Startup reconciliation is local-only and safe to repeat after an interrupted delete. */
export async function repairDesignSystemGitLabBindings(deps: BindingDeps): Promise<void> {
  for (const row of listDesignSystemGitLab(deps.db)) {
    if (getProjectGitLabRelocation(deps.db, designSystemCloneId(row.designSystemId))) continue;
    await recoverDesignSystemCatalogue(deps.userDesignSystemsRoot, row.designSystemId);
    if (row.workspaceId) await recoverDesignSystemCatalogue(teamResourceWorkspaceRoot(deps.userDesignSystemsRoot, row.workspaceId), row.designSystemId);
    const canonicalId = `user:${row.designSystemId}`;
    const canonical = getWorkspaceResourceByResourceId(deps.db, 'design_system', canonicalId);
    const team = getWorkspaceResourceByResourceId(deps.db, 'design_system', workspaceTeamDesignSystemBindingResourceId(row.workspaceId, canonicalId));
    const ownsCanonical = !canonical || canonical.workspaceId === row.workspaceId;
    // A missing catalogue directory is recoverable (the next fetch refreshes it
    // from the repository); only a binding whose Workspace resource is gone is
    // an orphan. Unbinding on a transiently absent directory destroyed live
    // GitLab design systems (B15).
    if (![canonical, team].some(binding => binding?.workspaceId === row.workspaceId && binding.resourceState !== 'deleted')) {
      await deleteDesignSystemGitLabBinding(deps, row.designSystemId, ownsCanonical ? canonicalId : workspaceTeamDesignSystemBindingResourceId(row.workspaceId, canonicalId));
    }
  }
  const projects = deps.db.prepare("SELECT id FROM projects WHERE id LIKE 'ds-%'").all() as { id: string }[];
  for (const project of projects) {
    const id = designSystemIdFromCloneId(project.id);
    if (id) repairDesignSystemGitLabBinding(deps, id);
  }
}

export interface DesignSystemGitLabDeleteGateDeps {
  db: Db;
  /** The verified Workspace context of the request (role included); null when it has none. */
  workspaceRole: (req: unknown) => Promise<{ workspaceId: string; role: 'owner' | 'admin' | 'member' } | null>;
  /** The requester's live access level on the GitLab repository (requester's own lease); null = not a member. */
  repositoryAccessLevel: (req: unknown, gitlabProjectId: number, backingProjectId: string) => Promise<number | null>;
}

export class DesignSystemGitLabDeleteError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: Record<string, unknown>;
  constructor(code: string, status: number, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'DesignSystemGitLabDeleteError';
    this.code = code;
    this.status = status;
    if (details) this.details = details;
  }
}

/**
 * B15 — deleting a design system that lives in GitLab removes it for the whole
 * team, so it needs the authority of the other destructive GitLab actions:
 * Maintainer on the repository (checked live with the requester's own lease)
 * or owner/admin of the Workspace that holds it. Resolves for a design system
 * that does not live in GitLab.
 */
export function createDesignSystemGitLabDeleteGate(deps: DesignSystemGitLabDeleteGateDeps) {
  return async (req: unknown, id: string): Promise<void> => {
    const bare = id.startsWith('user:') ? id.slice('user:'.length) : id;
    const row = getDesignSystemGitLab(deps.db, bare);
    if (!row) return;
    const workspace = await deps.workspaceRole(req);
    if (workspace && workspace.workspaceId === row.workspaceId && (workspace.role === 'owner' || workspace.role === 'admin')) return;
    if (row.gitlabProjectId > 0) {
      let level: number | null;
      try {
        level = await deps.repositoryAccessLevel(req, row.gitlabProjectId, designSystemCloneId(bare));
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        if (code === 'GITLAB_ACTOR_REQUIRED' || code === 'GITLAB_SCOPE_REQUIRED') throw error;
        throw new DesignSystemGitLabDeleteError('GITLAB_UNAVAILABLE', 503, 'GitLab could not confirm your access to this design system; try again', { retryable: true });
      }
      if ((level ?? 0) >= 40) return;
    }
    throw new DesignSystemGitLabDeleteError('GITLAB_MAINTAINER_REQUIRED', 403, 'deleting a design system in GitLab needs a Maintainer of its repository or a workspace owner or admin');
  };
}
