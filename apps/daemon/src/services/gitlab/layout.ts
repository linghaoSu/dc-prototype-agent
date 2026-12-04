// F14c §4.1 — the ONE owner of the per-user clone layout. Both the clone
// service (writes) and the project-history reader (`classifyGitLab`) derive
// work-tree and git-dir paths from here, so a layout change cannot desync
// history from clones. Pure path math; ids validated; no I/O.

import path from 'node:path';

import { isSafeId } from '../../projects.js';
import { ProjectHistoryError } from '../project-history/git.js';
import { isValidHubUserId } from '../user-runtime-homes.js';

export interface CloneLayout {
  /** Work tree (rw-mounted into the subject), never contains `.git`. */
  root: string;
  /** Git dir, 0700, daemon-only sibling: `<root>.git`. */
  gitDir: string;
}

/** `users/<hubUserId>/clones/<projectId>{,.git}`. */
export function cloneRootFor(dataDir: string, hubUserId: string, projectId: string): CloneLayout {
  if (!isValidHubUserId(hubUserId)) throw new ProjectHistoryError('GITLAB_ACTOR_REQUIRED', 403, 'run actor hubUserId is not a valid path segment');
  if (!isSafeId(projectId)) throw new Error('invalid project id');
  const clones = path.join(dataDir, 'users', hubUserId, 'clones');
  return { root: path.join(clones, projectId), gitDir: path.join(clones, `${projectId}.git`) };
}

/** `cwd` is a per-user clone work tree under `dataDir` (delivery-target classification, routes/runs.ts #33). */
export function isUserCloneCwd(cwd: string, dataDir: string): boolean {
  const rel = path.relative(path.resolve(dataDir), path.resolve(cwd)).split(path.sep);
  return rel.length === 4 && rel[0] === 'users' && rel[2] === 'clones' && !rel[3]!.endsWith('.git') && isSafeId(rel[3]!);
}
