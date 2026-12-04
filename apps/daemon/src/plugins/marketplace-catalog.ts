// Official marketplace catalog, derived from the bundled plugin tree.
//
// `plugins/registry/official/open-design-marketplace.json` is not authored by
// hand: every entry is a projection of one `plugins/_official/**/open-design.json`
// manifest, built by `officialMarketplaceEntry` below. The same projection
// feeds the daemon's boot-time seed (server.ts registers the bundled tree and
// merges the resulting entries into the official registry), the generator
// script `scripts/generate-official-marketplace.ts`, and the daemon test that
// pins the committed catalog to the bundled manifests. Keeping all three on
// one function is what stops the catalog from drifting behind the manifests
// (stale versions/titles) or pointing at a repository this fork does not
// consume.
//
// Fork identity: an entry's `source` names the fork repository from
// `DESIGN_LOOM_PRODUCT.repositoryUrl`, never the upstream project. The
// installer fetches `github:` sources over the network, so a catalog that
// still named upstream would hand users upstream bytes under the fork's
// official trust tier.

import path from 'node:path';
import { DESIGN_LOOM_PRODUCT } from '@open-design/release';
import { officialPluginSourceRepo } from './official-plugin-source.js';
import type { InstalledPluginRecord, MarketplacePluginEntry } from '@open-design/contracts';
import { listBundledPluginFolders } from './bundled.js';
import { resolvePluginFolder } from './registry.js';
import { inspectBundledStrategyProvenanceV2 } from './strategy-provenance.js';

export const OFFICIAL_MARKETPLACE_ID = 'official';
export const OFFICIAL_MARKETPLACE_ENTRY_PREFIX = 'open-design';
export {
  OFFICIAL_PLUGIN_SOURCE_REF,
  officialPluginRepositorySlug,
  officialPluginSourceRepo,
} from './official-plugin-source.js';

/**
 * Installer source for a bundled plugin folder. Folders under the bundled
 * root map to `plugins/_official/<rel>`; anything else under the project
 * root maps to its project-relative path; paths outside both are returned
 * verbatim (nothing sensible to publish).
 */
export function officialPluginSource(sourcePath: string, roots: { bundledPluginsDir: string; projectRoot: string }): string {
  const repo = officialPluginSourceRepo();
  if (isPathWithin(roots.bundledPluginsDir, sourcePath)) {
    const rel = toPosix(path.relative(roots.bundledPluginsDir, sourcePath));
    return `${repo}/plugins/_official/${rel}`;
  }
  const rel = toPosix(path.relative(roots.projectRoot, sourcePath));
  if (!rel || rel.startsWith('..')) return sourcePath;
  return `${repo}/${rel}`;
}

type BundledRecord = Pick<InstalledPluginRecord, 'id' | 'title' | 'version' | 'source' | 'manifest'>;

/** Project one registered bundled plugin onto its official marketplace entry. */
export function officialMarketplaceEntry(
  plugin: BundledRecord,
  roots: { bundledPluginsDir: string; projectRoot: string },
): MarketplacePluginEntry {
  const manifest = plugin.manifest;
  const od = manifest.od;
  return compact({
    name:        `${OFFICIAL_MARKETPLACE_ENTRY_PREFIX}/${plugin.id}`,
    title:       plugin.title,
    title_i18n:  manifest.title_i18n,
    version:     plugin.version,
    source:      officialPluginSource(plugin.source, roots),
    publisher:   { id: OFFICIAL_MARKETPLACE_ENTRY_PREFIX, url: DESIGN_LOOM_PRODUCT.repositoryUrl },
    capabilitiesSummary: Array.isArray(od?.capabilities) ? od.capabilities : undefined,
    description: manifest.description,
    description_i18n: manifest.description_i18n,
    tags:        manifest.tags,
    homepage:    manifest.homepage,
    license:     manifest.license,
    mode:        od?.mode,
    taskKind:    od?.taskKind,
  }) as MarketplacePluginEntry;
}

export interface OfficialMarketplaceCatalogResult {
  entries: MarketplacePluginEntry[];
  warnings: string[];
}

/**
 * Build the official catalog entries straight from the bundled tree, without
 * a database. Mirrors `registerBundledPlugins`: the same folder walk, the
 * same manifest parser, and the same exclusion of strategy packages (which
 * are shipped bytes, not catalog plugins). Entries are sorted by name so the
 * output is stable across platforms.
 */
export async function collectOfficialMarketplaceEntries(
  roots: { bundledPluginsDir: string; projectRoot: string },
): Promise<OfficialMarketplaceCatalogResult> {
  const folders = await listBundledPluginFolders(roots.bundledPluginsDir);
  const warnings: string[] = [];
  const entries: MarketplacePluginEntry[] = [];
  if (folders === null) {
    warnings.push(`bundled plugin root not found: ${roots.bundledPluginsDir}`);
    return { entries, warnings };
  }
  for (const { folder, folderId } of folders) {
    const probe = await resolvePluginFolder({
      folder,
      folderId: folderId.toLowerCase(),
      sourceKind: 'bundled',
      source: folder,
      trust: 'bundled',
    });
    if (!probe.ok) {
      warnings.push(`bundled plugin ${folderId} failed to parse: ${probe.errors.join('; ')}`);
      continue;
    }
    if (inspectBundledStrategyProvenanceV2(probe.record).kind !== 'none') continue;
    entries.push(officialMarketplaceEntry(probe.record, roots));
  }
  // Code-point order, not localeCompare: the committed catalog is compared
  // byte-for-byte, so the sort must not depend on the host's ICU locale.
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { entries, warnings };
}

/** The complete `open-design-marketplace.json` document for the given entries. */
export function officialMarketplaceManifest(entries: readonly MarketplacePluginEntry[]): Record<string, unknown> {
  return {
    $schema: 'https://open-design.ai/schemas/marketplace.v1.json',
    specVersion: '1.0.0',
    name: 'open-design-official',
    version: '0.1.0',
    owner: {
      name: DESIGN_LOOM_PRODUCT.name,
      url: DESIGN_LOOM_PRODUCT.repositoryUrl,
    },
    trust: 'official',
    metadata: {
      description: `Official ${DESIGN_LOOM_PRODUCT.name} plugin registry. Generated from plugins/_official by scripts/generate-official-marketplace.ts; do not edit by hand. Plugin content is derived from the OpenDesign project (nexu-io/open-design, MIT).`,
      version: '0.1.0',
      generatedFrom: 'plugins/_official',
      bundledPreinstallCount: entries.length,
    },
    plugins: entries,
  };
}

function compact<T extends Record<string, unknown>>(value: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    if (v !== undefined) out[key] = v;
  }
  return out as T;
}

function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

function isPathWithin(base: string, target: string): boolean {
  const relativePath = path.relative(path.resolve(base), path.resolve(target));
  return (
    relativePath === ''
    || (relativePath.length > 0 && !relativePath.startsWith('..') && !path.isAbsolute(relativePath))
  );
}
