import { createHash } from 'node:crypto';

import { stableStringify } from './stable-json.js';
import type { SketchExtract, SketchSymbolEntry } from './types.js';

/**
 * A *digest* of an extraction (`od tools sketch index`): the same
 * `od-sketch-extract/v1` document with every symbol master reduced to its
 * identity, placement, nested symbol ids and a sha256 of the rest
 * (`contentSha256`). Styles, swatches, colour assets, library references,
 * pages and token sets stay whole — they are small and carry the values.
 *
 * Small enough to commit beside the package (≈2 MB for the DCE6 file instead
 * of 13 MB), so the next update can diff against it without the old
 * `.sketch` file. A diff with a digest on either side compares symbols by
 * `contentSha256`: it says *that* a symbol changed, not which field — read
 * the new extraction for the details.
 */
export const SKETCH_DIGEST_KIND = 'symbol-digest';
export const SKETCH_DIGEST_VERSION = 1;

export interface SketchDigestSymbol {
  id: string;
  objectId: string;
  name: string;
  page: string;
  frame: SketchSymbolEntry['frame'];
  childSymbolIds: string[];
  contentSha256: string;
}

/** Fields a digest keeps in the clear; the rest of a symbol is hashed. */
const KEPT_SYMBOL_FIELDS = new Set(['id', 'objectId', 'name', 'page', 'frame', 'childSymbolIds']);

export function isSketchDigest(extract: { index?: unknown }): boolean {
  const index = extract.index as { kind?: unknown } | undefined;
  return Boolean(index && index.kind === SKETCH_DIGEST_KIND);
}

function digestSymbol(symbol: SketchSymbolEntry | SketchDigestSymbol): SketchDigestSymbol {
  if ('contentSha256' in symbol && typeof symbol.contentSha256 === 'string') return symbol as SketchDigestSymbol;
  const full = symbol as SketchSymbolEntry;
  const rest = Object.fromEntries(Object.entries(full).filter(([key]) => !KEPT_SYMBOL_FIELDS.has(key)));
  return {
    id: full.id,
    objectId: full.objectId,
    name: full.name,
    page: full.page,
    frame: full.frame,
    childSymbolIds: full.childSymbolIds,
    contentSha256: createHash('sha256').update(stableStringify(rest, 0)).digest('hex'),
  };
}

/** The digest of an extraction (idempotent: a digest digests to itself). */
export function digestSketchExtract(extract: SketchExtract): SketchExtract {
  return {
    ...extract,
    index: { kind: SKETCH_DIGEST_KIND, version: SKETCH_DIGEST_VERSION },
    symbols: extract.symbols.map((symbol) => digestSymbol(symbol)) as unknown as SketchSymbolEntry[],
  };
}
