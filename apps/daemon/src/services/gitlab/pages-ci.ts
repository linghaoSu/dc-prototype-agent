// F14d §6 — GitLab Pages on CE: the capability probe (`probe_pages` step), the
// byte-exact daemon-owned `.gitlab-ci.yml` per `pagesMode`, and `refSlug`
// mirroring `CI_COMMIT_REF_SLUG`. The `subfolder` job rebuilds EVERY
// `main`/`od/*` folder from refs on each pipeline (D3): a Pages artifact
// replaces the whole site, so a per-ref copy would wipe every other line.

import type { GitLabPagesMode } from '@open-design/contracts';
import { gitlabUrls } from '@open-design/contracts';

import type { GitLabApi } from './gitlab-api.js';

/**
 * Static file types a published page may reference. Anything else is dropped
 * from `public/`: notes, env files and sources never reach Pages. Fonts are on
 * the list because design systems ship icon fonts next to their CSS.
 */
export const PAGES_PUBLISHED_EXTENSIONS = [
  'html', 'htm', 'css', 'js', 'mjs', 'artifact.json',
  'svg', 'png', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'ico',
  'woff2', 'woff', 'ttf', 'otf', 'eot',
  'mp4', 'webm',
] as const;

/** Job image: `alpine/git` using a public Docker Hub mirror. */
export const PAGES_JOB_IMAGE = 'm.daocloud.io/docker.io/alpine/git:latest';

const FIND_KEEP = PAGES_PUBLISHED_EXTENSIONS.map((ext) => `-name '*.${ext}'`).join(' -o ');
const LS_FILES_KEEP = PAGES_PUBLISHED_EXTENSIONS.map((ext) => `'*.${ext}'`).join(' ');

/** Shell body of the `subfolder` job's `script:`; T-pages-c runs exactly this against a bare repo. */
const SUBFOLDER_SCRIPT_LINES = [
  "git fetch --no-tags --prune origin '+refs/heads/*:refs/remotes/origin/*'",
  'rm -rf public && mkdir public',
  [
    "for ref in $(git for-each-ref --format='%(refname:short)' refs/remotes/origin/); do",
    '  name="${ref#origin/}"',
    '  case "$name" in HEAD) continue;; main|od/*) ;; *) continue;; esac',
    "  slug=$(printf '%s' \"$name\" | tr 'A-Z' 'a-z' | sed 's/[^a-z0-9]/-/g; s/^-*//' | cut -c1-63 | sed 's/-*$//')",
    '  mkdir -p "public/$slug"',
    '  git archive --format=tar "$ref" | tar -x -C "public/$slug"',
    `  find "public/$slug" -type f ! \\( ${FIND_KEEP} \\) -delete`,
    '  find "public/$slug" -type d -empty -delete',
    'done',
  ].join('\n'),
  // The site root lists every line and forwards to `main/`, so the bare Pages URL is not a 404.
  [
    '{',
    "  printf '%s\\n' '<!doctype html><meta charset=\"utf-8\"><meta http-equiv=\"refresh\" content=\"0; url=./main/\"><title>Design Loom</title><ul>'",
    '  for d in public/*/; do s=$(basename "$d"); printf \'<li><a href="./%s/">%s</a></li>\\n\' "$s" "$s"; done',
    "  printf '%s\\n' '</ul>'",
    '} > public/index.html',
  ].join('\n'),
] as const;

/** The `subfolder` job script as one POSIX shell program (what a runner executes line by line). */
export function pagesJobScript(): string {
  return `set -e\n${SUBFOLDER_SCRIPT_LINES.join('\n')}\n`;
}

const SUBFOLDER_CI = `pages:
  stage: deploy
  image:
    name: ${PAGES_JOB_IMAGE}
    entrypoint: [""]
  tags: [docker]
  variables:
    GIT_DEPTH: "0"
    GIT_STRATEGY: clone
  resource_group: pages
  script:
    - ${SUBFOLDER_SCRIPT_LINES[0]}
    - ${SUBFOLDER_SCRIPT_LINES[1]}
    - |
${SUBFOLDER_SCRIPT_LINES[2].split('\n').map((l) => `      ${l}`).join('\n')}
    - |
${SUBFOLDER_SCRIPT_LINES[3].split('\n').map((l) => `      ${l}`).join('\n')}
  artifacts:
    paths: [public]
  rules:
    - if: $CI_COMMIT_BRANCH
`;

const PATH_PREFIX_CI = `pages:
  stage: deploy
  image:
    name: ${PAGES_JOB_IMAGE}
    entrypoint: [""]
  tags: [docker]
  script:
    - mkdir -p public && git ls-files -z -- ${LS_FILES_KEEP} | xargs -0 -I{} sh -c 'mkdir -p "public/$(dirname "{}")" && cp "{}" "public/{}"'
  pages:
    path_prefix: "$CI_COMMIT_REF_SLUG"
  artifacts:
    paths: [public]
  rules:
    - if: $CI_COMMIT_BRANCH
`;

/** Byte-exact daemon-owned `.gitlab-ci.yml` per Pages mode (J7). `none`/`unknown` commit the CE-safe file. */
export const PROJECT_HISTORY_GITLAB_CI_V1: Readonly<Record<'subfolder' | 'path-prefix', string>> = Object.freeze({
  subfolder: SUBFOLDER_CI,
  'path-prefix': PATH_PREFIX_CI,
});

export function ciFileFor(mode: GitLabPagesMode): string {
  return mode === 'path-prefix' ? PROJECT_HISTORY_GITLAB_CI_V1['path-prefix'] : PROJECT_HISTORY_GITLAB_CI_V1.subfolder;
}

/**
 * Mirrors `CI_COMMIT_REF_SLUG`: lowercase, `[^a-z0-9]` → `-`, leading dashes
 * stripped, cut to 63, THEN trailing dashes stripped — the same order as the
 * shell line in the job (`cut -c1-63 | sed 's/-*$//'`), so a cut landing on a
 * dash names the same folder in both. Accepts full or short refs.
 */
export function refSlug(ref: string): string {
  const short = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
  return short.toLowerCase().replace(/[^a-z0-9]/gu, '-').replace(/^-+/u, '').slice(0, 63).replace(/-+$/u, '');
}

/** Per-line Pages link in either mode: `${pagesUrl}/${refSlug(ref)}/`. */
export function pagesUrlForRef(pagesUrl: string | null, ref: string): string | null {
  if (!pagesUrl) return null;
  return `${pagesUrl.replace(/\/+$/u, '')}/${refSlug(ref)}/`;
}

export function parseGitLabVersion(version: string): [number, number] | null {
  const m = /^(\d+)\.(\d+)/u.exec(version);
  return m ? [Number(m[1]), Number(m[2])] : null;
}

export interface PagesProbeInput {
  /** Hub `GITLAB_PAGES_URL`; wins over GitLab's own `/pages` answer when set. */
  pagesUrlOverride: string | null;
  pathWithNamespace: string;
  gitlabUrl: string;
}

export interface PagesProbeResult {
  pagesMode: GitLabPagesMode;
  pagesUrl: string | null;
  warnings: string[];
}

/**
 * §6.1 — reads capability, not version: `path-prefix` iff `enterprise` ∧
 * version ≥ 17.9 ∧ `GET /projects/:id/pages` 200. `pages_access_level:
 * 'disabled'` → `none`. Any thrown error → `unknown` with `pages_probe_failed`;
 * the probe never fails a scaffold.
 */
export async function probePagesMode(api: GitLabApi, token: string, projectId: number, input: PagesProbeInput): Promise<PagesProbeResult> {
  try {
    const meta = await api.metadata(token);
    const project = await api.project(token, projectId);
    if (!project) throw new Error('project vanished during the pages probe');
    if (project.pages_access_level === 'disabled') return { pagesMode: 'none', pagesUrl: null, warnings: [] };
    const pages = await api.pages(token, projectId);
    const version = parseGitLabVersion(meta.version ?? '');
    const modern = version !== null && (version[0] > 17 || (version[0] === 17 && version[1] >= 9));
    const pagesMode: GitLabPagesMode = meta.enterprise === true && modern && pages !== null ? 'path-prefix' : 'subfolder';
    let pagesUrl: string | null = null;
    if (input.pagesUrlOverride) {
      pagesUrl = gitlabUrls({ gitlabUrl: input.gitlabUrl, pagesUrl: input.pagesUrlOverride }).pages(input.pathWithNamespace);
    } else if (pages && typeof pages.url === 'string' && pages.url.length > 0) {
      pagesUrl = pages.url.replace(/\/+$/u, '');
    }
    return { pagesMode, pagesUrl, warnings: [] };
  } catch {
    return { pagesMode: 'unknown', pagesUrl: null, warnings: ['pages_probe_failed'] };
  }
}
