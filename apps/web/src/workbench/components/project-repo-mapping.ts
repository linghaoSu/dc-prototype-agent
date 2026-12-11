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

export async function fetchProjectRepoMapping(projectId: string): Promise<ProjectRepoMapping | null> {
  try {
    const resp = await fetch(`/api/projects/${encodeURIComponent(projectId)}/repo-mapping`, {
      credentials: 'same-origin',
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as { mapping?: Partial<ProjectRepoMapping> | null };
    if (!data.mapping) return null;
    const normalized = normalizeMapping(data.mapping);
    saveProjectRepoMapping(projectId, normalized);
    return normalized;
  } catch {
    return null;
  }
}

export async function persistProjectRepoMapping(
  projectId: string,
  mapping: ProjectRepoMapping,
): Promise<boolean> {
  saveProjectRepoMapping(projectId, mapping);
  try {
    const resp = await fetch(`/api/projects/${encodeURIComponent(projectId)}/repo-mapping`, {
      method: 'PUT',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mapping }),
    });
    return resp.ok;
  } catch {
    return false;
  }
}

export async function searchGitLabRepos(query: string): Promise<GitLabRepoSearchHit[]> {
  try {
    const qs = query.trim() ? `?search=${encodeURIComponent(query.trim())}&perPage=12` : '?perPage=12';
    const resp = await fetch(`/api/gitlab/repos${qs}`, { credentials: 'same-origin' });
    if (!resp.ok) return [];
    const data = (await resp.json()) as {
      repos?: Array<{ id?: number; pathWithNamespace?: string; path_with_namespace?: string; name?: string; webUrl?: string; web_url?: string }>;
      items?: Array<{ id?: number; pathWithNamespace?: string; path_with_namespace?: string; name?: string; webUrl?: string; web_url?: string }>;
    };
    const rows = Array.isArray(data.repos) ? data.repos : Array.isArray(data.items) ? data.items : [];
    const out: GitLabRepoSearchHit[] = [];
    for (const row of rows) {
      if (typeof row.id !== 'number' || !Number.isSafeInteger(row.id) || row.id <= 0) continue;
      const label = row.pathWithNamespace || row.path_with_namespace || row.name || `#${row.id}`;
      const webUrl = row.webUrl || row.web_url;
      out.push({ projectId: row.id, label, ...(webUrl ? { webUrl } : {}) });
    }
    return out;
  } catch {
    return [];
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
