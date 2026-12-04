// F16 version contract — tag discovery and retraction for a design system that
// lives in GitLab. Runs on a repository that has JUST fetched `refs/tags/v*`
// with `--prune` (the daemon-only mirror, or a requester's clone through the
// after-fetch hook), so its local `v*` tags are GitLab's tags.
//
// Rules (one pass, idempotent):
// - A tag name is `v<semver>` or `v<n>`; its canonical version is the semver
//   (`v<n>` ≡ `<n>.0.0`). Annotated and lightweight tags are both accepted.
// - A NEW tag is a version (`current`) only when it peels to a commit reachable
//   from the team version (`refs/remotes/origin/<default>`), no other usable tag
//   already names the same canonical version (`v2` vs `v2.0.0`: the later one is
//   `invalid: duplicate`, never chosen), and its tree builds a valid package.
// - A KNOWN `current` tag that is gone (`deleted`) or now peels elsewhere
//   (`moved`) becomes `retracted`. The row — and its recorded commit and digest —
//   is kept; nothing ever re-points it. The mirror pins every recorded commit
//   under `refs/od-versions/<tag>` so a retracted version keeps resolving from
//   the daemon's object store.
// - A scan may only retract versions it could have observed: a row recorded or
//   updated at/after the start of the fetch that produced the scanned refs is
//   never retracted by that scan (the fetch may have pruned `refs/tags/v*`
//   before the publishing request pushed the tag). The next fetch judges it.
// - A version retracted as `deleted` whose tag is present again and peels to the
//   SAME recorded commit is `current` again (same commit ⇒ same tree ⇒ same
//   digest; nobody pinned to it is affected). This heals a false `deleted` from
//   any fetch race the rule above cannot see. `moved` stays retracted, and a tag
//   back at a different commit stays refused.
// - `latest_*` on the design-system row is the highest `current` version.
//
// The fetch refspec forces `+refs/tags/v*`; this pass is what makes that safe:
// the forced local ref is compared against the commit recorded the first time.

import {
  compareDesignSystemVersions,
  parseDesignSystemVersionTag,
  type DesignSystemGitLabLatest,
} from '@open-design/contracts';

import {
  getDesignSystemGitLab,
  getDesignSystemVersionRow,
  insertDesignSystemVersionRow,
  listDesignSystemVersionProposals,
  listDesignSystemVersionRows,
  repointInvalidDesignSystemVersionRow,
  setDesignSystemVersionRowState,
  upsertDesignSystemGitLab,
  type DesignSystemVersionRow,
} from '../../../db.js';
import { createDesignSystemVersion } from '../../design-runtime/design-system-version.js';
import { DS_TAG_NAME_RE, remoteTrackingRef } from '../../gitlab/refs.js';
import { GIT_TIMEOUTS, type GitTool } from '../../project-history/git.js';
import { repoRunOpts, type RepoHandle } from '../../project-history/repo.js';
import { latestFromRow, type DesignSystemGitLabRecord } from './layout.js';
import { packageFromTree } from './package-from-tree.js';

const SHA_RE = /^[0-9a-f]{40}$/u;
/** Daemon-only refs in the mirror that keep every recorded version commit alive. */
export const DS_VERSION_PIN_PREFIX = 'refs/od-versions/';

export interface TagDiscoveryInput {
  db: Parameters<typeof getDesignSystemGitLab>[0];
  git: GitTool;
  repo: RepoHandle;
  ds: Pick<DesignSystemGitLabRecord, 'designSystemId'> & { metadata: { gitlab: { defaultBranch: string } } };
  now: () => number;
  /**
   * When the fetch that produced `repo`'s `refs/tags/v*` started (same clock as
   * `now`). Rows recorded or updated at/after it were written after that fetch
   * may already have read GitLab's tags, so this scan cannot have observed them
   * and never retracts them.
   */
  fetchStartedAt: number;
  log?: (message: string) => void;
  /** Mirror only: pin recorded commits under `refs/od-versions/<tag>`. */
  pin?: boolean;
}

export interface TagDiscoveryResult {
  discovered: string[];
  retracted: string[];
  /** Versions retracted as `deleted` whose tag came back at the recorded commit. */
  reinstated: string[];
  invalid: string[];
  /** True when `latest_*` changed in this pass. */
  latestChanged: boolean;
  latest: DesignSystemGitLabLatest | null;
}

/** Peeled commit of `ref`, or null when it does not peel to a commit. */
async function peel(git: GitTool, repo: RepoHandle, ref: string): Promise<string | null> {
  const r = await git.run('rev-parse', ['--verify', '-q', '--end-of-options', `${ref}^{commit}`], { ...repoRunOpts(repo), okExitCodes: [0, 1, 128], timeoutMs: GIT_TIMEOUTS.read });
  const sha = r.stdout.toString('utf8').trim();
  return SHA_RE.test(sha) ? sha : null;
}

/** True / false when `commit` is / is not reachable from the team version; null when that cannot be told here. */
async function onTeamVersion(git: GitTool, repo: RepoHandle, commit: string, defaultBranch: string): Promise<boolean | null> {
  const team = await peel(git, repo, remoteTrackingRef(defaultBranch));
  if (!team) return null;
  const r = await git.run('merge-base', ['--is-ancestor', commit, team], { ...repoRunOpts(repo), okExitCodes: [0, 1, 128], timeoutMs: GIT_TIMEOUTS.read });
  return r.exitCode === 0 ? true : r.exitCode === 1 ? false : null;
}

/** Whether the object store still holds `commit`. */
export async function hasCommit(git: GitTool, repo: RepoHandle, commit: string): Promise<boolean> {
  if (!SHA_RE.test(commit)) return false;
  const r = await git.run('cat-file', ['-e', `${commit}^{commit}`], { ...repoRunOpts(repo), okExitCodes: [0, 1, 128], timeoutMs: GIT_TIMEOUTS.read });
  return r.exitCode === 0;
}

/** Local `refs/tags/v*` names of version grammar → raw object id. */
async function scanTags(git: GitTool, repo: RepoHandle): Promise<Array<{ tag: string; object: string }>> {
  const r = await git.run('for-each-ref', ['--format=%(refname) %(objectname)', 'refs/tags/'], { ...repoRunOpts(repo), timeoutMs: GIT_TIMEOUTS.read });
  const out: Array<{ tag: string; object: string }> = [];
  for (const line of r.stdout.toString('utf8').split('\n')) {
    const [ref, object] = line.trim().split(' ');
    if (!ref || !object || !ref.startsWith('refs/tags/')) continue;
    const tag = ref.slice('refs/tags/'.length);
    if (DS_TAG_NAME_RE.test(tag)) out.push({ tag, object });
  }
  return out;
}

/**
 * Seeds known rows for versions recorded before the version table existed:
 * the row's `latest_*` and every proposal this daemon tagged. Never overwrites.
 */
function backfill(input: TagDiscoveryInput): void {
  const { db, ds } = input;
  const row = getDesignSystemGitLab(db, ds.designSystemId);
  const at = input.now();
  if (row?.latestTag && row.latestVersion && row.latestCommit && SHA_RE.test(row.latestCommit)) {
    insertDesignSystemVersionRow(db, { designSystemId: ds.designSystemId, tag: row.latestTag, version: row.latestVersion, commit: row.latestCommit, digest: row.latestDigest, state: 'current', reason: null, discoveredAt: row.latestAt ?? at });
  }
  for (const p of listDesignSystemVersionProposals(db, ds.designSystemId)) {
    if (p.state !== 'tagged' || !p.tagCommit || !SHA_RE.test(p.tagCommit)) continue;
    if (getDesignSystemVersionRow(db, ds.designSystemId, `v${p.version}`)) continue;
    insertDesignSystemVersionRow(db, { designSystemId: ds.designSystemId, tag: `v${p.version}`, version: p.version, commit: p.tagCommit, digest: null, state: 'current', reason: null, discoveredAt: p.updatedAt });
  }
}

async function digestOf(input: TagDiscoveryInput, commit: string, version: string): Promise<string | null> {
  try {
    const tree = await packageFromTree(input.git, input.repo, commit, { designSystemId: input.ds.designSystemId, version });
    return createDesignSystemVersion(tree.pkg).digest;
  } catch (err) {
    input.log?.(`[ds-versions] ${input.ds.designSystemId}: version ${version} does not build a package: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

function usableVersionTaken(rows: Map<string, DesignSystemVersionRow>, version: string, exceptTag: string): boolean {
  for (const r of rows.values()) if (r.tag !== exceptTag && r.version === version && r.state !== 'invalid') return true;
  return false;
}

type Verdict = { state: 'current'; reason: null; digest: string } | { state: 'invalid'; reason: string; digest: null };

/** Validation of a tag at `commit`; null when this repository cannot tell yet (no team version fetched). */
async function evaluate(input: TagDiscoveryInput, rows: Map<string, DesignSystemVersionRow>, tag: string, version: string, commit: string): Promise<Verdict | null> {
  const reachable = await onTeamVersion(input.git, input.repo, commit, input.ds.metadata.gitlab.defaultBranch);
  if (reachable === null) return null;
  if (!reachable) return { state: 'invalid', reason: 'not-on-team-version', digest: null };
  if (usableVersionTaken(rows, version, tag)) return { state: 'invalid', reason: 'duplicate', digest: null };
  const digest = await digestOf(input, commit, version);
  return digest ? { state: 'current', reason: null, digest } : { state: 'invalid', reason: 'package-invalid', digest: null };
}

/**
 * Invariant: a scan may only retract versions it could have observed. A row
 * written at/after the fetch began may postdate the refs this scan reads (a
 * racing fetch pruned the tag before the publishing request pushed it).
 */
export function observableByScan(row: Pick<DesignSystemVersionRow, 'discoveredAt' | 'updatedAt'>, fetchStartedAt: number): boolean {
  return Math.max(row.discoveredAt, row.updatedAt) < fetchStartedAt;
}

/** The highest `current` version, under the one total order. */
export function highestCurrent(rows: Iterable<DesignSystemVersionRow>): DesignSystemVersionRow | null {
  let best: DesignSystemVersionRow | null = null;
  for (const r of rows) {
    if (r.state !== 'current' || !r.digest) continue;
    if (!best || compareDesignSystemVersions(r.version, best.version) > 0) best = r;
  }
  return best;
}

/** Recomputes `latest_*` from the version rows; returns whether it changed. */
export function recomputeLatest(db: TagDiscoveryInput['db'], designSystemId: string, now: number): { changed: boolean; latest: DesignSystemGitLabLatest | null } {
  const row = getDesignSystemGitLab(db, designSystemId);
  if (!row) return { changed: false, latest: null };
  const best = highestCurrent(listDesignSystemVersionRows(db, designSystemId));
  const same = best ? row.latestTag === best.tag && row.latestCommit === best.commit && row.latestVersion === best.version && row.latestDigest === best.digest : row.latestTag === null && row.latestVersion === null;
  if (same) return { changed: false, latest: latestFromRow(row) };
  const next = upsertDesignSystemGitLab(db, best
    ? { designSystemId, latestVersion: best.version, latestTag: best.tag, latestCommit: best.commit, latestDigest: best.digest, latestAt: row.latestTag === best.tag ? row.latestAt : best.discoveredAt, latestStale: false, updatedAt: now }
    : { designSystemId, latestVersion: null, latestTag: null, latestCommit: null, latestDigest: null, latestAt: null, latestStale: false, updatedAt: now });
  return { changed: true, latest: latestFromRow(next) };
}

export async function syncDesignSystemVersionTags(input: TagDiscoveryInput): Promise<TagDiscoveryResult> {
  const { db, git, repo, ds } = input;
  const id = ds.designSystemId;
  backfill(input);
  const at = input.now();
  const scanned = await scanTags(git, repo);
  const present = new Map<string, string | null>();
  for (const { tag } of scanned) present.set(tag, await peel(git, repo, `refs/tags/${tag}`));
  const rows = new Map(listDesignSystemVersionRows(db, id).map((r) => [r.tag, r] as const));
  const result: TagDiscoveryResult = { discovered: [], retracted: [], reinstated: [], invalid: [], latestChanged: false, latest: null };

  // Known tags: a current one that is gone or re-pointed is retracted (the row and its commit stay).
  for (const r of rows.values()) {
    const peeled = present.get(r.tag);
    if (r.state === 'current') {
      const gone = !present.has(r.tag) || peeled !== r.commit;
      if (gone && !observableByScan(r, input.fetchStartedAt)) {
        input.log?.(`[ds-versions] ${id}: ${r.tag} was recorded after this fetch began; the next fetch decides`);
      } else if (!present.has(r.tag)) {
        setDesignSystemVersionRowState(db, { designSystemId: id, tag: r.tag, state: 'retracted', reason: 'deleted', at });
        rows.set(r.tag, { ...r, state: 'retracted', reason: 'deleted', updatedAt: at });
        result.retracted.push(r.tag);
      } else if (peeled !== r.commit) {
        setDesignSystemVersionRowState(db, { designSystemId: id, tag: r.tag, state: 'retracted', reason: 'moved', at });
        rows.set(r.tag, { ...r, state: 'retracted', reason: 'moved', updatedAt: at });
        result.retracted.push(r.tag);
      } else if (!r.digest) {
        // A backfilled row without a digest: compute it from the recorded commit.
        const digest = await digestOf(input, r.commit, r.version);
        if (digest) {
          setDesignSystemVersionRowState(db, { designSystemId: id, tag: r.tag, state: 'current', reason: null, digest, at });
          rows.set(r.tag, { ...r, digest, updatedAt: at });
        }
      }
    } else if (r.state === 'retracted' && r.reason === 'deleted' && peeled === r.commit) {
      // A false `deleted` (the tag was only missing from a racing fetch): the same commit is the same version.
      const digest = r.digest ?? await digestOf(input, r.commit, r.version);
      setDesignSystemVersionRowState(db, { designSystemId: id, tag: r.tag, state: 'current', reason: null, digest, at });
      rows.set(r.tag, { ...r, state: 'current', reason: null, digest, updatedAt: at });
      result.reinstated.push(r.tag);
    } else if (r.state === 'invalid' && peeled && (peeled !== r.commit || r.reason === 'not-on-team-version')) {
      // Never a version (nobody can be pinned to it): re-evaluated when it names another commit, or when the
      // team version may have caught up with a tag pushed ahead of its branch.
      const verdict = await evaluate(input, rows, r.tag, r.version, peeled);
      if (!verdict || (verdict.state === 'invalid' && peeled === r.commit && verdict.reason === r.reason)) continue;
      if (repointInvalidDesignSystemVersionRow(db, { designSystemId: id, tag: r.tag, commit: peeled, ...verdict, at })) {
        rows.set(r.tag, { ...r, commit: peeled, ...verdict, updatedAt: at });
        if (verdict.state === 'current') result.discovered.push(r.tag);
      }
    }
  }

  // New tags, in ref-name order (so `v2` is seen before `v2.0.0` in the same pass).
  for (const { tag, object } of scanned) {
    if (rows.has(tag)) continue;
    const parsed = parseDesignSystemVersionTag(tag);
    if (!parsed) continue;
    const commit = present.get(tag) ?? null;
    const record = (state: 'current' | 'invalid', reason: string | null, sha: string, digest: string | null) => {
      const row: DesignSystemVersionRow = { designSystemId: id, tag, version: parsed.version, commit: sha, digest, state, reason, discoveredAt: at, updatedAt: at };
      if (insertDesignSystemVersionRow(db, row)) rows.set(tag, row);
      (state === 'current' ? result.discovered : result.invalid).push(tag);
    };
    if (!commit) {
      if (SHA_RE.test(object)) record('invalid', 'not-a-commit', object, null);
      continue;
    }
    const verdict = await evaluate(input, rows, tag, parsed.version, commit);
    if (!verdict) continue; // this repository cannot tell yet; a later fetch decides
    record(verdict.state, verdict.reason, commit, verdict.digest);
  }

  // Mirror: keep every recorded version commit reachable from a daemon-only ref.
  if (input.pin) {
    for (const r of rows.values()) {
      if (r.state === 'invalid' || !(await hasCommit(git, repo, r.commit))) continue;
      try {
        await git.run('update-ref', [`${DS_VERSION_PIN_PREFIX}${r.tag}`, r.commit], { ...repoRunOpts(repo), timeoutMs: GIT_TIMEOUTS.read });
      } catch (err) {
        input.log?.(`[ds-versions] ${id}: could not keep ${r.tag}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  const latest = recomputeLatest(db, id, at);
  result.latestChanged = latest.changed;
  result.latest = latest.latest;
  if (result.discovered.length || result.retracted.length || result.reinstated.length || result.invalid.length) {
    input.log?.(`[ds-versions] ${id}: tags — new ${result.discovered.join(',') || '-'}; withdrawn ${result.retracted.join(',') || '-'}; restored ${result.reinstated.join(',') || '-'}; invalid ${result.invalid.join(',') || '-'}`);
  }
  return result;
}
