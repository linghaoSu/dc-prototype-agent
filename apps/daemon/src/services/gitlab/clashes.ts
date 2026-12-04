// F14g §3 / §4.3 — the clash engine. Pure plumbing over the requester's own
// clone: `computeMergeTree` (lifted from F14d publish.ts), `classifyClashes`
// (three `ls-tree` lookups per clashed path + the recorded prompt behind each
// side), `buildStagingTree` (merge-tree's raw tree with EVERY clash path
// overwritten by a chosen blob id — K1 — through `writeTreeFromEntries`, K2),
// and the two K1 scans. Nothing here reads the work tree, hashes a file from
// disk for `mine`/`theirs`, or moves a ref other than `refs/od-staging/<uuid>`
// (the caller performs the CAS `update-ref`; this module only asserts the
// grammar). Vocabulary on the wire: clash / your work / team version.

import type { PromptRef, ResolutionClash, ResolutionClashKind, ResolutionPick, ResolutionSide } from '@open-design/contracts';

import { GIT_TIMEOUTS, GitCommandError, ProjectHistoryError, literalPathspec, splitNul, type GitTool } from '../project-history/git.js';
import { parseCommitMessage, stripPromptMarkup, firstSentence } from '../project-history/message.js';
import { BLOB_MAX_BYTES, actorFromCommit, listTreeEntries, treeEntry, type RawCommit, type ReadDeps, type TreeEntry } from '../project-history/read.js';
import { repoRunOpts, writeTreeFromEntries, type RepoHandle, type TreeEntryInput } from '../project-history/repo.js';

export const STAGING_REF_RE = /^refs\/od-staging\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
export const STAGING_REF_PREFIX = 'refs/od-staging/';

export function stagingRefFor(sessionId: string): string {
  const ref = `${STAGING_REF_PREFIX}${sessionId}`;
  if (!STAGING_REF_RE.test(ref)) throw new ProjectHistoryError('RESOLVE_ENGINE_INVARIANT', 500, 'staging ref grammar refused');
  return ref;
}

/** K1 belt-and-braces: a conflict marker at the start of a line. */
export const MARKER_RE = /^(?:<{7}|={7}|>{7}|\|{7})(?: |$)/mu;

export class ResolveEngineError extends ProjectHistoryError {
  constructor(code: 'RESOLVE_ENGINE_INVARIANT' | 'GITLAB_CONFLICTS_GIT_TOO_OLD', status: number, message: string, details?: Record<string, unknown>) {
    super(code, status, message, details);
    this.name = 'ResolveEngineError';
  }
}

/** `publish.ts:81` kindOf — kept in one place for both callers. */
export function fileKindOf(p: string): ResolutionClash['fileKind'] {
  if (/\.html?$/iu.test(p)) return 'page';
  if (/\.(?:css|js|mjs|ts|tsx|jsx|json|md)$/iu.test(p)) return 'code';
  return 'asset';
}

const BINARY_EXT_RE = /\.(?:png|jpe?g|gif|webp|avif|mp4|mov|webm|mp3|wav|m4a|woff2?|ttf|otf|pdf|docx)$/iu;

export interface MergeTreeResult {
  /** Raw merged tree: clean + auto-resolved paths; clash paths hold ours' bytes or a marker blob (§4.3 overwrites them). */
  tree: string;
  clashes: string[];
}

/**
 * §3.1 — `merge-tree --write-tree --name-only -z [--merge-base <base>] --end-of-options <ours> <theirs>`
 * (git ≥ 2.38). Finding (F14g impl): with a work tree present, merge-tree
 * reads `.gitattributes` from the WORK TREE, so `attr.tree=<ours>` is passed
 * (git ≥ 2.43) to pin attributes to the committed copy. `--merge-base` pins the base the UI shows to the one that gets
 * committed; an "unknown option" for it downgrades ONCE to the implicit form
 * (2.38/2.39), never to `TOO_OLD`. Exit 0 → no clashes; exit 1 → the list.
 */
export async function computeMergeTree(git: GitTool, repo: RepoHandle, ours: string, theirs: string, base: string | null, opts: { withoutOursDriver?: boolean } = {}): Promise<MergeTreeResult> {
  // `attrTree: ours` — the committed `.gitattributes` of the own head decides, not the work-tree copy (K3).
  const attempt = async (withBase: boolean) => git.run('merge-tree', ['--write-tree', '--name-only', '-z', ...(withBase && base ? ['--merge-base', base] : []), '--end-of-options', ours, theirs], { ...repoRunOpts(repo), okExitCodes: [0, 1], timeoutMs: GIT_TIMEOUTS.commit, attrTree: ours, ...(opts.withoutOursDriver ? { withoutOursDriver: true } : {}) });
  let r;
  try {
    r = await attempt(true);
  } catch (err) {
    if (err instanceof GitCommandError && base && /unknown option.*merge-base|merge-base.*unknown option/iu.test(err.stderr)) {
      try {
        r = await attempt(false);
      } catch (err2) {
        throw translateTooOld(err2);
      }
    } else {
      throw translateTooOld(err);
    }
  }
  const fields = splitNul(r.stdout);
  const tree = fields[0] ?? '';
  if (r.exitCode === 0) return { tree, clashes: [] };
  // exit 1: <tree>\0<conflicted file>\0...\0\0<informational messages>
  const clashes: string[] = [];
  for (const f of fields.slice(1)) {
    if (f === '') break;
    clashes.push(f);
  }
  return { tree, clashes: Array.from(new Set(clashes)) };
}

/**
 * B5 — paths the daemon's merge keeps as "yours" (the `merge=ours` driver) but
 * GitLab's own server-side merge, which knows no such driver and falls back to
 * a text merge, would refuse. Same three heads, same attributes, no driver; the
 * daemon's own clash list is subtracted. A review carrying any of them must be
 * combined on the line first (the resolver writes the two-parent version), or
 * the provider's merge fails after the reviewer pressed "Publish now".
 */
export async function providerOnlyClashes(git: GitTool, repo: RepoHandle, ours: string, theirs: string, base: string | null, daemonClashes: readonly string[]): Promise<string[]> {
  const mt = await computeMergeTree(git, repo, ours, theirs, base, { withoutOursDriver: true });
  const known = new Set(daemonClashes);
  return mt.clashes.filter((p) => !known.has(p));
}

function translateTooOld(err: unknown): unknown {
  if (err instanceof GitCommandError && /unknown option|usage: git merge-tree/iu.test(err.stderr)) {
    return new ResolveEngineError('GITLAB_CONFLICTS_GIT_TOO_OLD', 501, 'combining with the team version needs a newer git on the daemon host');
  }
  return err;
}

export interface ClashHeads {
  mergeBase: string;
  ownHead: string;
  teamHead: string;
}

function sideOf(e: TreeEntry | null): ResolutionSide | null {
  if (!e || e.type !== 'blob' || !(e.mode === '100644' || e.mode === '100755')) return null;
  return { blob: e.sha, mode: e.mode, size: e.size };
}

function isTree(e: TreeEntry | null): boolean {
  return Boolean(e && e.type !== 'blob');
}

async function hasNul(git: GitTool, repo: RepoHandle, side: ResolutionSide | null): Promise<boolean> {
  if (!side || side.size === 0 || side.size > BLOB_MAX_BYTES) return false;
  const r = await git.run('cat-file', ['blob', '--end-of-options', side.blob], { ...repoRunOpts(repo), timeoutMs: GIT_TIMEOUTS.read });
  return r.stdout.subarray(0, 8 * 1024).includes(0);
}

/** §3.3 D-G7 — first version on `<mergeBase>..<head>` touching `path` that carries an `OD-Run-Id`. */
export async function promptRefFor(deps: ReadDeps, repo: RepoHandle, mergeBase: string, head: string, path: string): Promise<{ ref: PromptRef; body: string | null } | null> {
  if (mergeBase === head) return null;
  const r = await deps.git.run('log', ['-z', '--format=%x1e%H%x00%P%x00%at%x00%aN%x00%aE%x00%B%x1f', '--end-of-options', `${mergeBase}..${head}`, '--', literalPathspec(path)], { ...repoRunOpts(repo), okExitCodes: [0, 128] });
  if (r.exitCode !== 0) return null;
  for (const record of r.stdout.toString('utf8').split('\x1e')) {
    const sep = record.indexOf('\x1f');
    if (sep < 0) continue;
    const header = record.slice(0, sep).split('\0');
    if (header.length < 6) continue;
    const message = header.slice(5).join('\0');
    const parsed = parseCommitMessage(message);
    if (!parsed.runId) continue;
    const commit: RawCommit = { sha: header[0]!, parents: header[1]!.split(' ').filter(Boolean), authorTime: Number(header[2]) * 1000, authorName: header[3]!, authorEmail: header[4]!, message, parsed };
    const body = parsed.body;
    return {
      ref: { runId: parsed.runId, versionId: commit.sha as PromptRef['versionId'], actor: actorFromCommit(commit, deps), createdAt: commit.authorTime, excerpt: body ? firstSentence(stripPromptMarkup(body)) : '' },
      body,
    };
  }
  return null;
}

export interface ClassifiedClash extends ResolutionClash {
  /** Full verbatim bodies for the combine prompt (daemon-side only; never on the wire). */
  bodies: { mine: string | null; theirs: string | null };
}

/** §3.3 — classification of each merge-tree clash path against the three pinned heads. */
export async function classifyClashes(deps: ReadDeps, repo: RepoHandle, heads: ClashHeads, paths: readonly string[]): Promise<ClassifiedClash[]> {
  const { git } = deps;
  const out: ClassifiedClash[] = [];
  for (const path of paths) {
    const [base, mineE, theirsE] = await Promise.all([
      treeEntry(git, repo, heads.mergeBase, path),
      treeEntry(git, repo, heads.ownHead, path),
      treeEntry(git, repo, heads.teamHead, path),
    ]);
    let kind: ResolutionClashKind;
    const mine = sideOf(mineE);
    const theirs = sideOf(theirsE);
    if (isTree(mineE) !== isTree(theirsE) && (mineE || theirsE)) kind = 'tree';
    else if (!base) kind = 'both-added';
    else if (!mineE && theirsE) kind = 'mine-deleted';
    else if (mineE && !theirsE) kind = 'theirs-deleted';
    else kind = 'both-changed';
    const binary = BINARY_EXT_RE.test(path) || (await hasNul(git, repo, mine)) || (await hasNul(git, repo, theirs));
    const large = (mine?.size ?? 0) > BLOB_MAX_BYTES || (theirs?.size ?? 0) > BLOB_MAX_BYTES;
    // A side that does not exist on its head (deleted) has no version to ask; skip the `log`.
    const [pm, pt] = await Promise.all([
      mine ? promptRefFor(deps, repo, heads.mergeBase, heads.ownHead, path).catch(() => null) : null,
      theirs ? promptRefFor(deps, repo, heads.mergeBase, heads.teamHead, path).catch(() => null) : null,
    ]);
    out.push({
      path, kind, fileKind: fileKindOf(path), mine, theirs, binary, large,
      prompts: { mine: pm?.ref ?? null, theirs: pt?.ref ?? null },
      bodies: { mine: pm?.body ?? null, theirs: pt?.body ?? null },
    });
  }
  return out;
}

/** Paths both sides changed vs base that merge-tree did NOT list (auto-resolved: `merge=ours` after §3.2, or identical edits). */
export async function autoKeptPaths(git: GitTool, repo: RepoHandle, heads: ClashHeads, clashes: readonly string[]): Promise<string[]> {
  const names = async (from: string, to: string): Promise<Set<string>> => {
    const r = await git.run('diff-tree', ['-r', '-z', '--name-only', '--end-of-options', from, to], repoRunOpts(repo));
    return new Set(splitNul(r.stdout));
  };
  const [mine, theirs] = await Promise.all([names(heads.mergeBase, heads.ownHead), names(heads.mergeBase, heads.teamHead)]);
  const clashed = new Set(clashes);
  return Array.from(mine).filter((p) => theirs.has(p) && !clashed.has(p)).sort();
}

export function isCombineEligible(c: Pick<ResolutionClash, 'fileKind' | 'binary' | 'large' | 'kind'>): boolean {
  return c.fileKind === 'page' && !c.binary && !c.large && c.kind !== 'tree';
}

/** Picks that count as resolved (§4.2). */
export function isResolvedPick(p: ResolutionPick | undefined): boolean {
  return Boolean(p && (p.choice === 'mine' || p.choice === 'theirs' || p.choice === 'combined'));
}

export function pendingCount(clashes: readonly ResolutionClash[], picks: Record<string, ResolutionPick>): number {
  return clashes.filter((c) => !isResolvedPick(picks[c.path])).length;
}

/** §4.3 step 2 — the index-info entry for a clash under its pick (placeholder for combining|unresolved). */
export function entryForPick(clash: ResolutionClash, pick: ResolutionPick | undefined): TreeEntryInput {
  const choice = pick?.choice ?? 'mine';
  const from = (side: ResolutionSide | null): TreeEntryInput => (side ? { path: clash.path, mode: side.mode, sha: side.blob } : { path: clash.path, mode: '100644', sha: null });
  if (choice === 'theirs') return from(clash.theirs);
  if (choice === 'mine') return from(clash.mine);
  if (choice === 'combined' && pick && pick.choice === 'combined') return { path: clash.path, mode: clash.mine?.mode ?? clash.theirs?.mode ?? '100644', sha: pick.blob };
  // combining | unresolved: the placeholder keeps the tree legal (mine → theirs → remove).
  return clash.mine ? from(clash.mine) : from(clash.theirs);
}

export interface StagingTreeInput {
  rawMergedTree: string;
  clashes: readonly ResolutionClash[];
  picks: Record<string, ResolutionPick>;
  indexTag: string;
  /** Test seam: mutate the entries before write-tree (plants a marker for R-01). */
  tamper?: ((entries: TreeEntryInput[]) => TreeEntryInput[]) | null;
}

/**
 * §4.3 steps 1–5 — writes the staging tree and runs both K1 scans. Throws
 * `RESOLVE_ENGINE_INVARIANT` (500) when any clash path's entry is not one of
 * {mine, theirs, combined} (or an expected removal) or a non-binary clash blob
 * carries a marker. Never writes a ref.
 */
export async function buildStagingTree(git: GitTool, repo: RepoHandle, input: StagingTreeInput): Promise<string> {
  let entries = input.clashes.map((c) => entryForPick(c, input.picks[c.path]));
  if (input.tamper) entries = input.tamper(entries);
  const tree = await writeTreeFromEntries(git, repo, input.rawMergedTree, entries, input.indexTag);
  await assertStagingTree(git, repo, tree, input.clashes, input.picks);
  return tree;
}

export async function assertStagingTree(git: GitTool, repo: RepoHandle, tree: string, clashes: readonly ResolutionClash[], picks: Record<string, ResolutionPick>): Promise<void> {
  // One `ls-tree -r` for the whole tree, then strict equality: the entry must be
  // exactly the blob the pick names (not merely one of the allowed blobs).
  const listed = await listTreeEntries(git, repo, tree);
  for (const c of clashes) {
    const entry = listed.get(c.path) ?? null;
    const pick = picks[c.path];
    const expected = entryForPick(c, pick);
    if (expected.sha === null) {
      if (entry) throw new ResolveEngineError('RESOLVE_ENGINE_INVARIANT', 500, 'a removed clash path survived into the resolution', { path: c.path });
      continue;
    }
    const allowed = new Set<string>();
    if (c.mine) allowed.add(c.mine.blob);
    if (c.theirs) allowed.add(c.theirs.blob);
    if (pick?.choice === 'combined') allowed.add(pick.blob);
    if (!entry || entry.type !== 'blob' || !allowed.has(entry.sha) || entry.sha !== expected.sha) {
      throw new ResolveEngineError('RESOLVE_ENGINE_INVARIANT', 500, 'a clash path holds bytes nobody chose', { path: c.path });
    }
    if (!c.binary && entry.size <= BLOB_MAX_BYTES) {
      const r = await git.run('cat-file', ['blob', '--end-of-options', entry.sha], { ...repoRunOpts(repo), timeoutMs: GIT_TIMEOUTS.read });
      if (MARKER_RE.test(r.stdout.toString('utf8'))) throw new ResolveEngineError('RESOLVE_ENGINE_INVARIANT', 500, 'a clash path still carries unresolved text', { path: c.path });
    }
  }
}

/**
 * K1 belt-and-braces at accept: no marker in ANY non-binary blob among `paths`
 * (every path the resolution changes vs the own head), not only the clash paths.
 */
export async function assertNoMarkers(git: GitTool, repo: RepoHandle, tree: string, paths: readonly string[]): Promise<void> {
  if (paths.length === 0) return;
  const listed = await listTreeEntries(git, repo, tree);
  for (const p of paths) {
    const e = listed.get(p);
    if (!e || e.type !== 'blob' || BINARY_EXT_RE.test(p) || e.size > BLOB_MAX_BYTES) continue;
    const blob = await git.run('cat-file', ['blob', '--end-of-options', e.sha], { ...repoRunOpts(repo), timeoutMs: GIT_TIMEOUTS.read });
    if (blob.stdout.subarray(0, 8 * 1024).includes(0)) continue;
    if (MARKER_RE.test(blob.stdout.toString('utf8'))) throw new ResolveEngineError('RESOLVE_ENGINE_INVARIANT', 500, 'a page still carries unresolved text', { path: p });
  }
}

/** Test/diagnostic helper: every non-binary blob under `tree` that carries a marker. */
export async function scanTreeForMarkers(git: GitTool, repo: RepoHandle, tree: string): Promise<string[]> {
  const r = await git.run('ls-tree', ['-r', '-z', '-l', '--end-of-options', tree], repoRunOpts(repo));
  const hits: string[] = [];
  for (const line of splitNul(r.stdout)) {
    const m = /^(\d+) (\w+) ([0-9a-f]{40}) +(-|\d+)\t(.*)$/u.exec(line);
    if (!m || m[2] !== 'blob') continue;
    if (BINARY_EXT_RE.test(m[5]!)) continue;
    const size = m[4] === '-' ? 0 : Number(m[4]);
    if (size > BLOB_MAX_BYTES) continue;
    const blob = await git.run('cat-file', ['blob', '--end-of-options', m[3]!], { ...repoRunOpts(repo), timeoutMs: GIT_TIMEOUTS.read });
    if (blob.stdout.subarray(0, 8 * 1024).includes(0)) continue;
    if (MARKER_RE.test(blob.stdout.toString('utf8'))) hits.push(m[5]!);
  }
  return hits;
}
