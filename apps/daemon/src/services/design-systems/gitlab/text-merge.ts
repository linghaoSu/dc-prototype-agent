// F14h §3.2 — a line-based three-way text merge for design-system edits that
// reach the editor's clone. `base` is the text the edit was made against,
// `mine` the edited text and `theirs` the clone's current text. The merge is
// deliberately conservative: two changes that overlap OR touch (no unchanged
// base line between them) are a conflict unless both sides made the identical
// change. A conflict is reported, never resolved with markers.

export type TextMergeResult = { ok: true; text: string } | { ok: false };

/** Above this many cells the line LCS is not computed; a real conflict is reported instead. */
const MAX_LCS_CELLS = 16_000_000;

function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split(/(?<=\n)/u);
  return lines;
}

interface Hunk {
  /** Replaced base range [start, end). */
  start: number;
  end: number;
  lines: string[];
}

/** Hunks that turn `base` into `side`; null when the inputs are too large to diff. */
function diffHunks(base: string[], side: string[]): Hunk[] | null {
  let prefix = 0;
  while (prefix < base.length && prefix < side.length && base[prefix] === side[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < base.length - prefix
    && suffix < side.length - prefix
    && base[base.length - 1 - suffix] === side[side.length - 1 - suffix]
  ) suffix += 1;
  const a = base.slice(prefix, base.length - suffix);
  const b = side.slice(prefix, side.length - suffix);
  if (a.length === 0 && b.length === 0) return [];
  if (a.length === 0 || b.length === 0) return [{ start: prefix, end: prefix + a.length, lines: b }];
  if ((a.length + 1) * (b.length + 1) > MAX_LCS_CELLS) return null;
  const width = b.length + 1;
  const table = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i * width + j] = a[i] === b[j]
        ? table[(i + 1) * width + j + 1]! + 1
        : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
    }
  }
  const hunks: Hunk[] = [];
  let i = 0;
  let j = 0;
  let open: Hunk | null = null;
  const flush = () => { if (open) { hunks.push(open); open = null; } };
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      flush();
      i += 1;
      j += 1;
      continue;
    }
    if (!open) open = { start: prefix + i, end: prefix + i, lines: [] };
    if (j < b.length && (i >= a.length || table[i * width + j + 1]! >= table[(i + 1) * width + j]!)) {
      open.lines.push(b[j]!);
      j += 1;
    } else {
      i += 1;
      open.end = prefix + i;
    }
  }
  flush();
  return hunks;
}

function touches(a: Hunk, b: Hunk): boolean {
  return a.start <= b.end && b.start <= a.end;
}

function applyWithin(base: string[], start: number, end: number, hunks: Hunk[]): string[] {
  const out: string[] = [];
  let cursor = start;
  for (const hunk of hunks) {
    out.push(...base.slice(cursor, hunk.start), ...hunk.lines);
    cursor = hunk.end;
  }
  out.push(...base.slice(cursor, end));
  return out;
}

export function mergeText(base: string, mine: string, theirs: string): TextMergeResult {
  if (mine === theirs || mine === base) return { ok: true, text: theirs };
  if (theirs === base) return { ok: true, text: mine };
  const baseLines = splitLines(base);
  const mineHunks = diffHunks(baseLines, splitLines(mine));
  const theirHunks = diffHunks(baseLines, splitLines(theirs));
  if (!mineHunks || !theirHunks) return { ok: false };
  const tagged = [
    ...mineHunks.map((hunk) => ({ hunk, side: 'mine' as const })),
    ...theirHunks.map((hunk) => ({ hunk, side: 'theirs' as const })),
  ].sort((x, y) => x.hunk.start - y.hunk.start || x.hunk.end - y.hunk.end);
  const out: string[] = [];
  let cursor = 0;
  let index = 0;
  while (index < tagged.length) {
    const group = [tagged[index]!];
    let start = tagged[index]!.hunk.start;
    let end = tagged[index]!.hunk.end;
    index += 1;
    while (index < tagged.length && group.some((member) => touches(member.hunk, tagged[index]!.hunk))) {
      const next = tagged[index]!;
      group.push(next);
      start = Math.min(start, next.hunk.start);
      end = Math.max(end, next.hunk.end);
      index += 1;
    }
    out.push(...baseLines.slice(cursor, start));
    const mineGroup = group.filter((member) => member.side === 'mine').map((member) => member.hunk);
    const theirGroup = group.filter((member) => member.side === 'theirs').map((member) => member.hunk);
    if (mineGroup.length === 0 || theirGroup.length === 0) {
      out.push(...applyWithin(baseLines, start, end, mineGroup.length > 0 ? mineGroup : theirGroup));
    } else {
      const mineText = applyWithin(baseLines, start, end, mineGroup).join('');
      const theirText = applyWithin(baseLines, start, end, theirGroup).join('');
      if (mineText !== theirText) return { ok: false };
      out.push(mineText);
    }
    cursor = end;
  }
  out.push(...baseLines.slice(cursor));
  return { ok: true, text: out.join('') };
}
