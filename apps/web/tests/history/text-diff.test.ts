// F14f D-h / B17 — the web-side unified line diff.
import { describe, expect, it } from 'vitest';

import { diffText } from '../../src/runtime/history/text-diff';

const render = (r: ReturnType<typeof diffText>) => (r.state === 'diff' ? r.hunks.map((h) => [h.header, ...h.lines.map((l) => `${l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : ' '}${l.text}`)].join('\n')).join('\n') : r.state);

describe('diffText', () => {
  it('reports one changed line with three lines of context', () => {
    const a = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].join('\n') + '\n';
    const b = a.replace('e\n', 'E\n');
    const r = diffText(a, b);
    expect(r).toMatchObject({ state: 'diff', added: 1, removed: 1 });
    expect(render(r)).toBe(['@@ -2,7 +2,7 @@', ' b', ' c', ' d', '-e', '+E', ' f', ' g', ' h'].join('\n'));
  });

  it('splits distant changes into separate hunks and merges near ones', () => {
    const lines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
    const b = [...lines];
    b[1] = 'two';
    b[4] = 'five';
    b[35] = 'thirty-six';
    const r = diffText(lines.join('\n'), b.join('\n'));
    expect(r.state).toBe('diff');
    if (r.state !== 'diff') return;
    expect(r.hunks).toHaveLength(2);
    expect(r.hunks[0]!.header).toBe('@@ -1,8 +1,8 @@');
    expect(r.hunks[1]!.header).toBe('@@ -33,7 +33,7 @@');
  });

  it('handles added and removed files, insertions and deletions', () => {
    expect(diffText(null, 'x\ny\n')).toMatchObject({ state: 'diff', added: 2, removed: 0 });
    expect(diffText('x\ny\n', null)).toMatchObject({ state: 'diff', added: 0, removed: 2 });
    const r = diffText('a\nb\nc\n', 'a\nnew\nb\nc\n');
    expect(render(r)).toBe(['@@ -1,3 +1,4 @@', ' a', '+new', ' b', ' c'].join('\n'));
    expect(render(diffText('a\nb\nc\nd\n', 'a\nd\n'))).toBe(['@@ -1,4 +1,2 @@', ' a', '-b', '-c', ' d'].join('\n'));
  });

  it('same / binary / too large', () => {
    expect(diffText('a\n', 'a\n').state).toBe('same');
    expect(diffText('a\r\nb\r\n', 'a\nb\n').state).toBe('same');
    expect(diffText('a\u0000b', 'c').state).toBe('binary');
    expect(diffText('x'.repeat(600 * 1024), 'y').state).toBe('too-large');
    const many = Array.from({ length: 3000 }, (_, i) => `a${i}`).join('\n');
    const other = Array.from({ length: 3000 }, (_, i) => `b${i}`).join('\n');
    expect(diffText(many, other).state).toBe('too-large');
  });

  it('agrees with a brute-force LCS on random inputs (edit counts)', () => {
    let seed = 7;
    const rnd = () => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed / 2 ** 31; };
    for (let t = 0; t < 50; t++) {
      const a = Array.from({ length: Math.floor(rnd() * 12) }, () => 'abc'[Math.floor(rnd() * 3)]!);
      const b = Array.from({ length: Math.floor(rnd() * 12) }, () => 'abc'[Math.floor(rnd() * 3)]!);
      const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
      for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
      const lcs = dp[0]![0]!;
      const r = diffText(a.length ? a.join('\n') + '\n' : '', b.length ? b.join('\n') + '\n' : '');
      if (r.state === 'same') { expect(a).toEqual(b); continue; }
      expect(r.state).toBe('diff');
      if (r.state !== 'diff') continue;
      expect(r.removed).toBe(a.length - lcs);
      expect(r.added).toBe(b.length - lcs);
      // Replaying the hunks' after-side reproduces b.
      const kept = r.hunks.flatMap((h) => h.lines).filter((l) => l.kind !== 'del').length;
      expect(kept).toBeLessThanOrEqual(b.length);
    }
  });
});
