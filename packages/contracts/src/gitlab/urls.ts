/**
 * F14 G8 — total, self-hosted-first GitLab URL derivation.
 *
 * Every GitLab URL the daemon or the web ever forms comes from here, seeded
 * with what the hub reported on `GET /api/v1/me` → `gitlab.url` /
 * `gitlab.pagesUrl`. Nothing in product source may hard-code a GitLab host;
 * `pnpm guard`'s "gitlab host literal" check enforces that syntactically.
 *
 * Pure: no I/O, no globals. Throws only on a malformed `gitlabUrl`, which is a
 * hub configuration error, never a per-request one.
 */

export interface GitLabUrlsInput {
  /** Hub `GITLAB_URL`: an `http(s)` origin, optionally with a base path (GitLab relative URL root). */
  gitlabUrl: string;
  /** Hub `GITLAB_PAGES_URL` or GitLab's own `/pages` answer; null/undefined = Pages origin unknown. */
  pagesUrl?: string | null;
}

export interface GitLabUrls {
  /** `<origin>[/<relative-root>]` without a trailing slash. */
  readonly base: string;
  /** Pages origin without a trailing slash, or null when unknown. */
  readonly pagesBase: string | null;
  /** REST v4: `api('projects/1')` → `<base>/api/v4/projects/1`. */
  api(path: string): string;
  /** OAuth: `oauth('token')` → `<base>/oauth/token`. */
  oauth(path: string): string;
  /** Web UI: `web('group/repo/-/merge_requests')`. */
  web(path: string): string;
  /** Smart-HTTP clone URL, always token-free: `<base>/<namespace>/<repo>.git`. */
  cloneHttps(pathWithNamespace: string): string;
  /** Merge-request page. */
  mr(pathWithNamespace: string, iid: number): string;
  /**
   * GitLab Pages URL for a project (optionally under a `path_prefix`, the
   * per-branch deployment). Null when the Pages origin is unknown.
   */
  pages(pathWithNamespace: string, pathPrefix?: string | null): string | null;
}

function normalizeBase(value: string, name: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an absolute http(s) URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`${name} must be an http(s) URL`);
  if (url.username || url.password || url.search || url.hash) throw new Error(`${name} must not carry credentials, a query, or a fragment`);
  const path = url.pathname.replace(/\/+$/, '');
  return `${url.origin}${path}`;
}

function trimSlashes(segment: string): string {
  return segment.replace(/^\/+/, '').replace(/\/+$/, '');
}

function assertPathWithNamespace(pathWithNamespace: string): string {
  const trimmed = trimSlashes(pathWithNamespace);
  if (!trimmed || trimmed.split('/').some((s) => s === '' || s === '.' || s === '..')) {
    throw new Error('pathWithNamespace must be <namespace>/<project>');
  }
  return trimmed;
}

export function gitlabUrls(input: GitLabUrlsInput): GitLabUrls {
  const base = normalizeBase(input.gitlabUrl, 'gitlabUrl');
  const pagesBase = input.pagesUrl ? normalizeBase(input.pagesUrl, 'pagesUrl') : null;
  const join = (root: string, ...segments: string[]): string => `${root}/${segments.map(trimSlashes).filter(Boolean).join('/')}`;
  return {
    base,
    pagesBase,
    api: (path) => join(base, 'api/v4', path),
    oauth: (path) => join(base, 'oauth', path),
    web: (path) => join(base, path),
    cloneHttps: (pathWithNamespace) => `${join(base, assertPathWithNamespace(pathWithNamespace))}.git`,
    mr: (pathWithNamespace, iid) => {
      if (!Number.isInteger(iid) || iid <= 0) throw new Error('iid must be a positive integer');
      return join(base, assertPathWithNamespace(pathWithNamespace), '-/merge_requests', String(iid));
    },
    pages: (pathWithNamespace, pathPrefix) => {
      if (!pagesBase) return null;
      const ns = assertPathWithNamespace(pathWithNamespace);
      return `${join(pagesBase, ns, pathPrefix ? trimSlashes(pathPrefix) : '')}/`;
    },
  };
}
