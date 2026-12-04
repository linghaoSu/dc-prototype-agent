/**
 * The last-resort logo tier: public favicon services keyed by hostname. They
 * never touch the brand's own origin, so they survive hotlink protection and
 * bot walls — and they are the one brand fetch that is not aimed at the site
 * under test. `OD_BRAND_FAVICON_SERVICES=off` (or `0` / `false`) removes the
 * tier, which a unit-test run on a Runner without egress sets so a logo-less
 * fixture never waits on google.com / duckduckgo.com DNS. Both callers
 * (`prefetch.ts` and `logo-fallback.ts`) take their service list from here.
 */

export interface FaviconServiceCandidate {
  url: string;
  /** Stable file name the prefetch tier saves the icon under. */
  file: string;
  /** Rejects a service's generic placeholder (Google's 16px globe, DDG's stub). */
  accept: (buf: Buffer) => boolean;
}

export function faviconServicesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.OD_BRAND_FAVICON_SERVICES ?? '').trim().toLowerCase();
  return !(raw === 'off' || raw === '0' || raw === 'false');
}

/** Width/height of a PNG buffer (IHDR), or null when it isn't a PNG. */
function pngSize(buf: Buffer): { w: number; h: number } | null {
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) return null;
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}

export function faviconServiceCandidates(host: string, env: NodeJS.ProcessEnv = process.env): FaviconServiceCandidate[] {
  if (!faviconServicesEnabled(env)) return [];
  return [
    {
      url: `https://www.google.com/s2/favicons?domain=${host}&sz=256`,
      file: 'service-google.png',
      accept: (buf) => {
        const size = pngSize(buf);
        return size !== null && size.w >= 64 && size.h >= 64;
      },
    },
    {
      url: `https://icons.duckduckgo.com/ip3/${host}.ico`,
      file: 'service-ddg.ico',
      accept: (buf) => buf.length > 1_000,
    },
  ];
}
