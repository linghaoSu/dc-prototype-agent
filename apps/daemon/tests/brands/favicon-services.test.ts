// The public favicon-service tier (google / duckduckgo) is the one brand fetch
// that is not keyed by the site under test: every brand that ends up logo-less
// reaches out to those two hosts. On a Runner without egress that is six
// cases waiting on DNS. The tier honours `OD_BRAND_FAVICON_SERVICES=off`, and
// both callers (prefetch and the logo fallback) go through one helper.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchCalls: string[] = [];
vi.mock('../../src/brands/safe-fetch.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/brands/safe-fetch.js')>();
  return {
    ...actual,
    fetchExternalBrandAsset: vi.fn(async (url: string) => {
      fetchCalls.push(url);
      return new Response(null, { status: 404 });
    }),
  };
});

import { faviconServiceCandidates, faviconServicesEnabled } from '../../src/brands/favicon-services.js';
import { harvestFallbackLogos } from '../../src/brands/logo-fallback.js';

describe('favicon-service tier switch', () => {
  const previous = process.env.OD_BRAND_FAVICON_SERVICES;
  let dir: string;
  beforeEach(() => {
    fetchCalls.length = 0;
    dir = mkdtempSync(path.join(tmpdir(), 'od-favicon-'));
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.OD_BRAND_FAVICON_SERVICES;
    else process.env.OD_BRAND_FAVICON_SERVICES = previous;
    rmSync(dir, { recursive: true, force: true });
  });

  it('is on by default and lists the two public services for a host', () => {
    delete process.env.OD_BRAND_FAVICON_SERVICES;
    expect(faviconServicesEnabled()).toBe(true);
    const urls = faviconServiceCandidates('example.com').map((svc) => svc.url);
    expect(urls).toEqual([
      'https://www.google.com/s2/favicons?domain=example.com&sz=256',
      'https://icons.duckduckgo.com/ip3/example.com.ico',
    ]);
  });

  it('OD_BRAND_FAVICON_SERVICES=off empties the tier (case-insensitive; 0/false too)', () => {
    for (const value of ['off', 'OFF', '0', 'false']) {
      process.env.OD_BRAND_FAVICON_SERVICES = value;
      expect(faviconServicesEnabled(), value).toBe(false);
      expect(faviconServiceCandidates('example.com')).toEqual([]);
    }
  });

  it('with the tier off, a logo-less site never contacts google or duckduckgo', async () => {
    process.env.OD_BRAND_FAVICON_SERVICES = 'off';
    await harvestFallbackLogos('https://brand.example/', path.join(dir, 'logos'));
    expect(fetchCalls.some((url) => /google\.com|duckduckgo\.com/.test(url))).toBe(false);
    // The origin's own favicon is still tried: only the public tier is off.
    expect(fetchCalls).toContain('https://brand.example/favicon.ico');
  });

  it('with the tier on, the same site falls through to the services', async () => {
    delete process.env.OD_BRAND_FAVICON_SERVICES;
    await harvestFallbackLogos('https://brand.example/', path.join(dir, 'logos'));
    expect(fetchCalls.filter((url) => /google\.com|duckduckgo\.com/.test(url))).toHaveLength(2);
  });
});
