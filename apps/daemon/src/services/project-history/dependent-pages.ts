/**
 * B17 — which HTML pages of a version load a given file. A changed stylesheet,
 * script or image is only reviewable rendered through the pages that use it,
 * so compare and review name those pages beside the change ("Changed (via
 * styles.css)"). Pure git reads (`ls-tree`, `cat-file`) over the version's
 * tree; `htmlLocalRefs` / `cssLocalRefs` resolve the references, and one level
 * of stylesheet `@import` / `url()` is followed so a page that loads `app.css`
 * also depends on the `tokens.css` it imports.
 *
 * Bounded: at most PAGE_LIMIT pages and STYLESHEET_LIMIT stylesheets are read,
 * each at most BLOB_LIMIT bytes; anything beyond is skipped (best effort — the
 * answer only adds review affordances, it never gates anything).
 */
import { GIT_TIMEOUTS, type GitTool } from './git.js';
import { cssLocalRefs, htmlLocalRefs } from './html-local-refs.js';
import { listTreeEntries } from './read.js';
import { repoRunOpts, type RepoHandle } from './repo.js';

const PAGE_LIMIT = 200;
const STYLESHEET_LIMIT = 200;
const BLOB_LIMIT = 2 * 1024 * 1024;

const isPage = (p: string) => /\.html?$/iu.test(p);
const isStylesheet = (p: string) => /\.css$/iu.test(p);

/**
 * For each of `targets` (project-relative, non-page paths) the sorted pages of
 * `version` that reference it, directly or through a stylesheet they load.
 * Targets nobody references are absent from the map.
 */
export async function dependentPages(git: GitTool, repo: RepoHandle, version: string, targets: readonly string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  const wanted = new Set(targets.filter((t) => !isPage(t)));
  if (wanted.size === 0) return out;
  const tree = await listTreeEntries(git, repo, version);
  const read = async (sha: string): Promise<string> => {
    const r = await git.run('cat-file', ['blob', '--end-of-options', sha], { ...repoRunOpts(repo), timeoutMs: GIT_TIMEOUTS.read });
    return r.stdout.toString('utf8');
  };
  const pages = [...tree.values()].filter((e) => e.type === 'blob' && isPage(e.path) && e.size <= BLOB_LIMIT).slice(0, PAGE_LIMIT);
  const pageRefs = new Map<string, string[]>();
  await Promise.all(pages.map(async (e) => {
    try { pageRefs.set(e.path, htmlLocalRefs(e.path, await read(e.sha))); } catch { /* unreadable page: skipped */ }
  }));
  // One level of stylesheet references (`@import`, `url()`), read once per stylesheet.
  const sheets = new Set<string>();
  for (const refs of pageRefs.values()) for (const r of refs) if (isStylesheet(r) && tree.has(r)) sheets.add(r);
  const sheetRefs = new Map<string, string[]>();
  await Promise.all([...sheets].slice(0, STYLESHEET_LIMIT).map(async (p) => {
    const e = tree.get(p)!;
    if (e.type !== 'blob' || e.size > BLOB_LIMIT) return;
    try { sheetRefs.set(p, cssLocalRefs(p, await read(e.sha))); } catch { /* skipped */ }
  }));
  for (const [page, refs] of pageRefs) {
    const deps = new Set(refs);
    for (const r of refs) for (const nested of sheetRefs.get(r) ?? []) deps.add(nested);
    for (const d of deps) {
      if (!wanted.has(d)) continue;
      const list = out.get(d) ?? [];
      list.push(page);
      out.set(d, list);
    }
  }
  for (const list of out.values()) list.sort();
  return out;
}
