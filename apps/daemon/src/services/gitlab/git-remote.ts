// F14c §2.6 — the ONLY consumer of `GitRunOptions.credential`. Every remote
// argv carries the full https URL rebuilt from the hub's `/me.gitlab.url` on
// every call (I3); `remote add origin` exists only so `refs/remotes/origin/*`
// has a home. Every call passes `{ cwd, gitDir }` so a hostile work tree can
// supply no config (I4). Auth failures become `retry.rejected()` so
// `withGitLabToken` re-leases once; 403/404 become `GITLAB_FORBIDDEN`.

import { gitlabUrls } from '@open-design/contracts';

import type { RunActor } from '../../auth/principal.js';
import { GIT_TIMEOUTS, GitCommandError, ProjectHistoryError, mintOwnBranchCreateTicket, type OwnBranchCreateTicket, type GitTool } from '../project-history/git.js';
import { repoRunOpts, type RepoHandle } from '../project-history/repo.js';
import { DS_TAG_FETCH_REFSPEC, FETCH_REFSPEC, assertTokenFreeUrl, isBootstrapRefspecShape, isTagRefspecShape, pushRefspec, type BootstrapRefspec, type PushRefspec, type TagRefspec } from './refs.js';
import { isMintedBootstrapTicket, type BootstrapTicket } from './scaffold-store.js';
import { GitLabTokenRejected, type RetrySignal, type TokenLeaseService } from './token-lease.js';

export class GitLabRemoteError extends ProjectHistoryError {
  constructor(code: 'GITLAB_FORBIDDEN' | 'GITLAB_PUSH_REJECTED' | 'GITLAB_UNAVAILABLE', status: number, message: string, details?: Record<string, unknown>) {
    super(code, status, message, details);
    this.name = 'GitLabRemoteError';
  }
}

export interface GitRemoteDeps {
  git: GitTool;
  lease: TokenLeaseService;
  /** The hub's `/me.gitlab.url` snapshot (F14a); read on every call. */
  gitlabUrl: () => string | null;
  log?: (message: string) => void;
}

export type PushOutcome = { kind: 'pushed'; lines: string[] } | { kind: 'up-to-date' };

export interface GitRemote {
  /** `remote add origin <url>`; no credential. */
  remoteAdd(repo: RepoHandle, pathWithNamespace: string): Promise<void>;
  /**
   * `fetch --no-tags --no-write-fetch-head -- <url> +refs/heads/*:refs/remotes/origin/*` (full, never `--depth`).
   * `updated` = refs under `refs/remotes/origin/` whose sha changed or appeared, from a
   * `for-each-ref` snapshot before/after (no `--porcelain`: that needs git ≥ 2.41 and the
   * agent image ships 2.39).
   */
  fetchAll(actor: RunActor | null, repo: RepoHandle, pathWithNamespace: string, op: 'clone' | 'fetch', projectId?: string): Promise<{ updated: string[] }>;
  /** `ls-remote --heads --exit-code -- <url>` → name → sha. */
  lsRemoteHeads(actor: RunActor | null, repo: RepoHandle, pathWithNamespace: string, projectId?: string): Promise<Map<string, string>>;
  lsRemoteHeadsWithToken(repo: RepoHandle, pathWithNamespace: string, token: string, retry: RetrySignal | null): Promise<Map<string, string>>;
  /** `push --porcelain -- <url> <spec>`; porcelain `!` → GITLAB_PUSH_REJECTED 409. */
  push(actor: RunActor | null, repo: RepoHandle, pathWithNamespace: string, spec: PushRefspec, projectId?: string): Promise<PushOutcome>;
  /**
   * F14d J1 — the ONLY push whose refspec targets the default branch. Same
   * argv shape as `push`; the seam accepts it only with `pushKind:'bootstrap'`
   * and the single-use ticket `scaffold-store.ts` minted at step `bootstrap`.
   */
  pushBootstrap(actor: RunActor | null, repo: RepoHandle, pathWithNamespace: string, spec: BootstrapRefspec, ticket: BootstrapTicket, projectId?: string): Promise<PushOutcome>;
  /**
   * F14d J6 — the same fetch / own-line push with a token the caller already
   * leased (preflight and publish hold ONE lease per request). `retry` may be
   * null once a write has happened (a 401 then surfaces as GITLAB_FORBIDDEN
   * instead of re-running the caller's closure).
   */
  fetchAllWithToken(repo: RepoHandle, pathWithNamespace: string, token: string, retry: RetrySignal | null, opts?: { tags?: boolean }): Promise<{ updated: string[] }>;
  pushWithToken(repo: RepoHandle, pathWithNamespace: string, actor: RunActor, ref: string, token: string, retry: RetrySignal | null): Promise<PushOutcome>;
  /** Creates an exact actor-owned ref only if absent; never advances an occupied ref. */
  createOwnLineWithToken(repo: RepoHandle, pathWithNamespace: string, actor: RunActor, ref: string, token: string, retry: RetrySignal | null): Promise<PushOutcome>;
  /**
   * F14h H2/H4 — the ONLY push whose refspec targets `refs/tags/*`: a branded
   * `TagRefspec` on a `kind:'design-system'` repo, with a token the caller
   * already leased (the tag rides inside the publish / merge / tag closure).
   * Porcelain `!` (already exists at other content) → GITLAB_PUSH_REJECTED.
   */
  pushTagWithToken(repo: RepoHandle, pathWithNamespace: string, spec: TagRefspec, token: string, retry: RetrySignal | null): Promise<PushOutcome>;
  /** `ls-remote --tags -- <url>` → `v<x>` → sha (peeled `^{}` entries win), with an already-leased token. */
  lsRemoteTagsWithToken(repo: RepoHandle, pathWithNamespace: string, token: string, retry: RetrySignal | null): Promise<Map<string, string>>;
  forEachRef(repo: RepoHandle, prefix: string): Promise<Array<{ ref: string; sha: string }>>;
  mergeBase(repo: RepoHandle, a: string, b: string): Promise<string | null>;
  isAncestor(repo: RepoHandle, ancestor: string, descendant: string): Promise<boolean>;
  symbolicRef(repo: RepoHandle): Promise<string>;
  /** The token-free https clone URL for `pathWithNamespace` (throws GITLAB_UNAVAILABLE when the hub reported no GitLab). */
  cloneUrl(pathWithNamespace: string): string;
}

const AUTH_RE = /Authentication failed|HTTP Basic: Access denied|HTTP 401|The requested URL returned error: 401|could not read Username|terminal prompts disabled/iu;
const FORBIDDEN_RE = /HTTP 403|returned error: 403|forbidden|not allowed|HTTP 404|returned error: 404|repository .* not found/iu;
const SHA_RE = /^[0-9a-f]{40}$/u;

/**
 * Pure classification of a remote verb's stderr. Order matters: auth (401)
 * first, then 403/404 — git spells an HTTP 403 as
 * `fatal: unable to access '<url>/': The requested URL returned error: 403`,
 * so the forbidden check must win over any "unable to access" reachability
 * heuristic; everything else is a retryable outage.
 */
export function classifyRemoteStderr(stderr: string): 'rejected' | 'forbidden' | 'unavailable' {
  if (AUTH_RE.test(stderr)) return 'rejected';
  if (FORBIDDEN_RE.test(stderr)) return 'forbidden';
  return 'unavailable';
}

export function createGitRemote(deps: GitRemoteDeps): GitRemote {
  const { git } = deps;
  const log = deps.log ?? ((m: string) => console.warn(m));
  const allowInsecure = git.config.allowInsecureRemote;

  function cloneUrl(pathWithNamespace: string): string {
    const base = deps.gitlabUrl();
    if (!base) throw new GitLabRemoteError('GITLAB_UNAVAILABLE', 503, 'this hub has no GitLab configured');
    const url = gitlabUrls({ gitlabUrl: base }).cloneHttps(pathWithNamespace);
    const parsed = new URL(url);
    if (parsed.username || parsed.password) throw new GitLabRemoteError('GITLAB_UNAVAILABLE', 503, 'GitLab URL must not carry credentials');
    if (parsed.protocol !== 'https:' && !allowInsecure) {
      log('[gitlab] refusing a non-https GitLab URL from the hub');
      throw new GitLabRemoteError('GITLAB_UNAVAILABLE', 503, 'GitLab must be reachable over https');
    }
    return assertTokenFreeUrl(url, { allowInsecure });
  }

  /** Classifies an exit-128 remote failure; `retry.rejected()` on auth. */
  function classifyFailure(err: unknown, retry: RetrySignal | null): never {
    // Already a lease-level signal (re-lease / revoke): never re-translate it.
    if (err instanceof GitLabTokenRejected) throw err;
    if (err instanceof GitCommandError) {
      const kind = classifyRemoteStderr(err.stderr);
      if (kind === 'rejected') {
        if (retry) throw retry.rejected();
        throw new GitLabRemoteError('GITLAB_FORBIDDEN', 403, 'GitLab refused the credentials');
      }
      if (kind === 'forbidden') throw new GitLabRemoteError('GITLAB_FORBIDDEN', 403, 'you do not have access to this GitLab project');
      throw new GitLabRemoteError('GITLAB_UNAVAILABLE', 503, `GitLab ${err.subcommand} failed`, { exitCode: err.exitCode, retryable: true });
    }
    throw err;
  }

  async function remoteAdd(repo: RepoHandle, pathWithNamespace: string): Promise<void> {
    const url = cloneUrl(pathWithNamespace);
    const opts = repoRunOpts(repo);
    // `remote add` twice is exit 3 ("already exists"); tolerate and continue.
    await git.run('remote', ['add', '--', 'origin', url], { ...opts, okExitCodes: [0, 3], timeoutMs: GIT_TIMEOUTS.remote });
  }

  async function fetchAll(actor: RunActor | null, repo: RepoHandle, pathWithNamespace: string, op: 'clone' | 'fetch', projectId?: string): Promise<{ updated: string[] }> {
    // URL first: a hub without GitLab fails before any reveal.
    cloneUrl(pathWithNamespace);
    // F14h: version tags ride along only for design-system repos (the handle's `remote.kind`).
    const tags = repo.remote?.kind === 'design-system';
    return deps.lease.withGitLabToken(actor, { operation: op, ...(projectId ? { projectId } : {}) }, (lease, retry) => fetchAllWithToken(repo, pathWithNamespace, lease.token, retry, { tags }));
  }

  async function fetchAllWithToken(repo: RepoHandle, pathWithNamespace: string, token: string, retry: RetrySignal | null, opts: { tags?: boolean } = {}): Promise<{ updated: string[] }> {
    const url = cloneUrl(pathWithNamespace);
    const before = await originRefs(repo);
    try {
      await git.run('fetch', ['--no-tags', '--no-write-fetch-head', '--', url, FETCH_REFSPEC], {
        ...repoRunOpts(repo),
        credential: { token },
        timeoutMs: GIT_TIMEOUTS.fetchFull,
      });
      // F14h: version tags are fetched only for design-system repos (`opts.tags`), by the explicit `v*` refspec — never `--tags`.
      // F16: a separate, pruning fetch so a tag deleted in GitLab disappears locally too (tag discovery then
      // compares what remains against the commits it recorded; a forced update never re-points a known version).
      // `--prune` applies only to this refspec's destination (`refs/tags/v*`), never to the remote-tracking heads.
      if (opts.tags) {
        await git.run('fetch', ['--no-tags', '--no-write-fetch-head', '--prune', '--', url, DS_TAG_FETCH_REFSPEC], {
          ...repoRunOpts(repo),
          credential: { token },
          timeoutMs: GIT_TIMEOUTS.fetchFull,
        });
      }
    } catch (err) {
      return classifyFailure(err, retry);
    }
    const after = await originRefs(repo);
    const updated: string[] = [];
    for (const [ref, sha] of after) if (before.get(ref) !== sha) updated.push(ref);
    return { updated };
  }

  async function originRefs(repo: RepoHandle): Promise<Map<string, string>> {
    return new Map((await forEachRef(repo, 'refs/remotes/origin/')).map((r) => [r.ref, r.sha] as const));
  }

  async function lsRemoteHeads(actor: RunActor | null, repo: RepoHandle, pathWithNamespace: string, projectId?: string): Promise<Map<string, string>> {
    return deps.lease.withGitLabToken(actor, { operation: 'fetch', ...(projectId ? { projectId } : {}) }, (lease, retry) => lsRemoteHeadsWithToken(repo, pathWithNamespace, lease.token, retry));
  }

  async function lsRemoteHeadsWithToken(repo: RepoHandle, pathWithNamespace: string, token: string, retry: RetrySignal | null): Promise<Map<string, string>> {
    const url = cloneUrl(pathWithNamespace);
    try {
      const r = await git.run('ls-remote', ['--heads', '--', url], {
        ...repoRunOpts(repo),
        credential: { token },
        timeoutMs: GIT_TIMEOUTS.lsRemote,
        okExitCodes: [0, 2],
      });
      const out = new Map<string, string>();
      for (const line of r.stdout.toString('utf8').split('\n')) {
        const [sha, ref] = line.trim().split(/\s+/u);
        if (sha && ref && SHA_RE.test(sha) && ref.startsWith('refs/heads/')) out.set(ref.slice('refs/heads/'.length), sha);
      }
      return out;
    } catch (err) {
      return classifyFailure(err, retry);
    }
  }

  async function push(actor: RunActor | null, repo: RepoHandle, pathWithNamespace: string, spec: PushRefspec, projectId?: string): Promise<PushOutcome> {
    return pushWith(actor, repo, pathWithNamespace, spec, { pushKind: 'own' }, projectId);
  }

  async function pushBootstrap(actor: RunActor | null, repo: RepoHandle, pathWithNamespace: string, spec: BootstrapRefspec, ticket: BootstrapTicket, projectId?: string): Promise<PushOutcome> {
    // Pre-spawn, pre-lease (J1): a forged spec or a ticket the store did not mint never costs a reveal.
    if (!isBootstrapRefspecShape(spec)) throw new GitLabRemoteError('GITLAB_PUSH_REJECTED', 409, 'bootstrap refspec refused');
    if (!isMintedBootstrapTicket(ticket) || ticket.projectId !== projectId) throw new GitLabRemoteError('GITLAB_PUSH_REJECTED', 409, 'bootstrap ticket refused');
    return pushWith(actor, repo, pathWithNamespace, spec, { pushKind: 'bootstrap', bootstrapTicket: ticket }, projectId);
  }

  async function pushWith(actor: RunActor | null, repo: RepoHandle, pathWithNamespace: string, spec: string, gate: { pushKind: 'own' } | { pushKind: 'bootstrap'; bootstrapTicket: BootstrapTicket }, projectId?: string): Promise<PushOutcome> {
    cloneUrl(pathWithNamespace);
    const ref = spec.split(':')[0]!;
    return deps.lease.withGitLabToken(actor, { operation: 'push', ...(projectId ? { projectId } : {}), ref }, (lease, retry) => pushSpecWithToken(repo, pathWithNamespace, spec, gate, lease.token, retry));
  }

  async function pushWithToken(repo: RepoHandle, pathWithNamespace: string, actor: RunActor, ref: string, token: string, retry: RetrySignal | null): Promise<PushOutcome> {
    // `pushRefspec` brands the spec (throws GITLAB_BRANCH_NOT_OWNED / GITLAB_REF_INVALID for a foreign or malformed ref).
    return pushSpecWithToken(repo, pathWithNamespace, pushRefspec(actor, ref), { pushKind: 'own' }, token, retry);
  }

  async function createOwnLineWithToken(repo: RepoHandle, pathWithNamespace: string, actor: RunActor, ref: string, token: string, retry: RetrySignal | null): Promise<PushOutcome> {
    const spec = pushRefspec(actor, ref);
    const ticket = mintOwnBranchCreateTicket(spec);
    try { return await pushSpecWithToken(repo, pathWithNamespace, spec, { pushKind: 'own-create', ownCreateTicket: ticket }, token, retry); }
    catch (error) {
      if (error instanceof GitLabRemoteError && error.code === 'GITLAB_PUSH_REJECTED') throw new ProjectHistoryError('GITLAB_ASSOCIATION_REF_MOVED', 409, 'the work line is already occupied');
      throw error;
    }
  }

  async function pushTagWithToken(repo: RepoHandle, pathWithNamespace: string, spec: TagRefspec, token: string, retry: RetrySignal | null): Promise<PushOutcome> {
    // Pre-spawn (H2/H4): a forged spec or a project repo never costs a spawn.
    if (!isTagRefspecShape(spec)) throw new GitLabRemoteError('GITLAB_PUSH_REJECTED', 409, 'version refspec refused');
    if (repo.remote?.kind !== 'design-system') throw new GitLabRemoteError('GITLAB_PUSH_REJECTED', 409, 'versions exist only for design systems');
    return pushSpecWithToken(repo, pathWithNamespace, spec, { pushKind: 'tag', repoKind: 'design-system' }, token, retry);
  }

  async function lsRemoteTagsWithToken(repo: RepoHandle, pathWithNamespace: string, token: string, retry: RetrySignal | null): Promise<Map<string, string>> {
    const url = cloneUrl(pathWithNamespace);
    try {
      const r = await git.run('ls-remote', ['--tags', '--', url], { ...repoRunOpts(repo), credential: { token }, timeoutMs: GIT_TIMEOUTS.lsRemote, okExitCodes: [0, 2] });
      const out = new Map<string, string>();
      const peeled = new Map<string, string>();
      for (const line of r.stdout.toString('utf8').split('\n')) {
        const [sha, ref] = line.trim().split(/\s+/u);
        if (!sha || !ref || !SHA_RE.test(sha) || !ref.startsWith('refs/tags/')) continue;
        const name = ref.slice('refs/tags/'.length);
        if (name.endsWith('^{}')) peeled.set(name.slice(0, -3), sha); else out.set(name, sha);
      }
      for (const [name, sha] of peeled) out.set(name, sha);
      return out;
    } catch (err) {
      return classifyFailure(err, retry);
    }
  }

  async function pushSpecWithToken(repo: RepoHandle, pathWithNamespace: string, spec: string, gate: { pushKind: 'own' } | { pushKind: 'own-create'; ownCreateTicket: OwnBranchCreateTicket } | { pushKind: 'bootstrap'; bootstrapTicket: BootstrapTicket } | { pushKind: 'tag'; repoKind: 'design-system' }, token: string, retry: RetrySignal | null): Promise<PushOutcome> {
    const url = cloneUrl(pathWithNamespace);
    let r;
    try {
      r = await git.run('push', ['--porcelain', ...(gate.pushKind === 'own-create' ? [`--force-with-lease=${gate.ownCreateTicket.ref}:`] : []), '--', url, spec], {
        ...repoRunOpts(repo),
        credential: { token },
        pushRefspec: spec,
        ...gate,
        timeoutMs: GIT_TIMEOUTS.push,
        okExitCodes: [0, 1],
      });
    } catch (err) {
      return classifyFailure(err, retry);
    }
    const lines = r.stdout.toString('utf8').split('\n').map((l) => l.trimEnd()).filter(Boolean);
    const rejected = lines.find((l) => l.startsWith('!'));
    if (rejected) throw new GitLabRemoteError('GITLAB_PUSH_REJECTED', 409, 'GitLab rejected the push; fetch and retry', { line: rejected.replace(/\s+/gu, ' ') });
    if (r.exitCode !== 0) throw new GitLabRemoteError('GITLAB_UNAVAILABLE', 503, 'GitLab push failed', { exitCode: r.exitCode });
    if (lines.some((l) => l.startsWith('='))) return { kind: 'up-to-date' };
    return { kind: 'pushed', lines };
  }

  async function forEachRef(repo: RepoHandle, prefix: string): Promise<Array<{ ref: string; sha: string }>> {
    if (!/^refs\/[A-Za-z0-9._\/-]*$/u.test(prefix) || prefix.includes('..')) throw new Error('invalid ref prefix');
    const r = await git.run('for-each-ref', ['--format=%(objectname) %(refname)', '--', prefix], repoRunOpts(repo));
    const out: Array<{ ref: string; sha: string }> = [];
    for (const line of r.stdout.toString('utf8').split('\n')) {
      const [sha, ref] = line.trim().split(' ');
      if (sha && ref && SHA_RE.test(sha)) out.push({ ref, sha });
    }
    return out;
  }

  async function mergeBase(repo: RepoHandle, a: string, b: string): Promise<string | null> {
    if (!SHA_RE.test(a) || !SHA_RE.test(b)) throw new Error('merge-base needs two object ids');
    const r = await git.run('merge-base', ['--end-of-options', a, b], { ...repoRunOpts(repo), okExitCodes: [0, 1] });
    if (r.exitCode !== 0) return null;
    const sha = r.stdout.toString('utf8').trim();
    return SHA_RE.test(sha) ? sha : null;
  }

  async function isAncestor(repo: RepoHandle, ancestor: string, descendant: string): Promise<boolean> {
    if (!SHA_RE.test(ancestor) || !SHA_RE.test(descendant)) throw new Error('is-ancestor needs two object ids');
    const r = await git.run('merge-base', ['--is-ancestor', '--end-of-options', ancestor, descendant], { ...repoRunOpts(repo), okExitCodes: [0, 1] });
    return r.exitCode === 0;
  }

  async function symbolicRef(repo: RepoHandle): Promise<string> {
    const r = await git.run('symbolic-ref', ['-q', 'HEAD'], { ...repoRunOpts(repo), okExitCodes: [0, 1] });
    return r.stdout.toString('utf8').trim();
  }

  return { remoteAdd, fetchAll, fetchAllWithToken, lsRemoteHeads, lsRemoteHeadsWithToken, push, pushBootstrap, pushWithToken, createOwnLineWithToken, pushTagWithToken, lsRemoteTagsWithToken, forEachRef, mergeBase, isAncestor, symbolicRef, cloneUrl };
}
