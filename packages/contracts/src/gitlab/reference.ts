/**
 * #27 G1 — the pure GitLab reference grammar (specs/current/agent-gitlab-access.md §3.1).
 *
 * Turns whatever a user or an agent wrote — a web URL, an ssh remote, a bare
 * `group/proj`, GitLab's `group/proj#12` / `group/proj!34` reference syntax, a
 * numeric id, or a truncated `…-engineering/infery-ui` as the UI displays it —
 * into a repository locator plus a target. It never decides which ref a
 * `<ref>/<path>` tail names (the daemon splits that against the real
 * branches and tags) and it never talks to GitLab.
 *
 * Only the instance the hub reports (`/me.gitlab.url`) is accepted; any other
 * host answers `{ ok:false, reason:'host' }` → `GITLAB_HOST_NOT_CONFIGURED`.
 */

export type GitLabRepoLocator =
  | { by: 'path'; path: string }
  | { by: 'id'; id: number }
  /**
   * `anchored`: the suffix must start at a path-segment boundary (`infery-ui`,
   * `…/infery-ui`); a leading `…` without a slash is a wildcard inside a segment.
   */
  | { by: 'suffix'; suffix: string; anchored: boolean };

export type ParsedGitLabTarget =
  | { kind: 'repository' }
  /** `<ref>/<path>` exactly as written; the daemon splits it on real refs. */
  | { kind: 'tree' | 'file'; refAndPath: string }
  | { kind: 'commit'; sha: string }
  | { kind: 'issue' | 'merge-request'; iid: number };

export type GitLabResolvedBy = 'url' | 'path' | 'id' | 'suffix' | 'reference-syntax';

export type ParsedGitLabReference =
  | { ok: true; repo: GitLabRepoLocator; target: ParsedGitLabTarget; resolvedBy: GitLabResolvedBy }
  | { ok: false; reason: 'host' | 'invalid' };

export interface ParseGitLabReferenceOptions {
  /** Hub `/me.gitlab.url`; null when the hub reports no GitLab. */
  gitlabUrl: string | null;
}

const MAX_REFERENCE_LENGTH = 2048;
export const MAX_GITLAB_REPOSITORY_PATH_BYTES = 1024;
const NAMESPACE_SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/u;
const SHA_RE = /^[0-9a-f]{7,40}$/iu;
const IID_RE = /^[1-9][0-9]{0,9}$/u;
const ELLIPSIS_RE = /^(?:…|\.\.\.)/u;

const INVALID = { ok: false, reason: 'invalid' } as const;
const FOREIGN = { ok: false, reason: 'host' } as const;

/** §3.1 path rule: no `..`, no NUL, no leading `/`, no empty segment, ≤1024 bytes. */
export function isSafeGitLabRepositoryPath(value: string): boolean {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (new TextEncoder().encode(value).length > MAX_GITLAB_REPOSITORY_PATH_BYTES) return false;
  if (value.includes('\0') || value.startsWith('/')) return false;
  return value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function namespacePath(raw: string): string | null {
  const trimmed = raw.replace(/\/+$/u, '').replace(/\.git$/u, '');
  if (!trimmed) return null;
  const segments = trimmed.split('/');
  if (segments.length < 2) return null;
  if (!segments.every((segment) => NAMESPACE_SEGMENT_RE.test(segment) && segment !== '..')) return null;
  return segments.join('/');
}

function decodeSegments(pathname: string): string | null {
  try {
    return pathname.split('/').map((segment) => decodeURIComponent(segment)).join('/');
  } catch {
    return null;
  }
}

function instanceOf(gitlabUrl: string | null): { origin: string; hostname: string; basePath: string } | null {
  if (!gitlabUrl) return null;
  try {
    const url = new URL(gitlabUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return { origin: url.origin.toLowerCase(), hostname: url.hostname.toLowerCase(), basePath: url.pathname.replace(/\/+$/u, '') };
  } catch {
    return null;
  }
}

function positiveInt(raw: string): number | null {
  if (!IID_RE.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** `<project path>[/-/<kind>/<rest>]` once host and base path are stripped. */
function parseWebPath(rest: string): ParsedGitLabReference {
  const decoded = decodeSegments(rest.replace(/^\/+/u, ''));
  if (decoded === null || decoded.includes('\0')) return INVALID;
  const marker = decoded.indexOf('/-/');
  const projectPart = marker === -1 ? decoded : decoded.slice(0, marker);
  const path = namespacePath(projectPart);
  if (!path) return INVALID;
  const repo = { by: 'path', path } as const;
  if (marker === -1) return { ok: true, repo, target: { kind: 'repository' }, resolvedBy: 'url' };
  const tail = decoded.slice(marker + 3).replace(/\/+$/u, '');
  const slash = tail.indexOf('/');
  const kind = slash === -1 ? tail : tail.slice(0, slash);
  const value = slash === -1 ? '' : tail.slice(slash + 1);
  switch (kind) {
    case 'tree':
    case 'blob':
    case 'raw': {
      if (!value) return kind === 'tree' ? { ok: true, repo, target: { kind: 'repository' }, resolvedBy: 'url' } : INVALID;
      if (!isSafeGitLabRepositoryPath(value)) return INVALID;
      return { ok: true, repo, target: { kind: kind === 'tree' ? 'tree' : 'file', refAndPath: value }, resolvedBy: 'url' };
    }
    case 'commit':
      return SHA_RE.test(value) ? { ok: true, repo, target: { kind: 'commit', sha: value.toLowerCase() }, resolvedBy: 'url' } : INVALID;
    case 'issues':
    case 'work_items':
    case 'merge_requests': {
      if (kind === 'work_items' && !value) return { ok: true, repo, target: { kind: 'repository' }, resolvedBy: 'url' };
      const iid = positiveInt(value);
      if (iid === null) return INVALID;
      return { ok: true, repo, target: { kind: kind === 'merge_requests' ? 'merge-request' : 'issue', iid }, resolvedBy: 'url' };
    }
    default:
      // Any other project page (`-/pipelines`, `-/wikis`, …) still names the repository.
      return { ok: true, repo, target: { kind: 'repository' }, resolvedBy: 'url' };
  }
}

export function parseGitLabReference(input: string, options: ParseGitLabReferenceOptions): ParsedGitLabReference {
  if (typeof input !== 'string') return INVALID;
  const raw = input.trim();
  if (!raw || raw.length > MAX_REFERENCE_LENGTH || raw.includes('\0')) return INVALID;
  const instance = instanceOf(options.gitlabUrl);

  // scp-like ssh remote: git@host:group/proj.git
  const scp = /^[A-Za-z0-9._-]+@([^:/]+):(.+)$/u.exec(raw);
  if (scp) {
    if (!instance || scp[1]!.toLowerCase() !== instance.hostname) return FOREIGN;
    const path = namespacePath(scp[2]!);
    return path ? { ok: true, repo: { by: 'path', path }, target: { kind: 'repository' }, resolvedBy: 'url' } : INVALID;
  }

  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//u.test(raw)) {
    // WHATWG URL parsing silently collapses `..` / `.` segments; refuse them first.
    const rawPath = raw.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/]*/u, '').split(/[?#]/u)[0] ?? '';
    if (rawPath.split('/').some((segment) => /^(?:\.|%2e){1,2}$/iu.test(segment))) return INVALID;
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return INVALID;
    }
    if (!instance) return FOREIGN;
    if (url.protocol === 'ssh:') {
      if (url.hostname.toLowerCase() !== instance.hostname) return FOREIGN;
      if (url.password) return INVALID;
      const path = namespacePath(url.pathname.replace(/^\/+/u, ''));
      return path ? { ok: true, repo: { by: 'path', path }, target: { kind: 'repository' }, resolvedBy: 'url' } : INVALID;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return FOREIGN;
    if (url.origin.toLowerCase() !== instance.origin) return FOREIGN;
    if (url.username || url.password) return INVALID;
    const pathname = url.pathname;
    if (instance.basePath) {
      if (pathname !== instance.basePath && !pathname.startsWith(`${instance.basePath}/`)) return FOREIGN;
    }
    return parseWebPath(pathname.slice(instance.basePath.length));
  }

  if (/^[0-9]+$/u.test(raw)) {
    const id = positiveInt(raw);
    return id === null ? INVALID : { ok: true, repo: { by: 'id', id }, target: { kind: 'repository' }, resolvedBy: 'id' };
  }

  if (ELLIPSIS_RE.test(raw)) {
    let suffix = raw.replace(ELLIPSIS_RE, '');
    const anchored = suffix.startsWith('/');
    suffix = suffix.replace(/^\/+/u, '').replace(/\/+$/u, '');
    if (!suffix || !suffix.split('/').every((segment) => /^[A-Za-z0-9_.-]+$/u.test(segment) && segment !== '..' && segment !== '.')) return INVALID;
    return { ok: true, repo: { by: 'suffix', suffix, anchored }, target: { kind: 'repository' }, resolvedBy: 'suffix' };
  }

  const syntax = /^(.+?)([#!])([^#!]*)$/u.exec(raw);
  if (syntax) {
    const path = namespacePath(syntax[1]!);
    const iid = positiveInt(syntax[3]!);
    if (!path || iid === null) return INVALID;
    return { ok: true, repo: { by: 'path', path }, target: { kind: syntax[2] === '#' ? 'issue' : 'merge-request', iid }, resolvedBy: 'reference-syntax' };
  }

  if (!raw.includes('/')) {
    return NAMESPACE_SEGMENT_RE.test(raw)
      ? { ok: true, repo: { by: 'suffix', suffix: raw, anchored: true }, target: { kind: 'repository' }, resolvedBy: 'suffix' }
      : INVALID;
  }
  const path = namespacePath(raw);
  return path ? { ok: true, repo: { by: 'path', path }, target: { kind: 'repository' }, resolvedBy: 'path' } : INVALID;
}

/** Does `pathWithNamespace` end with a parsed suffix locator? Case-insensitive, as GitLab paths are. */
export function gitLabPathMatchesSuffix(pathWithNamespace: string, suffix: string, anchored: boolean): boolean {
  const full = pathWithNamespace.toLowerCase();
  const tail = suffix.toLowerCase();
  if (full === tail) return true;
  if (!full.endsWith(tail)) return false;
  return anchored ? full.endsWith(`/${tail}`) : true;
}

export interface ExtractGitLabReferencesOptions extends ParseGitLabReferenceOptions {
  /** At most this many distinct references (§3.2: five per run). */
  max?: number;
}

// §3.2 — the forms a person writes when they mean a repository on the
// configured instance. Bare `group/proj` is deliberately absent: in prose it is
// indistinguishable from a file path (`src/components`), and a wrong guess
// would become a false "cannot be read" fact. The agent can still resolve it.
const URL_TOKEN_RE = /\b(?:https?|ssh):\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+/gu;
const SCP_TOKEN_RE = /\b[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[A-Za-z0-9_][A-Za-z0-9_./-]*/gu;
const SUFFIX_TOKEN_RE = /(?:…|\.\.\.)\/?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)+/gu;
const SYNTAX_TOKEN_RE = /(?<![A-Za-z0-9_./:@-])[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)+[#!][1-9][0-9]{0,9}(?![A-Za-z0-9_])/gu;
const TRAILING_PUNCTUATION_RE = /[.,;:!?)\]}>'"]+$/u;

/**
 * The GitLab references in a user's message that name the configured instance,
 * in order of appearance, deduplicated, at most `max` (default 5). Each one
 * parses with `parseGitLabReference`; foreign hosts are never returned.
 */
export function extractGitLabReferences(text: string, options: ExtractGitLabReferencesOptions): string[] {
  const max = options.max ?? 5;
  if (typeof text !== 'string' || !text || max <= 0 || !instanceOf(options.gitlabUrl)) return [];
  const found: Array<{ at: number; value: string }> = [];
  const taken: Array<[number, number]> = [];
  const overlaps = (start: number, end: number) => taken.some(([s, e]) => start < e && end > s);
  for (const re of [URL_TOKEN_RE, SCP_TOKEN_RE, SUFFIX_TOKEN_RE, SYNTAX_TOKEN_RE]) {
    for (const match of text.matchAll(re)) {
      const start = match.index ?? 0;
      let value = match[0];
      // `.git` survives trailing-punctuation trimming; `!3` / `#12` must not be read as punctuation.
      if (re !== SYNTAX_TOKEN_RE) value = value.replace(TRAILING_PUNCTUATION_RE, '');
      const end = start + value.length;
      if (!value || overlaps(start, end)) continue;
      const parsed = parseGitLabReference(value, options);
      if (!parsed.ok) continue;
      taken.push([start, end]);
      found.push({ at: start, value });
    }
  }
  const out: string[] = [];
  for (const { value } of found.sort((a, b) => a.at - b.at)) {
    if (!out.includes(value)) out.push(value);
    if (out.length >= max) break;
  }
  return out;
}
