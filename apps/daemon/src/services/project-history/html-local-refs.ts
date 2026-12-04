/**
 * Local files an HTML page needs to render: `<link href>`, `src`, `poster`,
 * `srcset` candidates and CSS `url(...)` inside the page, resolved relative to
 * the page and kept inside the project. Remote, data:, root-absolute, anchor
 * and templated refs are ignored.
 *
 * A run records only the paths it touched, so a stylesheet an earlier failed
 * run wrote (and no later run rewrote) never entered version history: the page
 * reached the team version, Pages and the review diff without its CSS. Adding
 * the pages' untracked local dependencies to a run's version closes that gap.
 */
import path from 'node:path';

const ATTR = /\s(?:src|href|poster|data-src)\s*=\s*(["'])([^"']+)\1/gi;
const SRCSET = /\ssrcset\s*=\s*(["'])([^"']+)\1/gi;
const CSS_URL = /url\(\s*(["']?)([^"')]+)\1\s*\)/gi;

function resolveRef(pageRel: string, ref: string): string | null {
  const trimmed = ref.trim();
  if (!trimmed || /^(?:[a-z][a-z0-9+.-]*:|\/|#|\{\{|\$\{)/i.test(trimmed)) return null;
  const bare = trimmed.split(/[?#]/, 1)[0]!;
  if (!bare) return null;
  let decoded = bare;
  try { decoded = decodeURIComponent(bare); } catch { return null; }
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(pageRel), decoded));
  if (!resolved || resolved === '.' || resolved === '..' || resolved.startsWith('../') || path.posix.isAbsolute(resolved)) return null;
  return resolved;
}

/** Project-relative (posix) paths referenced by `html`, which lives at `pageRel`. */
export function htmlLocalRefs(pageRel: string, html: string): string[] {
  const out = new Set<string>();
  const add = (ref: string) => { const r = resolveRef(pageRel, ref); if (r) out.add(r); };
  for (const m of html.matchAll(ATTR)) add(m[2]!);
  for (const m of html.matchAll(SRCSET)) for (const candidate of m[2]!.split(',')) add(candidate.trim().split(/\s+/)[0] ?? '');
  for (const m of html.matchAll(CSS_URL)) add(m[2]!);
  return [...out];
}

/** Same for a stylesheet: its `url(...)` and `@import` targets. */
export function cssLocalRefs(sheetRel: string, css: string): string[] {
  const out = new Set<string>();
  for (const m of css.matchAll(CSS_URL)) { const r = resolveRef(sheetRel, m[2]!); if (r) out.add(r); }
  for (const m of css.matchAll(/@import\s+(["'])([^"']+)\1/gi)) { const r = resolveRef(sheetRel, m[2]!); if (r) out.add(r); }
  return [...out];
}
