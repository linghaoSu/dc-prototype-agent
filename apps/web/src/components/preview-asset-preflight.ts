// Team-preview asset preflight (FileViewer).
//
// A Team preview's iframe loads its CSS/JS/images through the daemon's raw
// route, which can refuse a path (`path escapes project dir`). Browser-owned
// subresource loads cannot surface that refusal to the host UI, so the viewer
// probes the referenced assets itself and shows a warning for the first
// refused one. The probe is ONLY about that refusal; everything else (200,
// 404, network errors) is "not blocked".
//
// It used to GET every asset in full, one after another, with a per-render
// cache-busting query — so each page open downloaded the page's whole asset
// set twice (once here, once in the iframe) and the iframe waited behind the
// serial probe on a slow daemon. Now:
//
//  - a `HEAD` decides; only a non-OK, non-404 status pays for a `GET` to read
//    the error body (the refusal is identified by its message);
//  - probes run with bounded parallelism;
//  - an asset that already passed within the same cache scope (project,
//    workspace identity, asset revision) is not probed again this session.

export const PREVIEW_ASSET_PREFLIGHT_CONCURRENCY = 4;
const PASSED_ASSET_MEMO_LIMIT = 2_000;

/** Paths (per scope) that answered "not blocked". Insertion-ordered for LRU trim. */
const passedAssets = new Set<string>();

function memoKey(cacheScope: string, assetPath: string, revision: string): string {
  return `${cacheScope}\0${assetPath}\0${revision}`;
}

function rememberPassed(key: string): void {
  passedAssets.delete(key);
  passedAssets.add(key);
  while (passedAssets.size > PASSED_ASSET_MEMO_LIMIT) {
    const oldest = passedAssets.values().next().value;
    if (oldest === undefined) break;
    passedAssets.delete(oldest);
  }
}

export function resetPreviewAssetPreflightMemo(): void {
  passedAssets.clear();
}

export interface PreviewAssetPreflightOptions {
  assetPaths: readonly string[];
  /** Raw-route URL for an asset (without any probe query). */
  urlFor: (assetPath: string) => string;
  /** Request headers (workspace identity) for the probe. */
  headers?: HeadersInit;
  /**
   * Everything that can change a probe's answer besides the asset itself:
   * project and workspace identity. A new scope re-probes.
   */
  cacheScope: string;
  /**
   * The asset's own revision (its listed mtime + size). An asset that is not
   * in the file list has no revision and is never memoized.
   */
  revisionFor: (assetPath: string) => string | null;
  /** Classifies a non-OK body as the raw route's refusal. */
  isBlockedBody: (body: unknown) => boolean;
  readBody: (resp: Response) => Promise<unknown>;
  isCancelled: () => boolean;
  fetchImpl?: typeof fetch;
  concurrency?: number;
}

/**
 * Probe `assetPaths` and resolve to the first (in list order) refused path, or
 * null. Resolves null as soon as cancelled.
 */
export async function findBlockedPreviewAsset(
  options: PreviewAssetPreflightOptions,
): Promise<string | null> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const concurrency = Math.max(1, options.concurrency ?? PREVIEW_ASSET_PREFLIGHT_CONCURRENCY);
  const keyFor = (assetPath: string): string | null => {
    const revision = options.revisionFor(assetPath);
    return revision === null ? null : memoKey(options.cacheScope, assetPath, revision);
  };
  const markPassed = (assetPath: string) => {
    const key = keyFor(assetPath);
    if (key) rememberPassed(key);
  };
  const pending = options.assetPaths.filter((assetPath) => {
    const key = keyFor(assetPath);
    return key === null || !passedAssets.has(key);
  });
  const blocked = new Set<string>();
  let next = 0;

  const probe = async (assetPath: string): Promise<void> => {
    const url = options.urlFor(assetPath);
    const init: RequestInit = options.headers ? { headers: options.headers } : {};
    try {
      const head = await fetchImpl(url, { ...init, method: 'HEAD' });
      if (options.isCancelled()) return;
      if (head.ok || head.status === 404) {
        markPassed(assetPath);
        return;
      }
      // A HEAD answer carries no body; the refusal is identified by its
      // message, so only this rare branch reads one.
      const resp = await fetchImpl(url, init);
      if (options.isCancelled()) return;
      if (resp.ok || resp.status === 404) {
        markPassed(assetPath);
        return;
      }
      const body = await options.readBody(resp);
      if (options.isCancelled()) return;
      if (options.isBlockedBody(body)) blocked.add(assetPath);
    } catch {
      // Reachability errors are represented by the normal preview loading
      // path; this preflight is only for clear raw-route refusals.
    }
  };

  const worker = async (): Promise<void> => {
    while (next < pending.length && blocked.size === 0 && !options.isCancelled()) {
      const assetPath = pending[next];
      next += 1;
      if (assetPath !== undefined) await probe(assetPath);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, pending.length) }, () => worker()),
  );
  if (options.isCancelled()) return null;
  return pending.find((assetPath) => blocked.has(assetPath)) ?? null;
}
