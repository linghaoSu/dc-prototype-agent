import fs from 'node:fs';
import { safeExternalFetch } from './plugin-asset-cache.js';
import path from 'node:path';
import { OFFICIAL_MARKETPLACE_ID, officialPluginSource } from './marketplace-catalog.js';

export { OFFICIAL_MARKETPLACE_ID };

export interface MarketplaceSeedEntry {
  name: string;
  [key: string]: unknown;
}

export interface MarketplaceSeedConfig {
  trust: 'official' | 'restricted';
  url: string;
}

export interface MarketplaceSeedFetchResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}

export interface MarketplaceSeedHelpers {
  defaultMarketplaceSeedConfig(id: string): MarketplaceSeedConfig;
  bundledPluginRegistrySource(sourcePath: string): string;
  marketplaceSeedManifestText(id: string, bundledMarketplaceEntries: readonly MarketplaceSeedEntry[]): Promise<string | null>;
  createMarketplaceFetcher(
    seedId: string | null | undefined,
    bundledMarketplaceEntries: readonly MarketplaceSeedEntry[],
  ): (url: string) => Promise<MarketplaceSeedFetchResponse>;
}

export interface MarketplaceSeedHelperDeps {
  bundledPluginsDir: string;
  projectRoot: string;
  pluginRegistryDir: string;
  marketplaceManifestUrlForRegistry(id: string): string;
  marketplaceRegistryIdFromUrl(url: string): string | null;
  fetchImpl?: typeof fetch;
}

export function createMarketplaceSeedHelpers(deps: MarketplaceSeedHelperDeps): MarketplaceSeedHelpers {
  const fetchImpl = deps.fetchImpl ?? fetch;

  function defaultMarketplaceSeedConfig(id: string): MarketplaceSeedConfig {
    return {
      trust: id === OFFICIAL_MARKETPLACE_ID ? 'official' : 'restricted',
      url: deps.marketplaceManifestUrlForRegistry(id),
    };
  }

  function bundledPluginRegistrySource(sourcePath: string): string {
    return officialPluginSource(sourcePath, {
      bundledPluginsDir: deps.bundledPluginsDir,
      projectRoot: deps.projectRoot,
    });
  }

  async function marketplaceSeedManifestText(
    id: string,
    bundledMarketplaceEntries: readonly MarketplaceSeedEntry[],
  ): Promise<string | null> {
    const manifestPath = path.join(deps.pluginRegistryDir, id, 'open-design-marketplace.json');
    if (!fs.existsSync(manifestPath)) return null;
    let manifestText = await fs.promises.readFile(manifestPath, 'utf8');
    if (id === OFFICIAL_MARKETPLACE_ID && bundledMarketplaceEntries.length > 0) {
      manifestText = mergeMarketplaceEntries(manifestText, bundledMarketplaceEntries);
    }
    return manifestText;
  }

  function createMarketplaceFetcher(
    seedId: string | null | undefined,
    bundledMarketplaceEntries: readonly MarketplaceSeedEntry[],
  ): (url: string) => Promise<MarketplaceSeedFetchResponse> {
    return async (url) => {
      const registryId = deps.marketplaceRegistryIdFromUrl(url);
      if (registryId && (!seedId || registryId === seedId)) {
        const manifestText = await marketplaceSeedManifestText(registryId, bundledMarketplaceEntries);
        if (manifestText != null) {
          return {
            ok: true,
            status: 200,
            text: async () => manifestText,
          };
        }
      }
      const response = await safeExternalFetch(url, {}, fetchImpl);
      return {
        ok: response.ok,
        status: response.status,
        text: () => response.text(),
      };
    };
  }

  return {
    defaultMarketplaceSeedConfig,
    bundledPluginRegistrySource,
    marketplaceSeedManifestText,
    createMarketplaceFetcher,
  };
}

// The committed catalog and the bundled tree describe the same plugins, but
// only the bundled manifests are what this daemon actually serves. When both
// name the same plugin the bundled projection wins field-by-field (version,
// title, source, …) so a catalog that lags a manifest bump can never
// advertise the stale value; committed-only fields are kept, and plugins the
// bundled tree no longer ships stay listed only if the catalog still has them.
export function mergeMarketplaceEntries(
  manifestText: string,
  entries: readonly MarketplaceSeedEntry[],
): string {
  try {
    const parsed = JSON.parse(manifestText) as { metadata?: unknown; plugins?: unknown };
    const plugins = Array.isArray(parsed.plugins) ? parsed.plugins : [];
    const bundledByName = new Map<string, MarketplaceSeedEntry>();
    for (const entry of entries) {
      const key = String(entry.name ?? '').toLowerCase();
      if (key && !bundledByName.has(key)) bundledByName.set(key, entry);
    }
    const merged: unknown[] = [];
    const seen = new Set<string>();
    for (const entry of plugins) {
      const record = asRecord(entry);
      const key = String(record?.name ?? '').toLowerCase();
      const bundled = key ? bundledByName.get(key) : undefined;
      if (record && bundled) {
        merged.push({ ...record, ...bundled });
        seen.add(key);
      } else {
        merged.push(entry);
        if (key) seen.add(key);
      }
    }
    for (const [key, entry] of bundledByName) {
      if (!seen.has(key)) merged.push(entry);
    }
    return JSON.stringify({
      ...parsed,
      metadata: {
        ...(isRecord(parsed.metadata) ? parsed.metadata : {}),
        bundledPreinstallCount: entries.length,
      },
      plugins: merged,
    });
  } catch {
    return manifestText;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}
