import { getWorkspaceProjectByProjectId } from '../db.js';

type SqliteDb = Parameters<typeof getWorkspaceProjectByProjectId>[0];

export type RunWorkspaceScope = Readonly<{
  schemaVersion: 1;
  projectId: string;
  workspaceId: string;
  workspaceMemberId?: string | null;
  source: 'persisted_project_binding';
}>;

/** Freeze the project's persisted workspace binding for the lifetime of a run. */
export function pinRunWorkspaceScopeForProject(
  db: SqliteDb,
  projectId: string,
): RunWorkspaceScope | null {
  const normalizedProjectId = projectId.trim();
  if (!normalizedProjectId) return null;
  const binding = getWorkspaceProjectByProjectId(db, normalizedProjectId);
  const workspaceId =
    typeof binding?.workspaceId === 'string' && binding.workspaceId.trim()
      ? binding.workspaceId.trim()
      : null;
  if (!workspaceId) return null;
  return Object.freeze({
    schemaVersion: 1,
    projectId: normalizedProjectId,
    workspaceId,
    workspaceMemberId: binding?.createdByWorkspaceMemberId?.trim() || null,
    source: 'persisted_project_binding',
  });
}
