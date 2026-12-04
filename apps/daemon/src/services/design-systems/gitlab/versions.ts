// F14h §3 — design-system versions as annotated tags. `tagVersion` is the ONLY
// creator of `refs/tags/v<semver>` (H1/H2): it runs for a proposal row in
// `merged`, verifies the team version's head carries `OD-DS-Version: <v>`,
// builds the package from that tree (H3 digest), refuses a tag that already
// exists at other content, tags with `-a` (never `-f`), pushes the branded
// `TagRefspec` with the token the CALLER already leased (the publish / merge /
// tag closure — J6, never a daemon-initiated lease), and flips the row to
// `tagged` while recording `latest_*` in one transaction.
//
// `proposeVersion` runs the own-line commit (manifest.json.version, CHANGELOG)
// with trailers `OD-Kind: ds-version` / `OD-DS-Version`, pushes the line and
// hands off to F14d `publish.publish` whose `onMerged` hook calls `tagVersion`
// inside the same lease on direct merge. The version commit sits on top of the
// line's unpublished edits, so content and version travel in ONE review
// (`publishWithVersion`, the Publish sheet's "publish as version" option).
// When the team version already carries the version commit (an approved
// review, merged in GitLab or by an earlier request), proposing that version
// only tags: no second, content-free review.

import { promises as fs } from 'node:fs';
import path from 'node:path';

import {
  canonicalDesignSystemVersion,
  compareDesignSystemVersions,
  designSystemVersionLabel,
  designSystemVersionTag,
  parseDesignSystemVersionTag,
  type DesignSystemGitLabLatest,
  type DesignSystemPublishResult,
  type DesignSystemVersion,
  type DesignSystemVersionEntry,
  type DesignSystemVersionScheme,
  type DesignSystemVersionStateReason,
  type PublishResult,
} from '@open-design/contracts';

import type { RunActor } from '../../../auth/principal.js';
import {
  getDesignSystemGitLab,
  getDesignSystemVersionProposal,
  getDesignSystemVersionRow,
  listDesignSystemVersionProposals,
  listDesignSystemVersionRows,
  markDesignSystemVersionTagged,
  upsertDesignSystemVersionProposal,
  type DesignSystemGitLabRow,
  type DesignSystemVersionProposalRow,
} from '../../../db.js';
import { writeManagedProjectFileNoFollow } from '../../execution-isolation/nofollow.js';
import { createDesignSystemVersion } from '../../design-runtime/design-system-version.js';
import type { CloneService } from '../../gitlab/clone.js';
import type { GitRemote } from '../../gitlab/git-remote.js';
import type { GitLabApi } from '../../gitlab/gitlab-api.js';
import type { OwnLineService } from '../../gitlab/own-line.js';
import type { PublishContext, PublishService } from '../../gitlab/publish.js';
import { assertDesignSystemVersion, assertDesignSystemVersionTag, designSystemTagRefForTag, remoteTrackingRef, tagRefspecForTag } from '../../gitlab/refs.js';
import type { RetrySignal, TokenLeaseService } from '../../gitlab/token-lease.js';
import { GIT_TIMEOUTS, ProjectHistoryError, type GitTool } from '../../project-history/git.js';
import { formatCommitMessage, parseCommitMessage } from '../../project-history/message.js';
import { changedLinesFor, commitStaged, readHead, repoRunOpts, stagePaths, withRepoLock, type RepoHandle, type RepoLimits } from '../../project-history/repo.js';
import { designSystemMirrorDir, type DesignSystemGitLabRecord } from './layout.js';
import { DesignSystemPackageError, packageFromTree } from './package-from-tree.js';
import { refreshDesignSystemCatalogueFromClone } from './catalogue-refresh.js';
import { hasCommit, highestCurrent, syncDesignSystemVersionTags, type TagDiscoveryResult } from './tag-discovery.js';
import { foldChangelogForVersion } from './changelog.js';

const SHA_RE = /^[0-9a-f]{40}$/u;

export class DesignSystemVersionsError extends ProjectHistoryError {
  constructor(code: 'DS_VERSION_INVALID' | 'DS_VERSION_RETRACTED' | 'DS_VERSION_NOT_INCREASING' | 'DS_VERSION_PROPOSAL_EXISTS' | 'DS_VERSION_HEAD_MISMATCH' | 'DS_VERSION_TAG_EXISTS' | 'DS_PACKAGE_INVALID' | 'DS_NOT_GITLAB' | 'GITLAB_PUSH_REJECTED' | 'GITLAB_UNAVAILABLE', status: number, message: string, details?: Record<string, unknown>) {
    super(code, status, message, details);
    this.name = 'DesignSystemVersionsError';
  }
}

export interface DesignSystemVersionsDeps {
  db: Parameters<typeof getDesignSystemGitLab>[0];
  dataDir: string;
  git: GitTool;
  api: GitLabApi;
  remote: GitRemote;
  lease: TokenLeaseService;
  clones: Pick<CloneService, 'ensureUserClone' | 'cloneRootFor'>;
  ownLine: OwnLineService;
  publish: PublishService;
  limits: RepoLimits;
  /** Title for the package name (the catalogue's display name). */
  titleFor: (designSystemId: string) => string;
  /** Number of dependents to report after a publish (panel copy); may be 0 when unknown. */
  /** Projects following the design system after a publish; same candidates as `/dependents` (the requester's workspace too). */
  dependentsCount: (designSystemId: string, opts?: { alsoWorkspaceId?: string | null }) => number;
  /** Hub `POST /resources/design_system/:id/versions { gitlab }` → outbox `design-system-version-published`. Never throws into the tag path. */
  notifyHub: (actor: RunActor, ds: DesignSystemGitLabRecord, latest: DesignSystemGitLabLatest) => Promise<void>;
  emit: (payload: { type: 'design-system-changed'; designSystemId: string; latest: DesignSystemGitLabLatest | null; at: number }) => void;
  /** F16: a tag fetch changed the version list (a GitLab-created tag, a retraction); `latest` is the new latest. */
  onVersionsChanged?: (ds: DesignSystemGitLabRecord, result: TagDiscoveryResult) => void;
  now?: () => number;
  log?: (message: string) => void;
}

export interface TagVersionOutcome {
  version: string;
  tag: string;
  commit: string;
  digest: string;
  /** True when the tag already existed at this exact content (idempotent resume). */
  adopted: boolean;
  pkgVersion: DesignSystemVersion;
}

/** What a version proposal carries; `title`/`note`/`expectedOwnHead` come from the Publish sheet. */
export interface DesignSystemVersionProposalInput {
  version: string;
  notes?: string;
  /** Review title; defaults to `Version <v>`. */
  title?: string;
  /** Review description; defaults to the release notes. */
  note?: string;
  /** The requester's workspace, so the reported dependents match `/dependents` for the same person. */
  alsoWorkspaceId?: string | null;
  /** The own-line head the caller previewed; a moved line is 409 HISTORY_REF_MOVED before anything is written. */
  expectedOwnHead?: string;
}

export interface DesignSystemVersionsService {
  /**
   * §3.3 — own-line version commit + F14d publish (+ tag inside the same lease on direct merge).
   * A version the team version already carries (approved, not yet a version) is only tagged.
   */
  proposeVersion(actor: RunActor, ds: DesignSystemGitLabRecord, ctx: PublishContext, input: DesignSystemVersionProposalInput): Promise<DesignSystemPublishResult>;
  /**
   * The Publish sheet's "publish as version": the same proposal, answered in
   * the project publish shape (one review carries the unpublished edits AND the
   * version commit; merging it tags `v<version>`).
   */
  publishWithVersion(actor: RunActor, ds: DesignSystemGitLabRecord, ctx: PublishContext, input: DesignSystemVersionProposalInput): Promise<PublishResult & { version: string }>;
  /**
   * H1 — turn a `merged` proposal into a version, with a token the caller
   * leased. Throws DS_VERSION_HEAD_MISMATCH when the team head does not carry
   * the trailer (row stays `merged`), DS_VERSION_TAG_EXISTS when the remote
   * tag points elsewhere (no push).
   */
  tagVersionWithToken(actor: RunActor, ds: DesignSystemGitLabRecord, version: string, token: string, retry: RetrySignal | null): Promise<TagVersionOutcome>;
  /** §3.4 third path — merged in GitLab's UI: one `tag` lease by THIS requester. */
  finishPublishing(actor: RunActor, ds: DesignSystemGitLabRecord, version: string): Promise<TagVersionOutcome>;
  /**
   * `GET …/dependents` refresh: fetch (heads + tags) with the requester's token,
   * notice `open` proposals whose MR merged, mark them `merged`. Returns the
   * proposal that is merged-but-untagged, if any.
   */
  refresh(actor: RunActor, ds: DesignSystemGitLabRecord): Promise<{ pending: DesignSystemVersionProposalRow | null }>;
  /** H3 — the package of `tag`'s tree, read from the requester's clone or the mirror; recomputed every call. */
  materializeVersion(actor: RunActor | null, ds: DesignSystemGitLabRecord, tag: string, expectedCommit: string): Promise<DesignSystemVersion>;
  /**
   * F16 — like `materializeVersion`, but never throws for a version that was
   * retracted in GitLab: `retracted` still carries the recorded commit's
   * package (from the mirror's object store or the requester's clone);
   * `unavailable` says it can no longer be read. A moved tag never resolves to
   * its new target.
   */
  resolveVersion(actor: RunActor | null, ds: DesignSystemGitLabRecord, tag: string, expectedCommit: string): Promise<ResolvedDesignSystemVersion>;
  /** F16 — every version tag seen, newest first. */
  list(designSystemId: string): DesignSystemVersionEntry[];
  /** F16 — tag discovery on a repository that just fetched `refs/tags/v*` (the clone after-fetch hook). */
  /**
   * F16 tag discovery on `repo` right after a tag fetch. `fetchStartedAt` is
   * when that fetch began (this service's clock): a scan never retracts a
   * version recorded at/after it (it could not have observed that tag).
   */
  syncTags(repo: RepoHandle, ds: DesignSystemGitLabRecord, opts: { fetchStartedAt: number; pin?: boolean }): Promise<TagDiscoveryResult>;
  /** Mirror path (daemon-only bare store of fetched tags). */
  mirrorDir(designSystemId: string): string;
  /** Proposal rows, newest first. */
  proposals(designSystemId: string): DesignSystemVersionProposalRow[];
}

export type ResolvedDesignSystemVersion =
  | { state: 'current' | 'retracted'; version: DesignSystemVersion; commit: string }
  | { state: 'unavailable'; reason: 'retracted' | 'not-fetched' };

/** F16 — the entry the contracts expose for one version row. */
export function versionEntryOf(r: { version: string; tag: string; commit: string; digest: string | null; state: DesignSystemVersionEntry['state']; reason: string | null; discoveredAt: number; updatedAt: number }): DesignSystemVersionEntry {
  return { version: r.version, label: designSystemVersionLabel(r.tag), tag: r.tag, commit: r.commit, digest: r.digest, state: r.state, reason: (r.reason as DesignSystemVersionStateReason | null) ?? null, discoveredAt: r.discoveredAt, updatedAt: r.updatedAt };
}

export function createDesignSystemVersionsService(deps: DesignSystemVersionsDeps): DesignSystemVersionsService {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((m: string) => console.warn(m));

  function row(ds: DesignSystemGitLabRecord): DesignSystemGitLabRow {
    const r = getDesignSystemGitLab(deps.db, ds.designSystemId);
    if (!r) throw new DesignSystemVersionsError('DS_NOT_GITLAB', 409, 'this design system does not live in GitLab');
    return r;
  }

  async function lockKey(repo: RepoHandle): Promise<string> {
    try { return await fs.realpath(repo.gitDir); } catch { return repo.gitDir; }
  }

  function identityOf(actor: RunActor) {
    return { name: actor.displayName ?? actor.username, email: actor.email ?? `${actor.hubUserId}@users.noreply.localhost`, date: Math.floor(now() / 1000) };
  }

  /** F16 — how this design system spells its tags: the scheme of its latest current version (semver before the first). */
  function schemeOf(designSystemId: string): DesignSystemVersionScheme {
    const best = highestCurrent(listDesignSystemVersionRows(deps.db, designSystemId));
    const tag = best?.tag ?? getDesignSystemGitLab(deps.db, designSystemId)?.latestTag ?? null;
    return (tag ? parseDesignSystemVersionTag(tag)?.scheme : null) ?? 'semver';
  }

  /** The tag the in-product flow creates for `version`: semver, unless the design system already uses `v<n>`. */
  function tagNameFor(designSystemId: string, version: string): string {
    try {
      return designSystemVersionTag(version, schemeOf(designSystemId));
    } catch {
      throw new DesignSystemVersionsError('DS_VERSION_INVALID', 400, 'this design system numbers its versions 1, 2, 3…; propose a whole number', { version });
    }
  }

  /** The other spelling of `version` (`3.0.0` ↔ `v3`), when it has one. */
  function spellingsOf(version: string, preferred: string): string[] {
    const out = [preferred];
    for (const scheme of ['semver', 'integer'] as const) {
      try { const t = designSystemVersionTag(version, scheme); if (!out.includes(t)) out.push(t); } catch { /* no integer spelling */ }
    }
    return out;
  }

  /** F16 — a retracted version identity is never published again. */
  function assertNotRetracted(designSystemId: string, version: string): void {
    const gone = listDesignSystemVersionRows(deps.db, designSystemId).find((r) => r.version === version && r.state === 'retracted');
    if (gone) throw new DesignSystemVersionsError('DS_VERSION_RETRACTED', 409, `version ${designSystemVersionLabel(gone.tag)} was withdrawn in GitLab; choose a higher version`, { version });
  }

  function canonicalOrThrow(input: string): string {
    const canonical = canonicalDesignSystemVersion(input);
    if (!canonical) throw new DesignSystemVersionsError('DS_VERSION_INVALID', 400, 'version must be <major>.<minor>.<patch> or a whole number', { version: input });
    return assertDesignSystemVersion(canonical);
  }

  async function syncTags(repo: RepoHandle, ds: DesignSystemGitLabRecord, opts: { fetchStartedAt: number; pin?: boolean }): Promise<TagDiscoveryResult> {
    const result = await syncDesignSystemVersionTags({ db: deps.db, git: deps.git, repo, ds, now, fetchStartedAt: opts.fetchStartedAt, log, ...(opts.pin ? { pin: true } : {}) });
    if (result.latestChanged) deps.emit({ type: 'design-system-changed', designSystemId: ds.designSystemId, latest: result.latest, at: now() });
    if (result.latestChanged || result.retracted.length || result.reinstated.length || result.discovered.length) {
      try { deps.onVersionsChanged?.(ds, result); } catch (err) { log(`[ds-versions] ${ds.designSystemId}: versions-changed hook failed: ${err instanceof Error ? err.message : String(err)}`); }
    }
    return result;
  }

  async function syncTagsBestEffort(repo: RepoHandle, ds: DesignSystemGitLabRecord, opts: { fetchStartedAt: number; pin?: boolean }): Promise<void> {
    try { await syncTags(repo, ds, opts); } catch (err) { log(`[ds-versions] ${ds.designSystemId}: tag discovery failed: ${err instanceof Error ? err.message : String(err)}`); }
  }

  /** Reads `<ref>`'s message from the requester's clone and returns the parsed trailers. */
  async function headTrailers(repo: RepoHandle, sha: string): Promise<ReturnType<typeof parseCommitMessage>> {
    const r = await deps.git.run('log', ['-1', '--format=%B', '--end-of-options', sha], repoRunOpts(repo));
    return parseCommitMessage(r.stdout.toString('utf8'));
  }

  /**
   * The team version's head as the requester's clone knows it (after the
   * caller's fetch), and the `OD-DS-Version` the merge brought in. GitLab's
   * merge commit (`squash:false`) sits on top of the proposal line; that line
   * may itself start with an F14d "combine with team version" commit. We walk
   * the FIRST-PARENT chain of the merge's second parent (the own line as
   * merged), stopping at the previous team head (the merge's first parent) or
   * after a bounded number of hops, and take the first `ds-version` trailer.
   */
  async function versionAtTeamHead(repo: RepoHandle, defaultBranch: string): Promise<{ head: string; version: string | null }> {
    const head = await readHead(deps.git, { ...repo, ref: remoteTrackingRef(defaultBranch) });
    if (!head) throw new DesignSystemVersionsError('GITLAB_UNAVAILABLE', 503, 'the team version has no content yet');
    const parsed = await headTrailers(repo, head);
    if (parsed.kind === 'ds-version' && parsed.dsVersion) return { head, version: parsed.dsVersion };
    const parents = (await deps.git.run('rev-list', ['--parents', '-n', '1', '--end-of-options', head], repoRunOpts(repo))).stdout.toString('utf8').trim().split(/\s+/u).slice(1);
    const previousTeamHead = parents[0] ?? null;
    let cursor: string | null = parents[1] ?? null;
    for (let hops = 0; cursor && SHA_RE.test(cursor) && cursor !== previousTeamHead && hops < 64; hops += 1) {
      const c = await headTrailers(repo, cursor);
      if (c.kind === 'ds-version' && c.dsVersion) return { head, version: c.dsVersion };
      // Any non-version commit on the line (an edit, a combine) — keep walking first-parent.
      const next = (await deps.git.run('rev-list', ['--parents', '-n', '1', '--end-of-options', cursor], repoRunOpts(repo))).stdout.toString('utf8').trim().split(/\s+/u).slice(1);
      cursor = next[0] ?? null;
    }
    return { head, version: null };
  }

  async function tagVersionWithToken(actor: RunActor, ds: DesignSystemGitLabRecord, version: string, token: string, retry: RetrySignal | null): Promise<TagVersionOutcome> {
    assertDesignSystemVersion(version);
    const g = ds.metadata.gitlab;
    const proposal = getDesignSystemVersionProposal(deps.db, ds.designSystemId, version);
    // H1 (a): the gate's memory says the review merged. An `open` (or absent / closed) row never tags.
    if (!proposal || proposal.state !== 'merged') {
      if (proposal?.state === 'tagged' && proposal.tagCommit) {
        const r = row(ds);
        if (r.latestVersion === version && r.latestDigest && r.latestCommit && r.latestTag) {
          const pkg = await materializeVersion(actor, ds, r.latestTag, r.latestCommit);
          return { version, tag: r.latestTag, commit: r.latestCommit, digest: r.latestDigest, adopted: true, pkgVersion: pkg };
        }
      }
      throw new DesignSystemVersionsError('DS_VERSION_HEAD_MISMATCH', 409, `version ${version} has not been approved into the team version yet`, { state: proposal?.state ?? 'none' });
    }
    const clone = await deps.clones.ensureUserClone(actor, ds);
    const repo = clone.repo;
    // fetchAll with tags: heads + `v*` (DS repos only).
    const fetchStartedAt = now();
    await deps.remote.fetchAllWithToken(repo, g.pathWithNamespace, token, retry, { tags: true });
    await refreshCatalogueBestEffort(repo, ds);
    await syncTagsBestEffort(repo, ds, { fetchStartedAt });
    // F16: a version identity retracted in GitLab is never published again.
    assertNotRetracted(ds.designSystemId, version);
    // H1 (b): the team head carries the trailer for THIS version.
    const at = await versionAtTeamHead(repo, g.defaultBranch);
    if (at.version !== version) {
      throw new DesignSystemVersionsError('DS_VERSION_HEAD_MISMATCH', 409, 'the team version does not name this version yet; check again once the review lands', { expected: version, found: at.version });
    }
    const head = at.head;
    // H3: package from the merged tree; audit + digest.
    const tree = await packageFromTree(deps.git, repo, head, { designSystemId: ds.designSystemId });
    if (tree.version !== version) throw new DesignSystemVersionsError('DS_VERSION_HEAD_MISMATCH', 409, 'manifest.json names a different version than the proposal', { manifest: tree.version, expected: version });
    const pkgVersion = createDesignSystemVersion(tree.pkg);
    // F16: semver tags unless the design system already uses `v<n>`; either spelling already in GitLab counts.
    let tagName = tagNameFor(ds.designSystemId, version);
    // H2: an existing remote tag at another target is refused; at the same target it is adopted (resume).
    const remoteTags = await deps.remote.lsRemoteTagsWithToken(repo, g.pathWithNamespace, token, retry);
    let existing: string | undefined;
    for (const spelling of spellingsOf(version, tagName)) {
      const sha = remoteTags.get(spelling);
      if (sha) { existing = sha; tagName = spelling; break; }
    }
    let adopted = false;
    if (existing) {
      if (existing !== head) throw new DesignSystemVersionsError('DS_VERSION_TAG_EXISTS', 409, `version ${version} already exists with different content`, { version });
      adopted = true;
    } else {
      const localTag = await readHead(deps.git, { ...repo, ref: designSystemTagRefForTag(tagName) });
      if (localTag && localTag !== head) {
        // A stale local tag object (from a failed earlier attempt at other content): never `-f`; refuse.
        throw new DesignSystemVersionsError('DS_VERSION_TAG_EXISTS', 409, `version ${version} was already prepared with different content`, { version });
      }
      if (!localTag) {
        const notes = releaseNotes(tree.pkg.source.files.find((f) => f.path === 'CHANGELOG.md'), version);
        await deps.git.run('tag', ['-a', '-F', '-', tagName, head], { ...repoRunOpts(repo), env: identityEnvFor(actor), stdin: `Version ${version}\n${notes ? `\n${notes}\n` : ''}`, timeoutMs: GIT_TIMEOUTS.commit });
      }
      // The push. `retry: null` from here: a write happened (the tag object); a 401 surfaces as GITLAB_FORBIDDEN.
      try {
        await deps.remote.pushTagWithToken(repo, g.pathWithNamespace, tagRefspecForTag(tagName), token, null);
      } catch (err) {
        const code = (err as { code?: unknown }).code;
        if (code === 'GITLAB_PUSH_REJECTED') {
          upsertDesignSystemVersionProposal(deps.db, { designSystemId: ds.designSystemId, version, errorCode: 'GITLAB_PUSH_REJECTED', updatedAt: now() });
          throw new DesignSystemVersionsError('GITLAB_PUSH_REJECTED', 409, 'GitLab did not accept the version; a maintainer can finish publishing', { version });
        }
        throw err;
      }
    }
    const at2 = now();
    const flipped = markDesignSystemVersionTagged(deps.db, { designSystemId: ds.designSystemId, version, tag: tagName, commit: head, digest: pkgVersion.digest, at: at2 });
    if (!flipped) {
      // A concurrent caller won the CAS; the tag is the same object, so this is a benign resume.
      log(`[ds-versions] ${ds.designSystemId}: ${version} was recorded by a concurrent request`);
    }
    const latest: DesignSystemGitLabLatest = { version, tag: tagName, commit: head, digest: pkgVersion.digest, publishedAt: at2, publishedBy: { gitlabId: actor.gitlab?.id ?? 0, username: actor.gitlab?.username ?? actor.username } };
    if (flipped) {
      await deps.notifyHub(actor, ds, latest).catch((err) => log(`[ds-versions] ${ds.designSystemId}: hub notification failed: ${err instanceof Error ? err.message : String(err)}`));
      deps.emit({ type: 'design-system-changed', designSystemId: ds.designSystemId, latest, at: at2 });
    }
    // Mirror: keep a daemon-only copy of the tag object so later materializations never depend on a user clone
    // (F16: the mirror's tag discovery also pins the recorded commit).
    await mirrorTag(ds, token).catch((err) => log(`[ds-versions] ${ds.designSystemId}: mirror update failed: ${err instanceof Error ? err.message : String(err)}`));
    return { version, tag: tagName, commit: head, digest: pkgVersion.digest, adopted, pkgVersion };
  }

  /** The `## <version>` section of CHANGELOG.md, if any (the tag object's body). */
  function releaseNotes(changelog: { encoding: string; content: string } | undefined, version: string): string {
    if (!changelog || changelog.encoding !== 'utf8') return '';
    const m = new RegExp(`^## ${version.replace(/\./gu, '\\.')}\\n+([\\s\\S]*?)(?=\\n## |$)`, 'mu').exec(changelog.content);
    return m ? m[1]!.trim() : '';
  }

  function identityEnvFor(actor: RunActor): Record<string, string> {
    const id = identityOf(actor);
    return { GIT_AUTHOR_NAME: id.name, GIT_AUTHOR_EMAIL: id.email, GIT_COMMITTER_NAME: id.name, GIT_COMMITTER_EMAIL: id.email, GIT_AUTHOR_DATE: `${id.date} +0000`, GIT_COMMITTER_DATE: `${id.date} +0000` };
  }

  /**
   * The mirror is a bare repo under `RUNTIME_DATA_DIR/design-systems/gitlab/<id>.git`
   * (0700) that fetches version tags from GitLab through the same remote seam,
   * with the token the caller already leased (one more fetch inside the same
   * closure; never a daemon-initiated lease). No work tree; it fetches the
   * remote-tracking heads (so a tag's reachability from the team version can be
   * checked) and `+refs/tags/v*` with `--prune`, then runs F16 tag discovery,
   * which pins every recorded version commit under `refs/od-versions/<tag>`.
   */
  async function mirrorTag(ds: DesignSystemGitLabRecord, token: string): Promise<void> {
    const dir = mirrorDir(ds.designSystemId);
    await ensureMirror(dir);
    const mirror: RepoHandle = { root: dir, gitDir: dir, layout: 'external', remote: { name: 'origin', defaultBranch: ds.metadata.gitlab.defaultBranch, ownRef: null, kind: 'design-system' } };
    const fetchStartedAt = now();
    await deps.remote.fetchAllWithToken(mirror, ds.metadata.gitlab.pathWithNamespace, token, null, { tags: true });
    await syncTags(mirror, ds, { fetchStartedAt, pin: true });
  }

  async function ensureMirror(dir: string): Promise<void> {
    await fs.mkdir(path.dirname(dir), { recursive: true, mode: 0o700 });
    try {
      await fs.access(path.join(dir, 'HEAD'));
    } catch {
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      await deps.git.run('init', ['-q', '--bare', '--', dir], { cwd: path.dirname(dir), timeoutMs: GIT_TIMEOUTS.commit });
    }
    if (process.platform !== 'win32') await fs.chmod(dir, 0o700).catch(() => undefined);
  }

  function mirrorDir(designSystemId: string): string {
    return designSystemMirrorDir(deps.dataDir, designSystemId);
  }

  /** Mirror first, then the requester's clone (which fetched tags on its last fetch). */
  async function readCandidates(actor: RunActor | null, ds: DesignSystemGitLabRecord): Promise<RepoHandle[]> {
    const candidates: RepoHandle[] = [];
    const m = mirrorDir(ds.designSystemId);
    try { await fs.access(path.join(m, 'HEAD')); candidates.push({ root: m, gitDir: m, layout: 'external' }); } catch { /* no mirror yet */ }
    if (actor) {
      const { root, gitDir } = deps.clones.cloneRootFor(actor.hubUserId, ds.id);
      try { await fs.access(path.join(gitDir, 'HEAD')); candidates.push({ root, gitDir, layout: 'external', remote: { name: 'origin', defaultBranch: ds.metadata.gitlab.defaultBranch, ownRef: null, kind: 'design-system' } }); } catch { /* no clone */ }
    }
    return candidates;
  }

  async function packageAt(repo: RepoHandle, ds: DesignSystemGitLabRecord, commit: string, version: string): Promise<DesignSystemVersion> {
    const tree = await packageFromTree(deps.git, repo, commit, { designSystemId: ds.designSystemId, version });
    return createDesignSystemVersion(tree.pkg);
  }

  /** The recorded commit's package from whichever store still holds the object (a retracted version). */
  async function retractedPackage(candidates: RepoHandle[], ds: DesignSystemGitLabRecord, commit: string, version: string): Promise<ResolvedDesignSystemVersion> {
    for (const repo of candidates) {
      if (!(await hasCommit(deps.git, repo, commit))) continue;
      return { state: 'retracted', version: await packageAt(repo, ds, commit, version), commit };
    }
    return { state: 'unavailable', reason: 'retracted' };
  }

  async function resolveVersion(actor: RunActor | null, ds: DesignSystemGitLabRecord, tag: string, expectedCommit: string): Promise<ResolvedDesignSystemVersion> {
    if (!SHA_RE.test(expectedCommit)) throw new DesignSystemVersionsError('DS_VERSION_INVALID', 400, 'invalid version reference');
    assertDesignSystemVersionTag(tag);
    const { version } = parseDesignSystemVersionTag(tag)!;
    const candidates = await readCandidates(actor, ds);
    const known = getDesignSystemVersionRow(deps.db, ds.designSystemId, tag);
    if (known && known.state !== 'current') {
      // Retracted (or never valid): only the commit recorded the first time may resolve, and only from the object store.
      if (known.commit !== expectedCommit) return { state: 'unavailable', reason: 'retracted' };
      return retractedPackage(candidates, ds, expectedCommit, version);
    }
    if (known && known.commit !== expectedCommit) {
      // H3: the tag is where it was recorded; the lock names other content.
      throw new DesignSystemVersionsError('DS_VERSION_TAG_EXISTS', 409, 'the version does not point where the lock says', { tag, expected: expectedCommit, found: known.commit });
    }
    for (const repo of candidates) {
      const peeled = await deps.git.run('rev-parse', ['--verify', '-q', '--end-of-options', `${designSystemTagRefForTag(tag)}^{commit}`], { ...repoRunOpts(repo), okExitCodes: [0, 1, 128] });
      const sha = peeled.stdout.toString('utf8').trim();
      if (!SHA_RE.test(sha)) continue; // not fetched into this store
      if (sha === expectedCommit) return { state: 'current', version: await packageAt(repo, ds, sha, version), commit: sha };
      // H3: no record of this tag and it names other content than the lock.
      if (!known) throw new DesignSystemVersionsError('DS_VERSION_TAG_EXISTS', 409, 'the version does not point where the lock says', { tag, expected: expectedCommit, found: sha });
      // F16: this store disagrees with the commit recorded for a `current` tag. Only tag discovery after a
      // fetch from GitLab may retract a version; a local store is never trusted over the record, nothing is
      // auto-repaired, and the tag's other target is never resolved.
    }
    return { state: 'unavailable', reason: 'not-fetched' };
  }

  async function materializeVersion(actor: RunActor | null, ds: DesignSystemGitLabRecord, tag: string, expectedCommit: string): Promise<DesignSystemVersion> {
    const r = await resolveVersion(actor, ds, tag, expectedCommit);
    if (r.state !== 'unavailable') return r.version;
    if (r.reason === 'retracted') throw new DesignSystemVersionsError('DS_VERSION_RETRACTED', 409, 'this version was withdrawn in GitLab and its content is no longer available here', { tag });
    throw new DesignSystemVersionsError('GITLAB_UNAVAILABLE', 503, 'this version has not been fetched yet; check for team changes', { tag, retryable: true });
  }

  function list(designSystemId: string): DesignSystemVersionEntry[] {
    return listDesignSystemVersionRows(deps.db, designSystemId)
      .sort((a, b) => compareDesignSystemVersions(b.version, a.version) || a.discoveredAt - b.discoveredAt || a.tag.localeCompare(b.tag))
      .map(versionEntryOf);
  }

  /** Tags a version the team version already carries, under one `tag` lease of this requester (no review). */
  async function tagApproved(actor: RunActor, ds: DesignSystemGitLabRecord, version: string, iid: number): Promise<{ outcome: TagVersionOutcome; iid: number }> {
    const outcome = await deps.lease.withGitLabToken(actor, { operation: 'tag', projectId: ds.id }, (lease) => tagVersionWithToken(actor, ds, version, lease.token, null));
    return { outcome, iid };
  }

  /** Whether the requester's clone (as last fetched) shows the team version carrying the `version` commit. */
  async function teamHeadCarries(actor: RunActor, ds: DesignSystemGitLabRecord, version: string): Promise<boolean> {
    try {
      const { repo } = await deps.clones.ensureUserClone(actor, ds);
      return (await versionAtTeamHead(repo, ds.metadata.gitlab.defaultBranch)).version === version;
    } catch {
      return false;
    }
  }

  type ProposalOutcome =
    | { kind: 'tagged'; version: string; iid: number; outcome: TagVersionOutcome }
    | { kind: 'published'; version: string; result: PublishResult };

  async function propose(actor: RunActor, ds: DesignSystemGitLabRecord, ctx: PublishContext, input: DesignSystemVersionProposalInput): Promise<ProposalOutcome> {
    const version = canonicalOrThrow(input.version);
    // F16: the tag spelling follows the design system's scheme; a retracted identity is never reused.
    tagNameFor(ds.designSystemId, version);
    assertNotRetracted(ds.designSystemId, version);
    const r = row(ds);
    if (r.latestVersion && compareDesignSystemVersions(version, r.latestVersion) <= 0) {
      throw new DesignSystemVersionsError('DS_VERSION_NOT_INCREASING', 400, `version must be above ${r.latestVersion}`, { latest: r.latestVersion, version });
    }
    const existing = getDesignSystemVersionProposal(deps.db, ds.designSystemId, version);
    // Already approved into the team version: the version commit is there, so only the tag is missing.
    if (existing?.state === 'merged') {
      const tagged = await tagApproved(actor, ds, version, existing.mrIid);
      return { kind: 'tagged', version, iid: tagged.iid, outcome: tagged.outcome };
    }
    if (await teamHeadCarries(actor, ds, version)) {
      upsertDesignSystemVersionProposal(deps.db, { designSystemId: ds.designSystemId, version, mrIid: existing?.mrIid ?? 0, proposerHubUserId: existing?.proposerHubUserId ?? actor.hubUserId, state: 'merged', errorCode: null, updatedAt: now() });
      const tagged = await tagApproved(actor, ds, version, existing?.mrIid ?? 0);
      return { kind: 'tagged', version, iid: tagged.iid, outcome: tagged.outcome };
    }
    // An `open` proposal of the same version by the same requester: the review is re-sent (F14d
    // `review_updated`) or, once approved, merged + tagged — no second version commit.
    const resume = existing?.state === 'open' && existing.proposerHubUserId === actor.hubUserId;
    if (existing?.state === 'open' && !resume) {
      throw new DesignSystemVersionsError('DS_VERSION_PROPOSAL_EXISTS', 409, `version ${version} is already in review`, { state: existing.state, iid: existing.mrIid });
    }
    // Reassigned when CHANGELOG.md carries a leading `## Unreleased` section and the proposer gave no notes.
    let notes = (input.notes ?? '').trim();
    // §3.3 step 2 — the version commit on the requester's own line, on top of its unpublished edits.
    const { repo, ref } = await deps.ownLine.ensure(actor, ds);
    const ownHead = await withRepoLock(await lockKey(repo), async () => {
      const head = await readHead(deps.git, repo);
      if (!head) throw new DesignSystemVersionsError('GITLAB_UNAVAILABLE', 503, 'your work has no content yet');
      if (input.expectedOwnHead && input.expectedOwnHead !== head) {
        const at = await headTrailers(repo, head);
        // A sheet re-sent after its own version commit landed reads the line one version further.
        if (!(resume && at.kind === 'ds-version' && at.dsVersion === version)) {
          throw new ProjectHistoryError('HISTORY_REF_MOVED', 409, 'your work changed while this was open; check again');
        }
      }
      if (resume) {
        // The own line already carries the version commit for this proposal; publish from its head.
        const at = await headTrailers(repo, head);
        if (at.kind === 'ds-version' && at.dsVersion === version) return head;
      }
      // Audit the own-line tree before writing anything (DS_PACKAGE_INVALID surfaces here),
      // as the package it is about to become: the proposal writes manifest.json.version,
      // so a manifest that never carried one (an imported design system) is not refused.
      const current = await packageFromTree(deps.git, repo, head, { designSystemId: ds.designSystemId, version }).catch((err) => {
        if (err instanceof DesignSystemPackageError) throw new DesignSystemVersionsError('DS_PACKAGE_INVALID', 400, err.message, err.details);
        throw err;
      });
      const manifestPath = path.join(repo.root, 'manifest.json');
      const manifestRaw = current.pkg.source.files.find((f) => f.path === 'manifest.json')!;
      const manifest = JSON.parse(manifestRaw.content) as Record<string, unknown>;
      manifest.version = version;
      await writeManagedProjectFileNoFollow(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
      const changelogPath = path.join(repo.root, 'CHANGELOG.md');
      const previous = current.pkg.source.files.find((f) => f.path === 'CHANGELOG.md');
      const folded = foldChangelogForVersion(previous && previous.encoding === 'utf8' ? previous.content : null, version, notes);
      notes = folded.notes;
      await writeManagedProjectFileNoFollow(changelogPath, folded.content);
      const staging = await stagePaths(deps.git, repo, ['manifest.json', 'CHANGELOG.md'], deps.limits, new Set());
      const message = formatCommitMessage({
        type: 'chore',
        title: `version ${version}`,
        body: notes || null,
        kind: 'ds-version',
        actor: actor.hubUserId,
        work: ref.slug,
        dsVersion: version,
        changed: changedLinesFor(staging.staged),
      });
      const identity = identityOf(actor);
      const outcome = await commitStaged(deps.git, { repo, staged: staging.staged, message, author: identity, committer: identity, parent: head, indexTag: `ds-version-${version}`, ref: ref.ref });
      return outcome.kind === 'committed' ? outcome.sha : head;
    });
    await deps.ownLine.push(actor, ds, { versionId: ownHead, trigger: 'publish', ref: ref.ref });
    // §3.3 step 3 — F14d publish; the `onMerged` hook tags inside the same lease on direct merge.
    upsertDesignSystemVersionProposal(deps.db, { designSystemId: ds.designSystemId, version, mrIid: existing?.mrIid ?? 0, proposerHubUserId: actor.hubUserId, state: 'open', errorCode: null, updatedAt: now() });
    const title = (input.title ?? '').trim() || `Version ${version}`;
    const note = (input.note ?? '').trim() || notes;
    const result = await deps.publish.publish(actor, ds, ctx, { title, ...(note ? { note } : {}), expectedOwnHead: ownHead });
    if (result.kind === 'nothing_to_publish') {
      upsertDesignSystemVersionProposal(deps.db, { designSystemId: ds.designSystemId, version, state: 'closed', updatedAt: now() });
    } else if (result.kind !== 'merged') {
      upsertDesignSystemVersionProposal(deps.db, { designSystemId: ds.designSystemId, version, mrIid: result.iid, state: 'open', updatedAt: now() });
    }
    return { kind: 'published', version, result };
  }

  async function proposeVersion(actor: RunActor, ds: DesignSystemGitLabRecord, ctx: PublishContext, input: DesignSystemVersionProposalInput): Promise<DesignSystemPublishResult> {
    const out = await propose(actor, ds, ctx, input);
    if (out.kind === 'tagged') {
      return { kind: 'published', version: out.version, iid: out.iid, commit: out.outcome.commit, digest: out.outcome.digest, dependents: deps.dependentsCount(ds.designSystemId, { alsoWorkspaceId: input.alsoWorkspaceId ?? null }) };
    }
    const { result, version } = out;
    if (result.kind === 'nothing_to_publish') return { kind: 'nothing_to_publish', version };
    if (result.kind === 'merged') {
      const after = getDesignSystemGitLab(deps.db, ds.designSystemId);
      const p = getDesignSystemVersionProposal(deps.db, ds.designSystemId, version);
      return { kind: 'published', version, iid: result.iid, commit: after?.latestCommit ?? p?.tagCommit ?? result.mergeCommit, digest: after?.latestDigest ?? '', dependents: deps.dependentsCount(ds.designSystemId, { alsoWorkspaceId: input.alsoWorkspaceId ?? null }) };
    }
    return { kind: result.kind, version, iid: result.iid, webUrl: result.webUrl, approvals: result.approvals };
  }

  async function publishWithVersion(actor: RunActor, ds: DesignSystemGitLabRecord, ctx: PublishContext, input: DesignSystemVersionProposalInput): Promise<PublishResult & { version: string }> {
    const out = await propose(actor, ds, ctx, input);
    if (out.kind === 'tagged') {
      return { kind: 'merged', version: out.version, iid: out.iid, mergeCommit: out.outcome.commit, webUrl: ds.metadata.gitlab.webUrl, pagesUrl: null };
    }
    return { ...out.result, version: out.version };
  }

  /** Direct publish and review merges refresh the catalogue; version proposals also tag inside the merging lease. */
  async function onMerged(actor: RunActor, ds: DesignSystemGitLabRecord, iid: number, token: string): Promise<void> {
    // The refresh takes the per-design-system catalogue lock itself; holding it
    // across the clone lock here would invert the clone → catalogue lock order.
    const { repo } = await deps.clones.ensureUserClone(actor, ds);
    await deps.remote.fetchAllWithToken(repo, ds.metadata.gitlab.pathWithNamespace, token, null);
    const refreshed = await refreshCatalogue(repo, ds);
    if (refreshed === 'no-team-version') throw new DesignSystemVersionsError('GITLAB_UNAVAILABLE', 503, 'the published design system could not be read');
    const open = listDesignSystemVersionProposals(deps.db, ds.designSystemId).find((p) => p.mrIid === iid && p.state === 'open') ?? listDesignSystemVersionProposals(deps.db, ds.designSystemId).find((p) => p.state === 'open' && p.mrIid === 0);
    if (!open) return;
    upsertDesignSystemVersionProposal(deps.db, { designSystemId: ds.designSystemId, version: open.version, mrIid: iid, state: 'merged', updatedAt: now() });
    await tagVersionWithToken(actor, ds, open.version, token, null);
  }

  /** Same check as the clone's after-fetch hook: the catalogue follows the fetched team head, forward only. */
  function refreshCatalogue(repo: RepoHandle, ds: DesignSystemGitLabRecord) {
    return refreshDesignSystemCatalogueFromClone({ db: deps.db, dataDir: deps.dataDir, git: deps.git, repo, ds, log });
  }

  async function refreshCatalogueBestEffort(repo: RepoHandle, ds: DesignSystemGitLabRecord): Promise<void> {
    try {
      await refreshCatalogue(repo, ds);
    } catch (err) {
      log(`[ds-versions] ${ds.designSystemId}: catalogue refresh after fetch failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function finishPublishing(actor: RunActor, ds: DesignSystemGitLabRecord, input: string): Promise<TagVersionOutcome> {
    const version = canonicalOrThrow(input);
    return deps.lease.withGitLabToken(actor, { operation: 'tag', projectId: ds.id }, async (lease, retry) => {
      // Notice a merge performed in GitLab's UI first (moves `open` → `merged`), then tag.
      await refreshWithToken(actor, ds, lease.token, retry);
      return tagVersionWithToken(actor, ds, version, lease.token, null);
    });
  }

  async function refreshWithToken(actor: RunActor, ds: DesignSystemGitLabRecord, token: string, retry: RetrySignal | null): Promise<{ pending: DesignSystemVersionProposalRow | null }> {
    const g = ds.metadata.gitlab;
    const clone = await deps.clones.ensureUserClone(actor, ds);
    const fetchStartedAt = now();
    await deps.remote.fetchAllWithToken(clone.repo, g.pathWithNamespace, token, retry, { tags: true });
    // A merge performed in GitLab's UI reaches the catalogue through this fetch too.
    await refreshCatalogueBestEffort(clone.repo, ds);
    // F16: tags created, moved or removed directly in GitLab; then the mirror (pins recorded commits).
    await syncTagsBestEffort(clone.repo, ds, { fetchStartedAt });
    await mirrorTag(ds, token).catch((err) => log(`[ds-versions] ${ds.designSystemId}: mirror update failed: ${err instanceof Error ? err.message : String(err)}`));
    const at = await versionAtTeamHead(clone.repo, g.defaultBranch).catch(() => null);
    for (const p of listDesignSystemVersionProposals(deps.db, ds.designSystemId)) {
      if (p.state !== 'open' || !p.mrIid) continue;
      const mr = await deps.api.mergeRequest(token, g.projectId, p.mrIid, retry).catch(() => null);
      if (!mr) continue;
      if (mr.state === 'merged') upsertDesignSystemVersionProposal(deps.db, { designSystemId: ds.designSystemId, version: p.version, state: 'merged', updatedAt: now() });
      else if (mr.state === 'closed') upsertDesignSystemVersionProposal(deps.db, { designSystemId: ds.designSystemId, version: p.version, state: 'closed', updatedAt: now() });
    }
    // The team head names a version for which no proposal exists at all (proposed from another daemon): record it as merged.
    if (at?.version && !getDesignSystemVersionProposal(deps.db, ds.designSystemId, at.version)) {
      const r = row(ds);
      if (r.latestVersion !== at.version) upsertDesignSystemVersionProposal(deps.db, { designSystemId: ds.designSystemId, version: at.version, mrIid: 0, proposerHubUserId: actor.hubUserId, state: 'merged', updatedAt: now() });
    }
    const pending = listDesignSystemVersionProposals(deps.db, ds.designSystemId).find((p) => p.state === 'merged') ?? null;
    return { pending };
  }

  async function refresh(actor: RunActor, ds: DesignSystemGitLabRecord): Promise<{ pending: DesignSystemVersionProposalRow | null }> {
    return deps.lease.withGitLabToken(actor, { operation: 'fetch', projectId: ds.id }, (lease, retry) => refreshWithToken(actor, ds, lease.token, retry));
  }

  const service: DesignSystemVersionsService & { onMerged: typeof onMerged } = {
    proposeVersion,
    publishWithVersion,
    tagVersionWithToken,
    finishPublishing,
    refresh,
    materializeVersion,
    resolveVersion,
    list,
    syncTags,
    mirrorDir,
    proposals: (id) => listDesignSystemVersionProposals(deps.db, id),
    onMerged,
  };
  return service;
}

export type DesignSystemVersionsServiceWithHook = ReturnType<typeof createDesignSystemVersionsService> & {
  onMerged(actor: RunActor, ds: DesignSystemGitLabRecord, iid: number, token: string): Promise<void>;
};
