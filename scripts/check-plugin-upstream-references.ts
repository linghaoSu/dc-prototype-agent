/* ─────────────────────────────────────────────────────────────────────────
 * scripts/check-plugin-upstream-references.ts
 *
 * Guard for the fork identity of plugin metadata (root AGENTS.md,
 * "Independent fork identity"). Every machine-readable plugin reference that
 * the product resolves or renders — installer `source`, `homepage`,
 * `author.url`, `publisher.url`, template `repo`/`url`, preview `poster` /
 * `video` / `previewImageUrl` — must name this fork's repository, never the
 * upstream project. Authorship (`author.*`, `contributors[]`) is attribution
 * and keeps the upstream author's name and URL: `github:` sources are fetched over the network, CDN
 * preview URLs are loaded by the Community gallery, and `homepage` is the
 * link users click.
 *
 * Scanned: every `open-design.json`, `template.json` and
 * `open-design-marketplace.json` under `plugins/`, `design-templates/` and
 * `skills/`. Any string value in those documents that carries an upstream
 * URL shape fails the check unless it sits under an attribution key. Prose that merely
 * names the upstream project (a sample prompt about its dashboard, a
 * "derived from OpenDesign" attribution) is not a URL and passes; license and
 * attribution files are not JSON and are never scanned.
 *
 * Run standalone: `pnpm exec tsx scripts/check-plugin-upstream-references.ts`
 * Or as part of `pnpm guard` (registered in scripts/guard.ts).
 * ─────────────────────────────────────────────────────────────────────── */

import { readFile, readdir } from "node:fs/promises";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "..");
const SCAN_ROOTS = ["plugins", "design-templates", "skills"];
const SCAN_FILES = new Set(["open-design.json", "template.json", "open-design-marketplace.json"]);

export const UPSTREAM_PLUGIN_REPO = "nexu-io/open-design";

// URL shapes under which a plugin document can point the product at the
// upstream repository. A bare `nexu-io/open-design` slug in prose is not one,
// and neither is the upstream org's profile URL (`github.com/nexu-io`): that
// is an author link, not a content location.
const UPSTREAM_URL_PATTERNS: readonly RegExp[] = [
  /^github:nexu-io\/open-design(?:[@/]|$)/,
  /(?:^|[\s"'(])https?:\/\/(?:www\.)?github\.com\/nexu-io\/open-design(?:[/?#]|$)/,
  /https?:\/\/raw\.githubusercontent\.com\/nexu-io\/open-design\//,
  /https?:\/\/cdn\.jsdelivr\.net\/gh\/nexu-io\/open-design(?:[@/]|$)/,
];

// Authorship is attribution and stays with the upstream author (root
// AGENTS.md: keep upstream attribution). `author`, `author.url`,
// `source.author`, `contributors[0].url` … are exempt; `source`, `homepage`,
// `publisher`, `repo` and preview URLs are locations the product resolves and
// are not.
const ATTRIBUTION_PATH_RE = /(?:^|\.)(?:author|authors|contributors)(?:$|[.[])/;

export function isAttributionPath(jsonPath: string): boolean {
  return ATTRIBUTION_PATH_RE.test(jsonPath);
}

export function isUpstreamPluginReference(value: string): boolean {
  return UPSTREAM_URL_PATTERNS.some((pattern) => pattern.test(value));
}

/** Every `<jsonPath>: <value>` in `document` whose string value is an upstream URL. */
export function findUpstreamReferences(document: unknown): Array<{ path: string; value: string }> {
  const found: Array<{ path: string; value: string }> = [];
  const visit = (node: unknown, trail: string): void => {
    if (typeof node === "string") {
      if (!isAttributionPath(trail) && isUpstreamPluginReference(node)) {
        found.push({ path: trail || "$", value: node });
      }
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, index) => visit(item, `${trail}[${index}]`));
      return;
    }
    if (node && typeof node === "object") {
      for (const [key, child] of Object.entries(node)) visit(child, trail ? `${trail}.${key}` : key);
    }
  };
  visit(document, "");
  return found;
}

async function collectDocuments(): Promise<string[]> {
  const out: string[] = [];
  const pending = SCAN_ROOTS.map((root) => path.join(repoRoot, root));
  while (pending.length > 0) {
    const dir = pending.pop()!;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (entry.name === "node_modules") continue;
        pending.push(path.join(dir, entry.name));
      } else if (SCAN_FILES.has(entry.name)) {
        out.push(path.join(dir, entry.name));
      }
    }
  }
  return out.sort();
}

export async function checkPluginUpstreamReferences(): Promise<boolean> {
  const files = await collectDocuments();
  const violations: string[] = [];
  for (const file of files) {
    const rel = path.relative(repoRoot, file);
    let document: unknown;
    try {
      document = JSON.parse(await readFile(file, "utf8"));
    } catch {
      // A malformed manifest is plugin-spec territory, not this guard's.
      continue;
    }
    for (const hit of findUpstreamReferences(document)) {
      violations.push(`${rel} ${hit.path}: ${hit.value}`);
    }
  }
  if (violations.length > 0) {
    console.error(
      `Plugin upstream reference violations (${violations.length}); plugin metadata must name this fork, not ${UPSTREAM_PLUGIN_REPO}:`,
    );
    for (const violation of violations) console.error(`- ${violation}`);
    return false;
  }
  console.log(
    `Plugin upstream reference check passed: ${files.length} plugin documents carry no ${UPSTREAM_PLUGIN_REPO} URL.`,
  );
  return true;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  checkPluginUpstreamReferences().then((ok) => {
    process.exitCode = ok ? 0 : 1;
  });
}
