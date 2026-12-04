/**
 * Projects THIS user opened, newest first — the per-user signal behind the home
 * composer's 继续「X」 suggestion. A project's `updatedAt` cannot stand in: a
 * teammate's edit moves it too. Recorded in this browser when a project route
 * opens, keyed by workspace member (so two accounts on one browser, or two
 * workspaces of one account, never mix). Best-effort and small: 20 per key.
 */
const STORAGE_KEY = 'open-design:my-recent-projects:v1';
const MAX_PER_SCOPE = 20;
const MAX_SCOPES = 20;

type Store = Record<string, Array<{ id: string; at: number }>>;

/** One scope per signed-in member of a workspace; `local` without one. */
export function myRecentProjectsScope(
  context: { workspaceId: string; workspaceMemberId: string } | null | undefined,
): string {
  return context ? `${context.workspaceId}:${context.workspaceMemberId}` : 'local';
}

function read(): Store {
  if (typeof window === 'undefined') return {};
  try {
    const parsed = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? '{}') as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Store) : {};
  } catch {
    return {};
  }
}

export function recordMyProjectOpen(scope: string, projectId: string, now = Date.now()): void {
  if (typeof window === 'undefined' || !projectId) return;
  try {
    const store = read();
    const list = (Array.isArray(store[scope]) ? store[scope]! : []).filter((entry) => entry?.id !== projectId);
    store[scope] = [{ id: projectId, at: now }, ...list].slice(0, MAX_PER_SCOPE);
    const kept = Object.entries(store)
      .sort(([, a], [, b]) => (b[0]?.at ?? 0) - (a[0]?.at ?? 0))
      .slice(0, MAX_SCOPES);
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    /* storage full or blocked: the suggestion simply does not appear */
  }
}

/** Project ids this user opened in `scope`, newest first. */
export function readMyRecentProjects(scope: string): string[] {
  const list = read()[scope];
  return Array.isArray(list) ? list.map((entry) => entry?.id).filter((id): id is string => typeof id === 'string') : [];
}
