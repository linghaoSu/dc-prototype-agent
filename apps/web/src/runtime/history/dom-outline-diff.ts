// F13e §6.4 — pure block-level outline diff between two rendered pages. Each
// side reports its `[data-od-id]` blocks (structural path ids stamped by
// buildSrcdoc, stable across regenerations) with a rect and content hashes;
// the host classifies added / removed / changed / style and decides when the
// overlay is honest enough to show.

export interface OutlineNode {
  odId: string;
  rect: { x: number; y: number; width: number; height: number };
  textHash: string;
  attrHash: string;
  /** #87 — computed-style hash; absent from older bridges (never a style change then). */
  styleHash?: string;
  sizeKey?: string;
}

/** `style` (#87): same text and attributes, different computed style. */
export type OutlineChangeKind = 'added' | 'removed' | 'changed' | 'style';

export interface OutlineChange {
  odId: string;
  kind: OutlineChangeKind;
  before?: OutlineNode;
  after?: OutlineNode;
}

export type OutlineDiffState =
  | { state: 'ok'; changes: OutlineChange[]; total: number }
  | { state: 'mostChanged'; changes: OutlineChange[]; total: number; ratio: number }
  | { state: 'degraded'; reason: 'too-few-nodes' };

export const RECT_DELTA_PX = 2;
export const MOST_CHANGED_RATIO = 0.6;
export const MIN_NODES = 3;

function rectMoved(a: OutlineNode['rect'], b: OutlineNode['rect']): boolean {
  return Math.abs(a.x - b.x) > RECT_DELTA_PX
    || Math.abs(a.y - b.y) > RECT_DELTA_PX
    || Math.abs(a.width - b.width) > RECT_DELTA_PX
    || Math.abs(a.height - b.height) > RECT_DELTA_PX;
}

/**
 * One block present on both sides. Text/attribute edits win (`changed`); a
 * block equal in both is a `style` change when its style hash differs — the
 * hash, not the position, so a block pushed down by a sibling that grew is
 * never a style change. A block whose only difference is its rect stays
 * `changed`, as before #87.
 */
export function classifyPair(before: OutlineNode, after: OutlineNode): Exclude<OutlineChangeKind, 'added' | 'removed'> | null {
  if (before.textHash !== after.textHash || before.attrHash !== after.attrHash) return 'changed';
  if (before.styleHash !== undefined && after.styleHash !== undefined && before.styleHash !== after.styleHash) return 'style';
  if (rectMoved(before.rect, after.rect)) return 'changed';
  return null;
}

export function diffOutlines(before: readonly OutlineNode[], after: readonly OutlineNode[]): OutlineDiffState {
  if (before.length < MIN_NODES || after.length < MIN_NODES) return { state: 'degraded', reason: 'too-few-nodes' };
  const beforeById = new Map(before.map((n) => [n.odId, n]));
  const afterById = new Map(after.map((n) => [n.odId, n]));
  const changes: OutlineChange[] = [];
  for (const [id, b] of beforeById) {
    const a = afterById.get(id);
    if (!a) { changes.push({ odId: id, kind: 'removed', before: b }); continue; }
    const kind = classifyPair(b, a);
    if (kind) changes.push({ odId: id, kind, before: b, after: a });
  }
  for (const [id, a] of afterById) {
    if (!beforeById.has(id)) changes.push({ odId: id, kind: 'added', after: a });
  }
  const total = new Set([...beforeById.keys(), ...afterById.keys()]).size;
  const ratio = total === 0 ? 0 : changes.length / total;
  if (ratio > MOST_CHANGED_RATIO) return { state: 'mostChanged', changes, total, ratio };
  return { state: 'ok', changes, total };
}

/** Deterministic string hash for text/attr content (FNV-1a, hex). */
export function outlineHash(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}
