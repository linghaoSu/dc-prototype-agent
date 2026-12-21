import type {
  ProjectRepoMapping, ProjectRepoMappingResponse, ProjectRepoMappingUpdate, RepoTargetEntry, WorkspaceCollabContext,
} from '@open-design/contracts';
import { workspaceProjectHeaders } from '../../collab/workspace-identity';
import { searchGitLabRepos as listRepositories, resolveGitLabReference } from '../../providers/gitlab-read';
import type { DevTicketDraft } from '../types';

export type DevTicketModuleTag = DevTicketDraft['moduleTag'];

export type { ProjectRepoMapping, RepoTargetEntry, QaRepoMode } from '@open-design/contracts';

export interface GitLabRepoSearchHit {
  projectId: number;
  label: string;
  webUrl?: string;
}

const STORAGE_PREFIX = 'wb:project-repo-mapping:';

export function emptyProjectRepoMapping(): ProjectRepoMapping {
  return {
    frontend: null,
    backend: null,
    qaMode: 'reuse_frontend',
    qa: null,
  };
}

function normalizeMapping(parsed: Partial<ProjectRepoMapping> | null | undefined): ProjectRepoMapping {
  if (!parsed) return emptyProjectRepoMapping();
  return {
    frontend: parsed.frontend && typeof parsed.frontend.projectId === 'number' ? parsed.frontend : null,
    backend: parsed.backend && typeof parsed.backend.projectId === 'number' ? parsed.backend : null,
    qaMode:
      parsed.qaMode === 'custom' || parsed.qaMode === 'reuse_frontend' || parsed.qaMode === 'reuse_backend'
        ? parsed.qaMode
        : 'reuse_frontend',
    qa: parsed.qa && typeof parsed.qa.projectId === 'number' ? parsed.qa : null,
  };
}

export function loadProjectRepoMapping(projectId: string): ProjectRepoMapping {
  try {
    const raw = window.localStorage.getItem(`${STORAGE_PREFIX}${projectId}`);
    if (!raw) return emptyProjectRepoMapping();
    return normalizeMapping(JSON.parse(raw) as Partial<ProjectRepoMapping>);
  } catch {
    return emptyProjectRepoMapping();
  }
}

export function saveProjectRepoMapping(projectId: string, mapping: ProjectRepoMapping): void {
  try {
    window.localStorage.setItem(`${STORAGE_PREFIX}${projectId}`, JSON.stringify(mapping));
  } catch {
    // Ignore storage quota errors
  }
}

export async function fetchProjectRepoMapping(
  projectId: string,
  context?: WorkspaceCollabContext | null,
): Promise<ProjectRepoMapping | null> {
  try {
    const resp = await fetch(`/api/projects/${encodeURIComponent(projectId)}/repo-mapping`, {
      credentials: 'same-origin', cache: 'no-store',
      ...(context && { headers: workspaceProjectHeaders(context) }),
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as ProjectRepoMappingResponse;
    return data && 'mapping' in data ? normalizeMapping(data.mapping) : null;
  } catch {
    return null;
  }
}

export async function persistProjectRepoMapping(
  projectId: string,
  mapping: ProjectRepoMapping,
  context?: WorkspaceCollabContext | null,
): Promise<ProjectRepoMapping | null> {
  try {
    const headers = new Headers(context ? workspaceProjectHeaders(context) : undefined);
    headers.set('Content-Type', 'application/json');
    const resp = await fetch(`/api/projects/${encodeURIComponent(projectId)}/repo-mapping`, {
      method: 'PUT', credentials: 'same-origin', headers,
      body: JSON.stringify({ mapping } satisfies ProjectRepoMappingUpdate),
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as ProjectRepoMappingResponse;
    return data.mapping ? normalizeMapping(data.mapping) : null;
  } catch {
    return null;
  }
}

export async function searchGitLabRepos(query: string): Promise<GitLabRepoSearchHit[]> {
  const reference = query.trim();
  const rows = reference.includes('/') || /^\d+$/.test(reference)
    ? [(await resolveGitLabReference(reference)).repository]
    : (await listRepositories(reference)).items;
  return rows.map(({ repositoryId, pathWithNamespace, webUrl }) => ({
    projectId: repositoryId, label: pathWithNamespace, webUrl,
  }));
}

export function resolveRepoForModule(
  mapping: ProjectRepoMapping,
  moduleTag: DevTicketModuleTag,
): RepoTargetEntry | null {
  if (moduleTag === 'frontend') return mapping.frontend;
  if (moduleTag === 'backend') return mapping.backend;
  if (mapping.qaMode === 'reuse_frontend') return mapping.frontend;
  if (mapping.qaMode === 'reuse_backend') return mapping.backend;
  return mapping.qa;
}
