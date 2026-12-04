// Document-first lifecycle — the one invariant every project write path obeys.
//
// A confirmed (or pending) requirements version, `docs/requirements/v<n>.md`,
// changes ONLY through the requirements service (confirm, re-confirm of a
// pending version, withdraw). Every other path that writes, removes or carries
// project files must leave it exactly as it is:
//
//   - the file API (write, upload, rename, delete)        routes/project/index.ts
//   - agent runs (reverted at run end)                    project-spec revertUnmanagedWrites
//   - project version history restore (whole project)     project-history restore plan
//   - copying pages from another work line                gitlab/work.ts copyPages
//   - clash resolution (team side wins, never combined)   gitlab/resolve.ts
//   - deleting a folder that holds one                     routes/project/index.ts (409)
//   - duplicating a project (the copy starts with none:    routes/project/index.ts
//     its confirmations were not made in it; the working
//     draft `docs/requirements.md` is copied)
//
// Version status is derived from these files (see contracts
// `requirements-doc.ts`), so a path that deleted or rewrote one would silently
// un-confirm a document or confirm text nobody confirmed.
//
// Many requirements (`specs/current/multi-requirements.md`): the same holds
// for every requirement's version files (`docs/requirements/<reqId>/v<n>.md`)
// and for its metadata (`docs/requirements/<reqId>/requirement.json`), which
// only the requirements service writes (create / rename / archive). The
// working drafts stay ordinary files; which drafts a scoped run may write is
// the run-end write scope (`runtimes/run-end-hooks.ts`).

import { promises as fs } from 'node:fs';
import path from 'node:path';

import { REQUIREMENTS_ROOT_DIR, isRequirementsMetaPath, isRequirementsVersionPath } from '@open-design/contracts';

/** True when `rel` is a requirements version or metadata file only the requirements service may change. */
export function isProtectedRequirementsPath(rel: unknown): boolean {
  return typeof rel === 'string' && (isRequirementsVersionPath(rel) || isRequirementsMetaPath(rel));
}

/** Drops entries whose path (or rename source) is protected. */
export function withoutProtectedRequirementsPaths<T>(items: readonly T[], pathsOf: (item: T) => ReadonlyArray<string | null | undefined>): T[] {
  return items.filter((item) => !pathsOf(item).some((p) => isProtectedRequirementsPath(p)));
}

/** Duplicating a project: drafts and metadata travel, confirmed versions never do (they were not confirmed in the copy). */
export function withoutRequirementsVersionPaths<T>(items: readonly T[], pathsOf: (item: T) => ReadonlyArray<string | null | undefined>): T[] {
  return items.filter((item) => !pathsOf(item).some((p) => typeof p === 'string' && isRequirementsVersionPath(p)));
}

/**
 * True when deleting (or moving) `folder` would take a requirement with it:
 * the folder is the requirements root, a requirement's directory or an
 * ancestor of them, and a version file or a `requirement.json` of some
 * requirement is on disk below it. Requirements are archived, never deleted.
 */
export async function folderHoldsProtectedRequirements(projectDir: string, folder: unknown): Promise<boolean> {
  if (typeof folder !== 'string') return false;
  const normalized = folder.replace(/\\/g, '/').replace(/^\/+/, '').replace(/^(\.\/)+/, '').replace(/\/+$/, '');
  const coversRoot = normalized === '' || normalized === '.' || REQUIREMENTS_ROOT_DIR === normalized || REQUIREMENTS_ROOT_DIR.startsWith(`${normalized}/`);
  const inside = normalized.startsWith(`${REQUIREMENTS_ROOT_DIR}/`) ? normalized : null;
  if (!coversRoot && !inside) return false;
  const scan = async (relDir: string, depth: number): Promise<boolean> => {
    let entries: Array<{ name: string; isDirectory(): boolean }>;
    try { entries = await fs.readdir(path.join(projectDir, ...relDir.split('/')), { withFileTypes: true }); } catch { return false; }
    for (const entry of entries) {
      const rel = `${relDir}/${entry.name}`;
      if (isProtectedRequirementsPath(rel)) return true;
      if (entry.isDirectory() && depth > 0 && (await scan(rel, depth - 1))) return true;
    }
    return false;
  };
  // Version files sit at most one directory below the requirements root.
  return scan(inside ?? REQUIREMENTS_ROOT_DIR, inside ? 0 : 1);
}
