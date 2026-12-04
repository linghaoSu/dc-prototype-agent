// Official plugin source repository + legacy upstream rewrite.
//
// Kept free of registry/db imports so `plugins/persistence.ts` can run the
// row migration inside `migratePlugins` without an import cycle.
//
// Before c274101beb the official catalog and the daemon's own seed named the
// upstream project (`github:nexu-io/open-design@main/...`) as every official
// plugin's installer source, so rows installed from it carry that source and
// `resolved_source`. An upgrade reads `plugin.source` back (pinned policy, or
// latest when the catalog no longer lists the entry) and would fetch upstream
// again while inheriting `marketplaceTrust=official`. Both the one-time row
// migration and the upgrade path rewrite such a source onto this fork's
// repository, keeping the ref and subpath.

import type Database from 'better-sqlite3';
import { DESIGN_LOOM_PRODUCT } from '@open-design/release';

export const OFFICIAL_PLUGIN_SOURCE_REF = 'main';
export const LEGACY_UPSTREAM_PLUGIN_REPO = 'nexu-io/open-design';

const LEGACY_UPSTREAM_SOURCE_RE = /^github:nexu-io\/open-design(?:@([^/]*))?(\/.*)?$/;

/** `owner/repo` of the fork repository, parsed from the authored product identity. */
export function officialPluginRepositorySlug(): string {
  const url = new URL(DESIGN_LOOM_PRODUCT.repositoryUrl);
  const [owner, repo] = url.pathname.split('/').filter(Boolean);
  if (!owner || !repo) {
    throw new Error(`DESIGN_LOOM_PRODUCT.repositoryUrl is not a github.com/<owner>/<repo> URL: ${DESIGN_LOOM_PRODUCT.repositoryUrl}`);
  }
  return `${owner}/${repo.replace(/\.git$/i, '')}`;
}

/** `github:<owner>/<repo>@main` — the installer source prefix for bundled plugins. */
export function officialPluginSourceRepo(): string {
  return `github:${officialPluginRepositorySlug()}@${OFFICIAL_PLUGIN_SOURCE_REF}`;
}

/**
 * Rewrite a `github:nexu-io/open-design[@ref][/subpath]` source onto the fork
 * repository with the same ref and subpath. Any other source is returned
 * unchanged. The ref is kept so a pinned upgrade stays pinned to what the
 * user chose; only the repository moves.
 */
export function rewriteLegacyUpstreamPluginSource(source: string): string {
  const match = LEGACY_UPSTREAM_SOURCE_RE.exec(source.trim());
  if (!match) return source;
  const ref = match[1] || OFFICIAL_PLUGIN_SOURCE_REF;
  const subpath = match[2] ?? '';
  return `github:${officialPluginRepositorySlug()}@${ref}${subpath}`;
}

export function isLegacyUpstreamPluginSource(source: string): boolean {
  return LEGACY_UPSTREAM_SOURCE_RE.test(source.trim());
}

/**
 * One-time migration: rows that came from the official registry and still
 * record the upstream repository as `source` / `resolved_source` are moved to
 * the fork repository. Idempotent — a second run matches nothing. Rows from
 * other marketplaces or ad-hoc `--source github:nexu-io/...` installs are
 * left alone: the user asked for that repository explicitly.
 */
export function migrateLegacyUpstreamPluginSources(db: Database.Database): number {
  const rows = db
    .prepare(
      `SELECT id, source, resolved_source FROM installed_plugins
        WHERE source_marketplace_id = 'official'
          AND (source LIKE 'github:nexu-io/open-design@%' OR source LIKE 'github:nexu-io/open-design/%' OR source = 'github:nexu-io/open-design'
            OR resolved_source LIKE 'github:nexu-io/open-design@%' OR resolved_source LIKE 'github:nexu-io/open-design/%' OR resolved_source = 'github:nexu-io/open-design')`,
    )
    .all() as Array<{ id: string; source: string; resolved_source: string | null }>;
  if (rows.length === 0) return 0;
  const update = db.prepare(`UPDATE installed_plugins SET source = ?, resolved_source = ? WHERE id = ?`);
  const run = db.transaction((pending: typeof rows) => {
    for (const row of pending) {
      update.run(
        rewriteLegacyUpstreamPluginSource(row.source),
        row.resolved_source == null ? null : rewriteLegacyUpstreamPluginSource(row.resolved_source),
        row.id,
      );
    }
  });
  run(rows);
  return rows.length;
}
