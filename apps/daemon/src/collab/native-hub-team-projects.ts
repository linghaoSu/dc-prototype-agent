import type { ProjectMetadata, TeamProject } from '@open-design/contracts';
import type {
  UpsertNativeHubTeamProjectInput,
  NativeHubTeamProjectCatalogClient,
  NativeHubTeamProjectRecord,
  NativeHubTeamProjectSyncState,
} from '../integrations/native-hub-team-projects.js';
import { createNativeHubCommandRunner, runNativeHubCommand } from '../integrations/native-hub-command.js';
import { cloneResourceHubPrincipal, resourceHubAuthorityPartitionKey, resourceHubSessionReader, type ResourceHubPrincipal } from './resource-principal.js';
import { createSwrCache, type SwrCache } from './swr-cache.js';
import { workspaceContextSourceIsHub } from './workspace-context-source.js';

const PROJECT_RESOURCE_PREFIX = 'project-';

export type RunNativeHubTeamProjects = (
  args: string[],
  workspaceId?: string,
) => Promise<string>;

interface NativeHubTeamProjectCatalogOptions {
  run?: RunNativeHubTeamProjects;
}

export interface NativeHubTeamProjectCatalog {
  list(workspaceId: string): Promise<TeamProject[]>;
  get(projectId: string, workspaceId: string): Promise<TeamProject | null>;
  upsert(input: {
    projectId: string;
    resourceId?: string;
    displayName?: string | null;
    syncState?: 'pending_upload' | 'syncing' | 'synced' | 'failed';
    lastSyncedVersionId?: string | null;
    metadata?: Record<string, unknown> | null;
  }, principal?: ResourceHubPrincipal | null): Promise<void>;
  remove(projectId: string, principal?: ResourceHubPrincipal | null): Promise<void>;
}

export interface ScopedNativeHubTeamProjectCatalogClientCache
  extends NativeHubTeamProjectCatalogClient {
  /**
   * Invalidate one verified principal, or every principal when a caller only
   * knows that the shared catalog changed (for example after an unshare or a
   * hub event).
   */
  invalidate(principal?: ResourceHubPrincipal): void;
  /** Invalidate every member-scoped entry for one exact Workspace. */
  invalidateWorkspace(workspaceId: string): void;
}

type TeamProjectWire = {
  projectId?: unknown;
  resourceId?: unknown;
  ownerMemberId?: unknown;
  displayName?: unknown;
  syncState?: unknown;
  lastSyncedVersionId?: unknown;
  publishedVersionId?: unknown;
  metadata?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
};

type TeamProjectsListWire = {
  workspaceId?: unknown;
  projects?: unknown;
};

export function projectResourceId(projectId: string): string {
  return `${PROJECT_RESOURCE_PREFIX}${projectId}`;
}

export function createNativeHubTeamProjectCatalog(
  options: NativeHubTeamProjectCatalogOptions = {},
): NativeHubTeamProjectCatalog {
  const run = options.run ?? defaultRunNativeHubTeamProjects;

  async function runJson<T>(
    args: string[],
    workspaceId: string,
  ): Promise<T> {
    const stdout = await run(args, workspaceId);
    const trimmed = stdout.trim();
    if (!trimmed) return {} as T;
    return JSON.parse(trimmed) as T;
  }

  async function list(workspaceId: string): Promise<TeamProject[]> {
    const resolvedWorkspaceId = requireWorkspaceId(workspaceId);
    const stdout = await run(['list'], resolvedWorkspaceId);
    const payload = stdout.trim()
      ? JSON.parse(stdout.trim()) as TeamProjectsListWire
      : {};
    return Array.isArray(payload.projects)
      ? payload.projects.map(toTeamProject).filter((project): project is TeamProject => project != null)
      : [];
  }

  return {
    list,

    async get(projectId, workspaceId): Promise<TeamProject | null> {
      const resolvedWorkspaceId = requireWorkspaceId(workspaceId);
      try {
        const payload = await runJson<TeamProjectWire>([
          'get',
          projectId,
          '--json',
        ], resolvedWorkspaceId);
        return toTeamProject(payload);
      } catch (error) {
        if (isAuthoritativeTeamProjectNotFound(error)) return null;
        throw error;
      }
    },

    async upsert(input, principal): Promise<void> {
      const run = nativeTeamRunnerFor(principal, options.run);
      const workspaceId = requirePrincipalWorkspaceId(principal);
      const args = [
        'upsert',
        input.projectId,
        '--resource-id',
        input.resourceId ?? projectResourceId(input.projectId),
      ];
      if (input.displayName?.trim()) args.push('--display-name', input.displayName.trim());
      if (input.syncState) args.push('--sync-state', input.syncState);
      if (input.lastSyncedVersionId?.trim()) {
        args.push('--last-synced-version-id', input.lastSyncedVersionId.trim());
      }
      if (input.metadata && Object.keys(input.metadata).length > 0) {
        args.push('--metadata-json', JSON.stringify(input.metadata));
      }
      await run(args, workspaceId);
    },

    async remove(projectId, principal): Promise<void> {
      const run = nativeTeamRunnerFor(principal, options.run);
      const workspaceId = requirePrincipalWorkspaceId(principal);
      await run(['remove', projectId], workspaceId);
    },
  };
}

export function createNativeHubTeamProjectCatalogClient(
  options: NativeHubTeamProjectCatalogOptions = {},
): NativeHubTeamProjectCatalogClient {
  async function runJson<T>(args: string[], workspaceId: string, principal: ResourceHubPrincipal): Promise<T> {
    const stdout = await nativeTeamRunnerFor(principal, options.run)(args, workspaceId);
    const trimmed = stdout.trim();
    if (!trimmed) return {} as T;
    return JSON.parse(trimmed) as T;
  }

  return {
    async list(principal): Promise<NativeHubTeamProjectRecord[]> {
      // Capture before the first await so another tab cannot retarget this request.
      const workspaceId = principal.teamId.trim();
      if (!workspaceId) throw new Error('explicit workspace scope is required');
      const payload = await runJson<TeamProjectsListWire>(['list'], workspaceId, principal);
      if (!Array.isArray(payload.projects)) {
        throw new Error('incomplete team project catalog: projects are missing');
      }
      const records = payload.projects.map((project) =>
        toNativeHubTeamProjectRecord(project),
      );
      if (records.some((project) => project == null)) {
        throw new Error('incomplete team project catalog: invalid project row');
      }
      const completeRecords = records as NativeHubTeamProjectRecord[];
      if (completeRecords.some((project) => project.workspaceId !== workspaceId)) {
        throw new Error('incomplete team project catalog: workspace mismatch');
      }
      return completeRecords;
    },

    async upsert(
      input: UpsertNativeHubTeamProjectInput,
      principal,
    ): Promise<NativeHubTeamProjectRecord | null> {
      const run = nativeTeamRunnerFor(principal, options.run);
      const workspaceId = principal.teamId.trim();
      if (!workspaceId) throw new Error('explicit workspace scope is required');
      const args = [
        'upsert',
        input.projectId,
        '--resource-id',
        input.resourceId,
      ];
      if (input.displayName?.trim()) args.push('--display-name', input.displayName.trim());
      if (input.syncState) args.push('--sync-state', input.syncState);
      if (input.lastSyncedVersionId?.trim()) {
        args.push('--last-synced-version-id', input.lastSyncedVersionId.trim());
      }
      const stdout = await run(args, workspaceId);
      return toNativeHubTeamProjectRecord(JSON.parse(stdout.trim()) as unknown);
    },
  };
}

function assertCapturedCatalogPrincipalLive(principal: ResourceHubPrincipal): void {
  const readSession = resourceHubSessionReader(principal);
  if (readSession) {
    if (!readSession()) throw new Error('a native Hub user session is required');
  } else if (process.env.OD_MULTI_USER === '1') {
    throw new Error('captured native Hub authority is required');
  }
}

/**
 * Short-lived read cache for request-scoped project catalogs.
 *
 * One cache instance is created per complete principal identity. The fetcher
 * closes over that immutable principal, so a daemon-wide Workspace switch can
 * neither change the Hub request nor place one member's response in another's entry.
 */
export function createScopedNativeHubTeamProjectCatalogClientCache(
  client: NativeHubTeamProjectCatalogClient,
  freshMs = 3000,
): ScopedNativeHubTeamProjectCatalogClientCache {
  const lists = new Map<string, SwrCache<NativeHubTeamProjectRecord[]>>();
  const workspaceIds = new Map<string, string>();
  const scopeKey = (principal: ResourceHubPrincipal): string =>
    JSON.stringify([
      principal.teamId,
      principal.memberId,
      principal.role,
      principal.lifecycleState,
      principal.workspaceType ?? null,
      resourceHubAuthorityPartitionKey(principal),
    ]);

  const invalidate = (principal?: ResourceHubPrincipal): void => {
    if (principal) {
      const key = scopeKey(principal);
      lists.get(key)?.invalidate();
      lists.delete(key);
      workspaceIds.delete(key);
      return;
    }
    for (const list of lists.values()) list.invalidate();
    lists.clear();
    workspaceIds.clear();
  };

  const invalidateWorkspace = (workspaceIdInput: string): void => {
    const workspaceId = workspaceIdInput.trim();
    if (!workspaceId) return;
    for (const [key, cachedWorkspaceId] of workspaceIds) {
      if (cachedWorkspaceId !== workspaceId) continue;
      lists.get(key)?.invalidate();
      lists.delete(key);
      workspaceIds.delete(key);
    }
  };

  return {
    async list(principal) {
      assertCapturedCatalogPrincipalLive(principal);
      const key = scopeKey(principal);
      let list = lists.get(key);
      if (!list) {
        const capturedPrincipal = cloneResourceHubPrincipal(principal);
        list = createSwrCache(
          async () => {
            assertCapturedCatalogPrincipalLive(capturedPrincipal);
            const projects = await client.list(capturedPrincipal);
            assertCapturedCatalogPrincipalLive(capturedPrincipal);
            return projects;
          },
          () => key,
          freshMs,
        );
        lists.set(key, list);
        workspaceIds.set(key, capturedPrincipal.teamId);
      }
      const projects = await list();
      assertCapturedCatalogPrincipalLive(principal);
      return projects;
    },
    async upsert(input, principal) {
      const result = await client.upsert(input, principal);
      invalidate(principal);
      return result;
    },
    invalidate,
    invalidateWorkspace,
  };
}

export function createNativeHubTeamProjectCatalogClientFromEnv(
  options: NativeHubTeamProjectCatalogOptions = {},
): NativeHubTeamProjectCatalogClient | null {
  return shouldUseNativeHubTeamProjectCatalog()
    ? createNativeHubTeamProjectCatalogClient(options)
    : null;
}

export function createNativeHubTeamProjectCatalogFromEnv(
  options: NativeHubTeamProjectCatalogOptions = {},
): NativeHubTeamProjectCatalog | null {
  return shouldUseNativeHubTeamProjectCatalog()
    ? createNativeHubTeamProjectCatalog(options)
    : null;
}

export function shouldUseNativeHubTeamProjectCatalog(env: NodeJS.ProcessEnv = process.env): boolean {
  if (workspaceContextSourceIsHub(env)) return true;
  const explicitTransport = env.OD_TEAM_PROJECTS_TRANSPORT?.trim();
  if (explicitTransport) return explicitTransport === 'hub';
  return env.OD_RESOURCE_TRANSPORT?.trim() === 'hub';
}

function toTeamProject(input: unknown): TeamProject | null {
  if (!input || typeof input !== 'object') return null;
  const record = input as TeamProjectWire;
  // The published ref is the durable read boundary. A failed newer sync must
  // not hide the last successfully published version.
  if (!hasReadablePublishedVersion(record)) {
    return null;
  }
  if (
    typeof record.projectId !== 'string' ||
    typeof record.ownerMemberId !== 'string' ||
    typeof record.createdAt !== 'string'
  ) {
    return null;
  }
  const project: TeamProject = {
    projectId: record.projectId,
    ownerMemberId: record.ownerMemberId,
    sharedAt: record.createdAt,
  };
  if (typeof record.displayName === 'string' && record.displayName.trim()) {
    project.name = record.displayName.trim();
  }
  const metadata = recordObject(record.metadata);
  if (metadata) {
    if (typeof metadata.skillId === 'string') project.skillId = metadata.skillId;
    if (typeof metadata.designSystemId === 'string') project.designSystemId = metadata.designSystemId;
    const projectMetadata = recordObject(metadata.metadata);
    if (projectMetadata) project.metadata = projectMetadata as unknown as ProjectMetadata;
    if (typeof metadata.createdAt === 'number') project.createdAt = metadata.createdAt;
    if (typeof metadata.updatedAt === 'number') project.updatedAt = metadata.updatedAt;
  }
  if (typeof record.updatedAt === 'string') {
    const updatedAt = Date.parse(record.updatedAt);
    if (Number.isFinite(updatedAt) && project.updatedAt === undefined) project.updatedAt = updatedAt;
  }
  const createdAt = Date.parse(record.createdAt);
  if (Number.isFinite(createdAt) && project.createdAt === undefined) project.createdAt = createdAt;
  return project;
}

function toNativeHubTeamProjectRecord(input: unknown): NativeHubTeamProjectRecord | null {
  if (!input || typeof input !== 'object') return null;
  const record = input as TeamProjectWire & {
    id?: unknown;
    workspaceId?: unknown;
    access?: unknown;
    lastSyncedVersionId?: unknown;
  };
  if (
    typeof record.id !== 'string' ||
    typeof record.workspaceId !== 'string' ||
    typeof record.projectId !== 'string' ||
    typeof record.resourceId !== 'string' ||
    typeof record.ownerMemberId !== 'string' ||
    typeof record.syncState !== 'string' ||
    typeof record.createdAt !== 'string' ||
    typeof record.updatedAt !== 'string'
  ) {
    return null;
  }
  const access = record.access && typeof record.access === 'object' && !Array.isArray(record.access)
    ? record.access as Partial<NativeHubTeamProjectRecord['access']>
    : {};
  const metadata = recordObject(record.metadata);
  const originProjectUpdatedAt = metadata?.updatedAt;
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    projectId: record.projectId,
    resourceId: record.resourceId,
    ownerMemberId: record.ownerMemberId,
    displayName: typeof record.displayName === 'string' ? record.displayName : null,
    syncState: toNativeHubSyncState(record.syncState),
    lastSyncedVersionId: typeof record.lastSyncedVersionId === 'string' ? record.lastSyncedVersionId : null,
    ...(Object.hasOwn(record, 'publishedVersionId')
      ? {
          publishedVersionId:
            typeof record.publishedVersionId === 'string' && record.publishedVersionId.trim()
              ? record.publishedVersionId.trim()
              : null,
        }
      : {}),
    createdAt: record.createdAt,
    originProjectUpdatedAt:
      typeof originProjectUpdatedAt === 'number' && Number.isFinite(originProjectUpdatedAt)
        ? originProjectUpdatedAt
        : null,
    updatedAt: record.updatedAt,
    access: {
      canView: access.canView ?? true,
      canComment: access.canComment ?? true,
      canEdit: access.canEdit ?? false,
      frozen: access.frozen ?? false,
    },
  };
}

function hasReadablePublishedVersion(record: TeamProjectWire): boolean {
  return typeof record.publishedVersionId === 'string'
    && record.publishedVersionId.trim().length > 0;
}

function toNativeHubSyncState(value: string): NativeHubTeamProjectSyncState {
  if (value === 'syncing' || value === 'synced' || value === 'failed') return value;
  return 'pending_upload';
}

function recordObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function isAuthoritativeTeamProjectNotFound(error: unknown): boolean {
  return errorMessage(error).includes('team_project_not_found');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function requireWorkspaceId(workspaceId: string): string {
  const exactWorkspaceId = workspaceId.trim();
  if (!exactWorkspaceId) {
    throw new Error('explicit workspace scope is required');
  }
  return exactWorkspaceId;
}

function requirePrincipalWorkspaceId(
  principal: ResourceHubPrincipal | null | undefined,
): string {
  return requireWorkspaceId(principal?.teamId ?? '');
}

const defaultRunNativeHubTeamProjects: RunNativeHubTeamProjects = (args, workspaceId) =>
  runNativeHubCommand('team-projects', args, workspaceId);

function nativeTeamRunnerFor(principal: ResourceHubPrincipal | null | undefined, injected?: RunNativeHubTeamProjects): RunNativeHubTeamProjects {
  if (injected) return injected;
  const reader = resourceHubSessionReader(principal);
  if (reader) {
    const native = createNativeHubCommandRunner({ readSession: reader });
    return (args, workspaceId) => native('team-projects', args, workspaceId);
  }
  if (process.env.OD_MULTI_USER === '1') return async () => { throw new Error('captured native Hub authority is required'); };
  return defaultRunNativeHubTeamProjects;
}
