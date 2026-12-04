/* ─────────────────────────────────────────────────────────────────────────
 * scripts/generate-official-marketplace.ts
 *
 * Regenerates `plugins/registry/official/open-design-marketplace.json` from
 * the bundled plugin tree (`plugins/_official/**` / `open-design.json`). The
 * catalog is a projection of those manifests — version, title, description,
 * tags, mode, and an installer `source` that names this fork's repository —
 * so it is never edited by hand. The daemon seeds the official registry from
 * this file at boot and `od plugin install open-design/<id>` resolves
 * `source` through it.
 *
 * Usage:
 *   pnpm exec tsx scripts/generate-official-marketplace.ts          # rewrite
 *   pnpm exec tsx scripts/generate-official-marketplace.ts --check  # exit 1 on drift
 *
 * The matching test lives in
 * apps/daemon/tests/plugins-official-marketplace-catalog.test.ts.
 * ─────────────────────────────────────────────────────────────────────── */

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  collectOfficialMarketplaceEntries,
  officialMarketplaceManifest,
} from '../apps/daemon/src/plugins/marketplace-catalog.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CATALOG_PATH = path.join(repoRoot, 'plugins', 'registry', 'official', 'open-design-marketplace.json');

export async function renderOfficialMarketplaceCatalog(): Promise<{ text: string; warnings: string[] }> {
  const { entries, warnings } = await collectOfficialMarketplaceEntries({
    bundledPluginsDir: path.join(repoRoot, 'plugins', '_official'),
    projectRoot: repoRoot,
  });
  return { text: `${JSON.stringify(officialMarketplaceManifest(entries), null, 2)}\n`, warnings };
}

async function main(): Promise<void> {
  const check = process.argv.includes('--check');
  const { text, warnings } = await renderOfficialMarketplaceCatalog();
  for (const warning of warnings) console.warn(`[official-marketplace] ${warning}`);
  if (check) {
    const current = await readFile(CATALOG_PATH, 'utf8').catch(() => '');
    if (current !== text) {
      console.error(
        `[official-marketplace] ${path.relative(repoRoot, CATALOG_PATH)} is out of date; `
        + 'run `pnpm exec tsx scripts/generate-official-marketplace.ts`.',
      );
      process.exitCode = 1;
    }
    return;
  }
  await writeFile(CATALOG_PATH, text, 'utf8');
  console.log(`[official-marketplace] wrote ${path.relative(repoRoot, CATALOG_PATH)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
