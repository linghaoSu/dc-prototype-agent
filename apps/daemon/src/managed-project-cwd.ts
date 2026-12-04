import path from 'node:path';

/**
 * True when `cwd` is a daemon-managed project directory under PROJECTS_DIR
 * (= safe for the daemon to write into without risk of clobbering a
 * user-owned file). Git-linked projects whose cwd points at the user's own
 * repo, and the no-project fallback that resolves to PROJECT_ROOT, both
 * return false.
 */
export function isManagedProjectCwd(
  cwd: string | null | undefined,
  projectsDir: string,
): cwd is string {
  if (!cwd || typeof cwd !== 'string') return false;
  if (typeof projectsDir !== 'string' || projectsDir.length === 0) return false;
  if (cwd === projectsDir) return false; // PROJECTS_DIR root, not a project
  return cwd.startsWith(projectsDir + path.sep);
}
