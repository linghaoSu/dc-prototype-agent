import { createHash } from 'node:crypto';
import { compareManifestPaths, type ManifestEntry } from './protocol.js';
export * from './protocol.js';

export function manifestDigest(entries: readonly ManifestEntry[]): string {
  const sorted = [...entries].sort((a, b) => compareManifestPaths(a.path, b.path));
  const hash = createHash('sha256');
  for (const entry of sorted) hash.update(`${entry.path}\0${entry.sha256}\n`);
  return `sha256:${hash.digest('hex')}`;
}

/** PLAN §3.4: `v<version>-<manifestDigest[7:19]>` — the 12 hex chars after `sha256:`. */

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}
