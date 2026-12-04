// Document-first lifecycle — what the team-version machinery must know about
// requirements versions on a work line, read straight from git so publish can
// ask without the requirements service.

import { REQUIREMENTS_MAIN_ID, decodeRequirementsVersionFile, isValidRequirementId, parseRequirementsPath } from '@open-design/contracts';

import { splitNul, type GitTool } from '../project-history/git.js';
import { readBlob } from '../project-history/read.js';
import { listTreePaths, repoRunOpts, type RepoHandle } from '../project-history/repo.js';

/**
 * Pending requirements versions — of ANY requirement — on `ownHead` (present
 * there, absent from `teamHead`) that were submitted "through a review". A line carrying one must
 * reach the team version only through a review merge: any publish of that line
 * stops at the review instead of merging directly, so a confirmation the PM
 * asked to be reviewed is never confirmed by a plain Publish click.
 */
export async function pendingReviewRequirementsVersions(git: GitTool, repo: RepoHandle, ownHead: string, teamHead: string | null): Promise<Array<{ reqId: string; version: number }>> {
  const own = await listTreePaths(git, repo, ownHead);
  const team = teamHead ? await listTreePaths(git, repo, teamHead) : new Set<string>();
  const out: Array<{ reqId: string; version: number }> = [];
  for (const rel of own) {
    const parsed = parseRequirementsPath(rel);
    if (!parsed || parsed.kind !== 'version' || team.has(rel)) continue;
    try {
      const { buffer } = await readBlob(git, repo, ownHead, rel);
      const decoded = decodeRequirementsVersionFile(buffer.toString('utf8'), parsed.version, parsed.reqId);
      if (decoded && !decoded.tampered && decoded.record.request === 'review') out.push({ reqId: parsed.reqId, version: parsed.version! });
    } catch { /* unreadable: not a pending review */ }
  }
  return out.sort((a, b) => a.reqId.localeCompare(b.reqId) || a.version - b.version);
}

/** `path → blob` for every file under `docs/requirements/<reqId>/` (non-main) in `commit`, grouped by requirement. */
async function requirementDirs(git: GitTool, repo: RepoHandle, commit: string): Promise<Map<string, Map<string, string>>> {
  const out = new Map<string, Map<string, string>>();
  const r = await git.run('ls-tree', ['-r', '-z', '--end-of-options', commit], repoRunOpts(repo));
  for (const line of splitNul(r.stdout)) {
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const rel = line.slice(tab + 1);
    const match = /^docs\/requirements\/([^/]+)\//.exec(rel);
    if (!match || !isValidRequirementId(match[1]) || match[1] === REQUIREMENTS_MAIN_ID) continue;
    const blob = line.slice(0, tab).split(' ')[2] ?? '';
    if (!out.has(match[1]!)) out.set(match[1]!, new Map());
    out.get(match[1]!)!.set(rel, blob);
  }
  return out;
}

/**
 * Requirements created independently on BOTH the requester's line and the
 * team version since they diverged: `docs/requirements/<reqId>/` is absent at
 * the merge base and present (with different files) on both heads. Combining
 * them would fold two requirements into one — the team's `requirement.json`
 * and version files win the clash, the other side's draft overwrites or is
 * overwritten, and pages link to the wrong requirement. Ids are minted with a
 * random suffix so this is practically impossible; publish, update-from-team
 * and the clash resolver still refuse it (`REQ_ID_COLLISION`) instead of
 * combining silently. `main` is never a collision (it is the legacy document).
 */
export async function requirementIdCollisions(git: GitTool, repo: RepoHandle, mergeBase: string, ownHead: string, teamHead: string): Promise<string[]> {
  if (ownHead === teamHead) return [];
  const [base, own, team] = await Promise.all([requirementDirs(git, repo, mergeBase), requirementDirs(git, repo, ownHead), requirementDirs(git, repo, teamHead)]);
  const out: string[] = [];
  for (const [reqId, mine] of own) {
    const theirs = team.get(reqId);
    if (!theirs || base.has(reqId)) continue;
    const same = mine.size === theirs.size && [...mine].every(([rel, blob]) => theirs.get(rel) === blob);
    if (!same) out.push(reqId);
  }
  return out.sort();
}
