import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  findBlockedPreviewAsset,
  resetPreviewAssetPreflightMemo,
} from '../../src/components/preview-asset-preflight';

const BLOCKED = { error: { code: 'BAD_REQUEST', message: 'path escapes project dir' } };

function jsonResponse(status: number, body: unknown = {}): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function baseOptions(fetchImpl: typeof fetch, extra: Partial<Parameters<typeof findBlockedPreviewAsset>[0]> = {}) {
  return {
    assetPaths: ['a.css', 'b.js', 'c.css', 'd.js', 'e.png', 'f.woff2'],
    urlFor: (assetPath: string) => `/api/projects/p/raw/${assetPath}`,
    cacheScope: 'p|team|0',
    revisionFor: () => '1:10',
    isBlockedBody: (body: unknown) =>
      JSON.stringify(body).includes('path escapes project dir'),
    readBody: (resp: Response) => resp.json() as Promise<unknown>,
    isCancelled: () => false,
    fetchImpl,
    ...extra,
  };
}

describe('findBlockedPreviewAsset', () => {
  afterEach(() => resetPreviewAssetPreflightMemo());

  it('decides with HEAD and never downloads an asset that is not refused', async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.method).toBe('HEAD');
      return jsonResponse(200);
    }) as unknown as typeof fetch;
    await expect(findBlockedPreviewAsset(baseOptions(fetchImpl))).resolves.toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(6);
  });

  it('probes in parallel up to the concurrency bound', async () => {
    let inFlight = 0;
    let peak = 0;
    const fetchImpl = vi.fn(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return jsonResponse(200);
    }) as unknown as typeof fetch;
    await findBlockedPreviewAsset(baseOptions(fetchImpl, { concurrency: 3 }));
    expect(peak).toBe(3);
  });

  it('does not re-probe an asset that passed at the same revision', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200)) as unknown as typeof fetch;
    await findBlockedPreviewAsset(baseOptions(fetchImpl));
    await findBlockedPreviewAsset(baseOptions(fetchImpl));
    expect(fetchImpl).toHaveBeenCalledTimes(6);
    // A new revision of one asset re-probes only that asset.
    await findBlockedPreviewAsset(baseOptions(fetchImpl, {
      revisionFor: (assetPath) => (assetPath === 'b.js' ? '2:10' : '1:10'),
    }));
    expect(fetchImpl).toHaveBeenCalledTimes(7);
  });

  it('never memoizes an asset without a listed revision', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200)) as unknown as typeof fetch;
    const options = baseOptions(fetchImpl, { assetPaths: ['x.css'], revisionFor: () => null });
    await findBlockedPreviewAsset(options);
    await findBlockedPreviewAsset(options);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('reads the body with a GET only when HEAD is refused, and reports the refusal', async () => {
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).endsWith('/c.css')) {
        return init?.method === 'HEAD' ? jsonResponse(400) : jsonResponse(400, BLOCKED);
      }
      return jsonResponse(200);
    }) as unknown as typeof fetch;
    await expect(findBlockedPreviewAsset(baseOptions(fetchImpl, { concurrency: 1 }))).resolves.toBe('c.css');
    const gets = (fetchImpl as unknown as { mock: { calls: [unknown, RequestInit | undefined][] } })
      .mock.calls.filter(([, init]) => init?.method !== 'HEAD');
    expect(gets.map(([url]) => String(url))).toEqual(['/api/projects/p/raw/c.css']);
  });

  it('treats 404 and other errors as not refused', async () => {
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).endsWith('/a.css')) return jsonResponse(404);
      if (String(url).endsWith('/b.js')) {
        return init?.method === 'HEAD' ? jsonResponse(500) : jsonResponse(500, { error: 'boom' });
      }
      if (String(url).endsWith('/c.css')) throw new TypeError('network');
      return jsonResponse(200);
    }) as unknown as typeof fetch;
    await expect(findBlockedPreviewAsset(baseOptions(fetchImpl))).resolves.toBeNull();
  });

  it('resolves null once cancelled', async () => {
    let cancelled = false;
    const fetchImpl = vi.fn(async () => {
      cancelled = true;
      return jsonResponse(400, BLOCKED);
    }) as unknown as typeof fetch;
    await expect(findBlockedPreviewAsset(baseOptions(fetchImpl, {
      isCancelled: () => cancelled,
    }))).resolves.toBeNull();
  });
});
