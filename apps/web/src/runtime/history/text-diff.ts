// F14f D-h / B17 — a unified line diff of two versions of a text file,
// computed in the browser from the two sides' contents. Myers' O(ND) diff over
// lines after trimming the common prefix and suffix; hunks carry three lines of
// context. Large inputs are refused up front ("too large") instead of locking
// the tab: either side over MAX_BYTES, over MAX_LINES lines, or an edit
// distance beyond MAX_EDITS. A NUL in either side means "not text".

export const TEXT_DIFF_LIMITS = { MAX_BYTES: 512 * 1024, MAX_LINES: 20_000, MAX_EDITS: 2_000, CONTEXT: 3 } as const;

export type TextDiffLineKind = 'same' | 'add' | 'del';

export interface TextDiffLine {
  kind: TextDiffLineKind;
  text: string;
  /** 1-based line number on the before side (absent for an added line). */
  before?: number;
  /** 1-based line number on the after side (absent for a removed line). */
  after?: number;
}

export interface TextDiffHunk {
  /** `@@ -a,b +c,d @@` */
  header: string;
  lines: TextDiffLine[];
}

export type TextDiffResult =
  | { state: 'same' }
  | { state: 'binary' }
  | { state: 'too-large' }
  | { state: 'diff'; hunks: TextDiffHunk[]; added: number; removed: number };

function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.replace(/\r\n?/gu, '\n').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function looksBinary(text: string): boolean {
  return text.slice(0, 8000).includes('\u0000');
}

type Op = { kind: TextDiffLineKind; a: number; b: number };

/** Myers' greedy diff; null when the edit distance exceeds `maxEdits`. Indices are into `a`/`b`. */
function myers(a: readonly string[], b: readonly string[], maxEdits: number): Op[] | null {
  const n = a.length;
  const m = b.length;
  const max = Math.min(n + m, maxEdits);
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= max; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!) ? v[offset + k + 1]! : v[offset + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[offset + k] = x;
      if (x >= n && y >= m) { found = d; break; }
    }
    trace.push(v.slice(offset - d - 1, offset + d + 2));
    if (found >= 0) break;
  }
  if (found < 0) return null;
  // Backtrack from (n, m) through the recorded frontiers.
  const ops: Op[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const prev = trace[d - 1]!; // covers k in [-(d-1)-1, (d-1)+1]
    const at = (k: number) => prev[k + d]!;
    const k = x - y;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const prevK = down ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) { x--; y--; ops.push({ kind: 'same', a: x, b: y }); }
    if (down) { y--; ops.push({ kind: 'add', a: x, b: y }); }
    else { x--; ops.push({ kind: 'del', a: x, b: y }); }
  }
  while (x > 0 && y > 0) { x--; y--; ops.push({ kind: 'same', a: x, b: y }); }
  return ops.reverse();
}

/**
 * Unified diff of `before` → `after` (`null` = the file does not exist on that
 * side). Pure; bounded by TEXT_DIFF_LIMITS.
 */
export function diffText(before: string | null, after: string | null, limits: Partial<typeof TEXT_DIFF_LIMITS> = {}): TextDiffResult {
  const L = { ...TEXT_DIFF_LIMITS, ...limits };
  const aText = before ?? '';
  const bText = after ?? '';
  if (looksBinary(aText) || looksBinary(bText)) return { state: 'binary' };
  if (aText.length > L.MAX_BYTES || bText.length > L.MAX_BYTES) return { state: 'too-large' };
  if (aText === bText) return { state: 'same' };
  const a = splitLines(aText);
  const b = splitLines(bText);
  if (a.length > L.MAX_LINES || b.length > L.MAX_LINES) return { state: 'too-large' };
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const mid = myers(a.slice(pre, a.length - suf), b.slice(pre, b.length - suf), L.MAX_EDITS);
  if (!mid) return { state: 'too-large' };
  const ops: Op[] = [];
  for (let i = 0; i < pre; i++) ops.push({ kind: 'same', a: i, b: i });
  for (const op of mid) ops.push({ kind: op.kind, a: op.a + pre, b: op.b + pre });
  for (let i = suf; i > 0; i--) ops.push({ kind: 'same', a: a.length - i, b: b.length - i });
  const lines: TextDiffLine[] = ops.map((op) => (op.kind === 'same'
    ? { kind: 'same', text: a[op.a]!, before: op.a + 1, after: op.b + 1 }
    : op.kind === 'del' ? { kind: 'del', text: a[op.a]!, before: op.a + 1 } : { kind: 'add', text: b[op.b]!, after: op.b + 1 }));
  // A line-ending-only change (CRLF → LF) diffs to nothing at line level.
  if (!lines.some((l) => l.kind !== 'same')) return { state: 'same' };
  const hunks: TextDiffHunk[] = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i]!.kind === 'same') { i++; continue; }
    let start = Math.max(0, i - L.CONTEXT);
    // Extend while another change starts within 2×CONTEXT of the last one.
    let end = i;
    let j = i;
    while (j < lines.length) {
      if (lines[j]!.kind !== 'same') { end = j; j++; continue; }
      if (j - end > 2 * L.CONTEXT) break;
      j++;
    }
    const stop = Math.min(lines.length, end + L.CONTEXT + 1);
    if (hunks.length > 0) {
      const last = hunks[hunks.length - 1]!;
      const lastEnd = lines.indexOf(last.lines[last.lines.length - 1]!) + 1;
      if (start < lastEnd) start = lastEnd;
    }
    const slice = lines.slice(start, stop);
    const firstBefore = slice.find((l) => l.before !== undefined)?.before ?? (lines.slice(0, start).reverse().find((l) => l.before !== undefined)?.before ?? 0);
    const firstAfter = slice.find((l) => l.after !== undefined)?.after ?? (lines.slice(0, start).reverse().find((l) => l.after !== undefined)?.after ?? 0);
    const countBefore = slice.filter((l) => l.kind !== 'add').length;
    const countAfter = slice.filter((l) => l.kind !== 'del').length;
    hunks.push({ header: `@@ -${firstBefore},${countBefore} +${firstAfter},${countAfter} @@`, lines: slice });
    i = stop;
  }
  return {
    state: 'diff',
    hunks,
    added: lines.filter((l) => l.kind === 'add').length,
    removed: lines.filter((l) => l.kind === 'del').length,
  };
}
