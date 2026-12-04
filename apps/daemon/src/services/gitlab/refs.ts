// F14c §3 — pure ref grammar for GitLab-backed projects. The numeric GitLab id
// is the authority for ownership (usernames rename); the daemon narrows every
// push to `<own ref>:<own ref>` through the branded `PushRefspec`, so a force
// push, a delete, a tag push, or a push to someone else's line cannot be
// expressed by any caller (I5). No I/O, no globals.

import { ProjectHistoryError } from '../project-history/git.js';

export class GitLabRefError extends ProjectHistoryError {
  constructor(code: 'GITLAB_ACTOR_REQUIRED' | 'GITLAB_REF_INVALID' | 'GITLAB_BRANCH_NOT_OWNED' | 'DS_VERSION_INVALID', status: 403 | 400, message: string, details?: Record<string, unknown>) {
    super(code, status, message, details);
    this.name = 'GitLabRefError';
  }
}

export const OWN_BRANCH_RE = /^od\/(\d+)-([a-z0-9._-]+)\/([a-z0-9][a-z0-9-]{0,62})$/u;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/u;
const DEFAULT_BRANCH_RE = /^[a-z0-9][a-z0-9._-]{0,254}$/u;
const HEADS = 'refs/heads/';

export type OwnBranch = { gitlabId: number; username: string; slug: string; ref: `refs/heads/od/${string}` };

export type GitLabActorIdentity = { gitlab?: { id: number; username: string } | undefined };

/** `od/<id>-<user>/<slug>` (no `refs/heads/`) → parsed, else null. */
export function parseOwnBranch(shortRef: string): OwnBranch | null {
  if (typeof shortRef !== 'string') return null;
  const m = OWN_BRANCH_RE.exec(shortRef);
  if (!m) return null;
  const gitlabId = Number(m[1]);
  if (!Number.isSafeInteger(gitlabId) || gitlabId < 0) return null;
  return { gitlabId, username: m[2]!, slug: m[3]!, ref: `${HEADS}${shortRef}` as OwnBranch['ref'] };
}

function requireGitLabIdentity(actor: GitLabActorIdentity): { id: number; username: string } {
  const g = actor?.gitlab;
  if (!g || !Number.isSafeInteger(g.id) || g.id < 0 || typeof g.username !== 'string' || g.username.length === 0) {
    throw new GitLabRefError('GITLAB_ACTOR_REQUIRED', 403, 'this action needs a signed-in GitLab identity');
  }
  return g;
}

/**
 * Username segment of the grammar: GitLab usernames may carry uppercase or
 * characters outside `[a-z0-9._-]`; the numeric id is the authority, so the
 * name is only display and is normalized rather than refused.
 */
export function branchUsername(username: string): string {
  const out = username.toLowerCase().replace(/[^a-z0-9._-]+/gu, '-').replace(/^-+|-+$/gu, '');
  return out.length > 0 ? out : 'user';
}

/** The actor's work line for `slug` (default `main`): `refs/heads/od/<id>-<user>/<slug>`. */
export function ownBranchFor(actor: GitLabActorIdentity, slug = 'main'): OwnBranch {
  const g = requireGitLabIdentity(actor);
  if (!SLUG_RE.test(slug)) throw new GitLabRefError('GITLAB_REF_INVALID', 400, 'work line name must be lowercase letters, digits and dashes', { slug });
  const short = `od/${g.id}-${branchUsername(g.username)}/${slug}`;
  const parsed = parseOwnBranch(short);
  if (!parsed) throw new GitLabRefError('GITLAB_REF_INVALID', 400, 'work line name is invalid', { slug });
  return parsed;
}

/**
 * `ref` (full `refs/heads/od/…` or short `od/…`) must be an own branch of
 * `actor` by numeric GitLab id (D7). 400 when the grammar does not match, 403
 * when it names another user's line.
 */
export function assertOwnBranchRef(actor: GitLabActorIdentity, ref: string): OwnBranch {
  const g = requireGitLabIdentity(actor);
  const short = typeof ref === 'string' && ref.startsWith(HEADS) ? ref.slice(HEADS.length) : ref;
  const parsed = parseOwnBranch(short);
  if (!parsed) throw new GitLabRefError('GITLAB_REF_INVALID', 400, 'not a Design Loom work-line ref');
  if (parsed.gitlabId !== g.id) throw new GitLabRefError('GITLAB_BRANCH_NOT_OWNED', 403, 'that work line belongs to another user');
  return parsed;
}

declare const pushBrand: unique symbol;
/** `<ref>:<ref>` of an own branch; only `pushRefspec` can mint one. */
export type PushRefspec = string & { readonly [pushBrand]: true };

export function pushRefspec(actor: GitLabActorIdentity, ref: string): PushRefspec {
  const own = assertOwnBranchRef(actor, ref);
  return `${own.ref}:${own.ref}` as PushRefspec;
}

/** Structural check used by the push gate: exactly `<own ref>:<same ref>`, no `+`, no tags. */
export function isPushRefspecShape(spec: string): boolean {
  if (typeof spec !== 'string' || spec.startsWith('+')) return false;
  const parts = spec.split(':');
  if (parts.length !== 2 || parts[0] !== parts[1] || !parts[0]) return false;
  return parts[0].startsWith(`${HEADS}od/`) && parseOwnBranch(parts[0].slice(HEADS.length)) !== null;
}

declare const bootstrapBrand: unique symbol;
/**
 * F14d J1 — `refs/heads/<default>:refs/heads/<default>`: the ONLY refspec that
 * may target the default branch, and only through `GitRemote.pushBootstrap`
 * with a single-use `BootstrapTicket` (`scaffold-store.ts`). Minted here alone.
 */
export type BootstrapRefspec = string & { readonly [bootstrapBrand]: true };

export function bootstrapRefspec(defaultBranch: string): BootstrapRefspec {
  const ref = localDefaultBranchRef(defaultBranch);
  return `${ref}:${ref}` as BootstrapRefspec;
}

/** Structural check used by the push gate for `pushKind:'bootstrap'`: exactly `refs/heads/<d>:refs/heads/<d>` with a default-branch name. */
export function isBootstrapRefspecShape(spec: string): boolean {
  if (typeof spec !== 'string' || spec.startsWith('+')) return false;
  const parts = spec.split(':');
  if (parts.length !== 2 || parts[0] !== parts[1] || !parts[0]) return false;
  if (!parts[0].startsWith(HEADS)) return false;
  return isDefaultBranchName(parts[0].slice(HEADS.length));
}

export const FETCH_REFSPEC = '+refs/heads/*:refs/remotes/origin/*' as const;

// ---------------------------------------------------------------------------
// F14h §2.2 / H2 — a design-system version is a tag `v<semver>`; F16 also
// accepts `v<n>` (n ≥ 1, ranked as `<n>.0.0`). The canonical version identity
// is the semver string; the tag name is how the repository spells it.

/** Bare `<major>.<minor>.<patch>`; no prerelease/build in v1. */
export const DS_VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
/** `v<semver>` or `v<n>`. */
export const DS_TAG_NAME_RE = /^v(?:(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)|[1-9]\d*)$/u;
const DS_TAG_REF_RE = /^refs\/tags\/v(?:(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)|[1-9]\d*)$/u;
/** Fetch refspec that brings version tags into a design-system repo (DS repos only; projects keep `--no-tags`). */
export const DS_TAG_FETCH_REFSPEC = '+refs/tags/v*:refs/tags/v*' as const;

export function assertDesignSystemVersion(version: string): string {
  if (typeof version !== 'string' || !DS_VERSION_RE.test(version)) {
    throw new GitLabRefError('DS_VERSION_INVALID', 400, 'version must be <major>.<minor>.<patch>', { version });
  }
  return version;
}

/** F16 — a version tag name (`v1.2.0` or `v3`). */
export function assertDesignSystemVersionTag(tag: string): string {
  if (typeof tag !== 'string' || !DS_TAG_NAME_RE.test(tag)) {
    throw new GitLabRefError('DS_VERSION_INVALID', 400, 'version tag must be v<major>.<minor>.<patch> or v<n>', { tag });
  }
  return tag;
}

/** `refs/tags/v<semver>` for a canonical version (the semver spelling). */
export function designSystemTagRef(version: string): `refs/tags/v${string}` {
  return `refs/tags/v${assertDesignSystemVersion(version)}`;
}

/** `refs/tags/<tag>` for a validated tag name of either spelling. */
export function designSystemTagRefForTag(tag: string): `refs/tags/v${string}` {
  return `refs/tags/${assertDesignSystemVersionTag(tag)}` as `refs/tags/v${string}`;
}

declare const tagBrand: unique symbol;
/** `refs/tags/v<x>:refs/tags/v<x>`; only `tagRefspec` can mint one. Never `+`, never a delete. */
export type TagRefspec = string & { readonly [tagBrand]: true };

export function tagRefspec(version: string): TagRefspec {
  const ref = designSystemTagRef(version);
  return `${ref}:${ref}` as TagRefspec;
}

/** F16 — the same brand for a tag name of either spelling (`v3`, `v1.2.0`). */
export function tagRefspecForTag(tag: string): TagRefspec {
  const ref = designSystemTagRefForTag(tag);
  return `${ref}:${ref}` as TagRefspec;
}

/** Structural check used by the push gate for `pushKind:'tag'`. */
export function isTagRefspecShape(spec: string): boolean {
  if (typeof spec !== 'string' || spec.startsWith('+')) return false;
  const parts = spec.split(':');
  if (parts.length !== 2 || parts[0] !== parts[1] || !parts[0]) return false;
  return DS_TAG_REF_RE.test(parts[0]);
}

export function isDefaultBranchName(name: string): boolean {
  return typeof name === 'string' && DEFAULT_BRANCH_RE.test(name) && !name.startsWith('od/') && !name.includes('..') && !name.endsWith('.lock');
}

export function remoteTrackingRef(defaultBranch: string): `refs/remotes/origin/${string}` {
  if (!isDefaultBranchName(defaultBranch)) throw new GitLabRefError('GITLAB_REF_INVALID', 400, 'invalid default branch name', { defaultBranch });
  return `refs/remotes/origin/${defaultBranch}`;
}

export function localDefaultBranchRef(defaultBranch: string): `refs/heads/${string}` {
  if (!isDefaultBranchName(defaultBranch)) throw new GitLabRefError('GITLAB_REF_INVALID', 400, 'invalid default branch name', { defaultBranch });
  return `refs/heads/${defaultBranch}`;
}

/**
 * A remote URL that may appear in argv: absolute `https:` (or `http:` only
 * when `allowInsecure`, e2e fake GitLab), no userinfo, no query, no fragment.
 */
export function assertTokenFreeUrl(url: string, opts: { allowInsecure?: boolean } = {}): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('remote url is not an absolute URL');
  }
  if (parsed.username || parsed.password || /\/\/[^/@]*@/u.test(url)) throw new Error('remote url must not carry credentials');
  if (parsed.protocol !== 'https:' && !(opts.allowInsecure && parsed.protocol === 'http:')) throw new Error('remote url must be https');
  if (parsed.search || parsed.hash) throw new Error('remote url must not carry a query or fragment');
  return url;
}
