// F14h §2.1 / §3.1 — the daemon-side registry of GitLab-backed design systems:
// the hidden `ds-<id>` project row the F14c/F14d services key on, the
// `design_system_gitlab` row, and the read model (`DesignSystemGitLabMetadata`)
// the catalogue exposes. Creation runs the F14d scaffold machine with
// `kind:'design-system'` (+`protect_tags`) and reports through
// `design-system-scaffold-changed`; the row is never written by a client body.

import type { DesignSystemGitLabMetadata, DesignSystemScaffoldChangedSsePayload, GitLabProjectMetadata } from '@open-design/contracts';

import type { RunActor } from '../../../auth/principal.js';
import {
  ensureWorkspaceProject,
  getDesignSystemGitLab,
  getProject,
  getWorkspaceProjectByProjectId,
  getWorkspaceResourceByResourceId,
  insertProject,
  listDesignSystemGitLab,
  rebindWorkspaceProject,
  rebindWorkspaceResource,
  updateProject,
  upsertDesignSystemGitLab,
  type DesignSystemGitLabRow,
} from '../../../db.js';
import type { GitLabProjectRecord } from '../../gitlab/clone.js';
import type { GitLabWorkspaceDestination } from '../../gitlab/workspace-destination.js';
import {
  ScaffoldError,
  SCAFFOLD_SLUG_RE,
  type ScaffoldInput,
  type ScaffoldService,
  type ScaffoldStore,
} from '../../gitlab/scaffold-index.js';
import { ProjectHistoryError } from '../../project-history/git.js';
import { repairDesignSystemGitLabBinding } from './lifecycle.js';
import {
  designSystemCloneId,
  designSystemIdFromCloneId,
  designSystemRecordFrom,
  latestFromRow,
  type DesignSystemGitLabRecord,
} from './layout.js';

export interface DesignSystemGitLabRegistryDeps {
  db: Parameters<typeof getDesignSystemGitLab>[0];
  scaffold: Pick<ScaffoldService, 'start' | 'retry'>;
  scaffoldStore: Pick<ScaffoldStore, 'begin' | 'fail' | 'get'>;
  titleFor: (designSystemId: string) => string;
  emit: (payload: DesignSystemScaffoldChangedSsePayload) => void;
  now?: () => number;
  userDesignSystemsRoot?: string;
  /** Instance base URL used to backfill a repaired binding's webUrl. */
  gitlabUrl?: () => string | null;
}

export interface DesignSystemGitLabRegistry {
  /** The DS record (row + read model), or null when `id` does not live in GitLab. */
  record(designSystemId: string): DesignSystemGitLabRecord | null;
  row(designSystemId: string): DesignSystemGitLabRow | null;
  /** The catalogue read model for `id` (null for a non-GitLab DS). */
  metadata(designSystemId: string): DesignSystemGitLabMetadata | null;
  /** Rows of one workspace (panel root / `updates`). */
  list(workspaceId?: string): DesignSystemGitLabRow[];
  /**
   * §3.1 — registers the hidden project row + the DS row and starts the
   * scaffold (detached; progress on `design-system-scaffold-changed`).
   */
  create(actor: RunActor, input: { designSystemId: string; title: string; groupId: number; destination: GitLabWorkspaceDestination; source?: { workspaceId: string }; slug: string; templateFiles: Array<{ name: string; content: string | Buffer }> }): Promise<DesignSystemGitLabMetadata>;
  retry(actor: RunActor, designSystemId: string): Promise<DesignSystemGitLabMetadata>;
  /** Called by the scaffold `emit` for a `ds-<id>` project: mirrors the row's projectId and re-emits as a DS event. */
  onScaffoldEvent(projectId: string, payload: { type: string; state?: string; step?: string; code?: string | null; at?: number }): void;
}

export function createDesignSystemGitLabRegistry(deps: DesignSystemGitLabRegistryDeps): DesignSystemGitLabRegistry {
  const now = deps.now ?? Date.now;

  function hiddenProject(designSystemId: string): GitLabProjectRecord | null {
    const project = getProject(deps.db, designSystemCloneId(designSystemId)) as { id: string; metadata?: Record<string, unknown> | null } | null | undefined;
    if (!project) return null;
    const g = project.metadata?.gitlab as GitLabProjectMetadata | undefined;
    if (!g || g.provider !== 'gitlab') return null;
    return project as unknown as GitLabProjectRecord;
  }

  function row(designSystemId: string): DesignSystemGitLabRow | null {
    if (deps.userDesignSystemsRoot) repairDesignSystemGitLabBinding({ db: deps.db, userDesignSystemsRoot: deps.userDesignSystemsRoot, ...(deps.gitlabUrl ? { gitlabUrl: deps.gitlabUrl } : {}) }, designSystemId);
    return getDesignSystemGitLab(deps.db, designSystemId);
  }

  function record(designSystemId: string): DesignSystemGitLabRecord | null {
    const r = row(designSystemId);
    const project = hiddenProject(designSystemId);
    if (!r || !project) return null;
    const g = project.metadata.gitlab;
    // The row learns the numeric id when `create_repo` completes; until then the project row is the truth.
    const synced = r.gitlabProjectId === g.projectId && r.pathWithNamespace === g.pathWithNamespace ? r : { ...r, gitlabProjectId: g.projectId, pathWithNamespace: g.pathWithNamespace };
    return designSystemRecordFrom(synced, { webUrl: g.webUrl, groupId: g.groupId ?? null, namespaceKind: g.namespaceKind, namespaceId: g.namespaceId, visibility: g.visibility, scaffold: g.scaffold ?? { state: 'ready', step: 'probe_pages', code: null, attempt: 1, updatedAt: r.updatedAt }, title: deps.titleFor(designSystemId) });
  }

  function metadata(designSystemId: string): DesignSystemGitLabMetadata | null {
    const rec = record(designSystemId);
    const r = row(designSystemId);
    if (!rec || !r) return null;
    const g = rec.metadata.gitlab;
    return {
      provider: 'gitlab', kind: 'design-system', backingProjectId: rec.id, projectId: g.projectId, pathWithNamespace: g.pathWithNamespace, webUrl: g.webUrl, defaultBranch: g.defaultBranch,
      groupId: g.groupId ?? null, workspaceId: r.workspaceId, visibility: g.visibility, scaffold: g.scaffold!, latest: latestFromRow(r),
    };
  }

  async function create(actor: RunActor, input: { designSystemId: string; title: string; groupId: number; destination: GitLabWorkspaceDestination; source?: { workspaceId: string }; slug: string; templateFiles: Array<{ name: string; content: string | Buffer }> }): Promise<DesignSystemGitLabMetadata> {
    const cloneId = designSystemCloneId(input.designSystemId);
    const at = now();
    const { destination } = input;
    if (destination.workspaceType !== 'team') {
      throw new ProjectHistoryError('WORKSPACE_ACCESS_DENIED', 403, 'a GitLab Group design system must belong to its exact team workspace');
    }
    if (!actor.gitlab) {
      throw new ScaffoldError('GITLAB_ACTOR_REQUIRED', 403, 'this action needs a signed-in GitLab identity');
    }
    if (!SCAFFOLD_SLUG_RE.test(input.slug)) {
      throw new ScaffoldError('BAD_REQUEST', 400, 'invalid project slug', { slug: input.slug });
    }
    const scaffoldInput: ScaffoldInput = {
      namespace: { groupId: input.groupId },
      slug: input.slug,
      templateFiles: input.templateFiles,
      kind: 'design-system',
    };
    const gitlab: GitLabProjectMetadata & { kind: 'design-system' } = {
      provider: 'gitlab', kind: 'design-system', projectId: 0, pathWithNamespace: '', webUrl: '', defaultBranch: 'main', visibility: null,
      namespaceKind: 'group', namespaceId: input.groupId, groupId: input.groupId, workspaceId: destination.workspaceId, pagesMode: 'none', pagesUrl: null,
      scaffold: { state: 'pending', step: 'verify_access', code: null, attempt: 1, updatedAt: at }, scaffoldedBy: actor.hubUserId,
    } as GitLabProjectMetadata & { kind: 'design-system' };
    deps.db.transaction(() => {
      let canonicalBinding = getWorkspaceResourceByResourceId(deps.db, 'design_system', `user:${input.designSystemId}`);
      if (input.source) {
        if (!canonicalBinding
          || canonicalBinding.workspaceId !== input.source.workspaceId
          || canonicalBinding.resourceState !== 'active') {
          throw new ProjectHistoryError('WORKSPACE_ACCESS_DENIED', 403, 'the design-system source workspace changed; refresh and try again');
        }
        rebindWorkspaceResource(deps.db, 'design_system', `user:${input.designSystemId}`, {
          workspaceId: destination.workspaceId,
          visibility: 'team',
          resourceState: 'active',
          createdByWorkspaceMemberId: destination.workspaceMemberId,
          updatedByWorkspaceMemberId: destination.workspaceMemberId,
          resourceHubResourceId: null,
          cloudTombstonedAt: null,
          syncState: 'local_only',
          updatedAt: at,
        });
        canonicalBinding = getWorkspaceResourceByResourceId(deps.db, 'design_system', `user:${input.designSystemId}`);
      }
      if (!canonicalBinding
        || canonicalBinding.workspaceId !== destination.workspaceId
        || canonicalBinding.resourceState !== 'active') {
        throw new ProjectHistoryError('WORKSPACE_ACCESS_DENIED', 403, 'the design system and GitLab Group must have the same exact workspace owner');
      }
      const existingProject = getProject(deps.db, cloneId) as {
        id: string;
        designSystemId?: string | null;
        metadata?: Record<string, unknown> | null;
      } | null | undefined;
      const canonicalDesignSystemId = `user:${input.designSystemId}`;
      if (existingProject) {
        const existingBinding = getWorkspaceProjectByProjectId(deps.db, cloneId);
        const sourceMatches = input.source
          ? existingBinding?.workspaceId === input.source.workspaceId
          : existingBinding?.workspaceId === destination.workspaceId;
        if (existingProject.designSystemId !== canonicalDesignSystemId
          || existingBinding?.resourceState !== 'active'
          || !sourceMatches) {
          throw new ProjectHistoryError(
            'DESIGN_SYSTEM_GITLAB_BACKING_CONFLICT',
            409,
            'the canonical design-system backing project changed; refresh and try again',
          );
        }
        updateProject(deps.db, cloneId, {
          name: input.title,
          designSystemId: canonicalDesignSystemId,
          metadata: {
            ...(existingProject.metadata ?? {}),
            kind: 'design-system',
            name: input.title,
            gitlab,
            history: { mode: 'gitlab' },
          },
          updatedAt: at,
        });
        rebindWorkspaceProject(deps.db, cloneId, {
          workspaceId: destination.workspaceId,
          visibility: 'team',
          resourceState: 'active',
          createdByWorkspaceMemberId: destination.workspaceMemberId,
          updatedByWorkspaceMemberId: destination.workspaceMemberId,
          resourceHubResourceId: null,
          cloudTombstonedAt: null,
          syncState: 'local_only',
          updatedAt: at,
        });
      } else {
        insertProject(deps.db, {
          id: cloneId,
          name: input.title,
          designSystemId: canonicalDesignSystemId,
          metadata: {
            kind: 'design-system',
            importedFrom: 'design-system',
            entryFile: 'DESIGN.md',
            sourceFileName: canonicalDesignSystemId,
            name: input.title,
            gitlab,
            history: { mode: 'gitlab' },
          },
          createdAt: at,
          updatedAt: at,
        });
        ensureWorkspaceProject(deps.db, {
          projectId: cloneId,
          workspaceId: destination.workspaceId,
          visibility: 'team',
          resourceState: 'active',
          createdByWorkspaceMemberId: destination.workspaceMemberId,
          updatedByWorkspaceMemberId: destination.workspaceMemberId,
          syncState: 'local_only',
          createdAt: at,
          updatedAt: at,
        });
      }
      const hiddenBinding = getWorkspaceProjectByProjectId(deps.db, cloneId);
      if (!hiddenBinding
        || hiddenBinding.workspaceId !== destination.workspaceId
        || hiddenBinding.visibility !== 'team'
        || hiddenBinding.resourceState !== 'active') {
        throw new ProjectHistoryError('WORKSPACE_ACCESS_DENIED', 403, 'the design-system backing project could not be bound to its exact workspace');
      }
      upsertDesignSystemGitLab(deps.db, { designSystemId: input.designSystemId, gitlabProjectId: 0, pathWithNamespace: '', defaultBranch: 'main', workspaceId: destination.workspaceId, updatedAt: at });
      // Persist the sealed retry plan in the same transaction as the registry,
      // hidden project, and Workspace bindings. A store failure now rolls the
      // whole registration back instead of leaving an un-retryable orphan.
      deps.scaffoldStore.begin(cloneId, at, scaffoldInput);
    })();
    // `start` persists the sealed input and launches the detached machine before
    // it resolves. Await that hand-off so validation/store failures reach the
    // caller as retryable API errors instead of leaving an orphaned `pending`
    // design system behind. The GitLab work itself still runs in the background.
    try {
      await deps.scaffold.start(actor, cloneId, scaffoldInput);
    } catch {
      // `begin` is already durable. Preserve the canonical target and expose a
      // normal Retry surface even if the in-process launcher hand-off fails.
      const row = deps.scaffoldStore.get(cloneId);
      const step = (row?.step ?? 'verify_access') as DesignSystemGitLabMetadata['scaffold']['step'];
      deps.scaffoldStore.fail(cloneId, step, 'SCAFFOLD_FAILED', now());
      deps.emit({
        type: 'design-system-scaffold-changed',
        designSystemId: input.designSystemId,
        state: 'failed',
        step,
        code: 'SCAFFOLD_FAILED',
        at: now(),
      });
    }
    return metadata(input.designSystemId)!;
  }

  async function retry(actor: RunActor, designSystemId: string): Promise<DesignSystemGitLabMetadata> {
    const cloneId = designSystemCloneId(designSystemId);
    if (!row(designSystemId) || !hiddenProject(designSystemId)) {
      throw new ProjectHistoryError('DS_NOT_GITLAB', 409, 'this design system does not live in GitLab');
    }
    await deps.scaffold.retry(actor, cloneId);
    return metadata(designSystemId)!;
  }

  function onScaffoldEvent(projectId: string, payload: { type: string; state?: string; step?: string; code?: string | null; at?: number }): void {
    const designSystemId = designSystemIdFromCloneId(projectId);
    if (!designSystemId) return;
    const project = hiddenProject(designSystemId);
    const r = row(designSystemId);
    if (!project || !r) return;
    const g = project.metadata.gitlab;
    if (g.projectId > 0 && (r.gitlabProjectId !== g.projectId || r.pathWithNamespace !== g.pathWithNamespace)) {
      upsertDesignSystemGitLab(deps.db, { designSystemId, gitlabProjectId: g.projectId, pathWithNamespace: g.pathWithNamespace, defaultBranch: g.defaultBranch, updatedAt: now() });
    }
    if (payload.type !== 'scaffold-changed') return;
    deps.emit({ type: 'design-system-scaffold-changed', designSystemId, state: (payload.state ?? 'pending') as DesignSystemGitLabMetadata['scaffold']['state'], step: (payload.step ?? 'verify_access') as DesignSystemGitLabMetadata['scaffold']['step'], code: payload.code ?? null, at: payload.at ?? now() });
  }

  return { record, row, metadata, list: (workspaceId) => listDesignSystemGitLab(deps.db, workspaceId), create, retry, onScaffoldEvent };
}
