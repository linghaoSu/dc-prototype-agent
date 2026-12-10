import type { DevTicketDraft } from '../types';

export type DevTicketModuleTag = DevTicketDraft['moduleTag'];

export interface RepoTargetEntry {
  projectId: number;
  label: string;
}

export type QaRepoMode = 'custom' | 'reuse_frontend' | 'reuse_backend';

export interface ProjectRepoMapping {
  frontend: RepoTargetEntry | null;
  backend: RepoTargetEntry | null;
  qaMode: QaRepoMode;
  qa: RepoTargetEntry | null;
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

export function loadProjectRepoMapping(projectId: string): ProjectRepoMapping {
  try {
    const raw = window.localStorage.getItem(`${STORAGE_PREFIX}${projectId}`);
    if (!raw) return emptyProjectRepoMapping();
    const parsed = JSON.parse(raw) as Partial<ProjectRepoMapping>;
    return {
      frontend: parsed.frontend && typeof parsed.frontend.projectId === 'number' ? parsed.frontend : null,
      backend: parsed.backend && typeof parsed.backend.projectId === 'number' ? parsed.backend : null,
      qaMode:
        parsed.qaMode === 'custom' || parsed.qaMode === 'reuse_frontend' || parsed.qaMode === 'reuse_backend'
          ? parsed.qaMode
          : 'reuse_frontend',
      qa: parsed.qa && typeof parsed.qa.projectId === 'number' ? parsed.qa : null,
    };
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
