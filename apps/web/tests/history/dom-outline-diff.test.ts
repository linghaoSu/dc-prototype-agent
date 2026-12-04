// W2 — pure outline diff: added/removed/changed by odId, 2 px rect threshold,
// > 60 % changed → mostChanged, < 3 nodes → degraded.

import { describe, expect, it } from 'vitest';

import { classifyPair, diffOutlines, outlineHash, type OutlineNode } from '../../src/runtime/history/dom-outline-diff';

const node = (odId: string, y: number, text = 't', attrs = 'a'): OutlineNode => ({ odId, rect: { x: 0, y, width: 100, height: 20 }, textHash: outlineHash(text), attrHash: outlineHash(attrs) });

describe('dom outline diff (W2)', () => {
  it('classifies added, removed, and changed blocks by odId', () => {
    const before = [node('a', 0), node('b', 20), node('c', 40), node('d', 60)];
    const after = [node('a', 0), node('b', 20, 'changed text'), node('d', 60), node('e', 80)];
    const result = diffOutlines(before, after);
    expect(result.state).toBe('ok');
    if (result.state !== 'ok') return;
    expect(result.changes.map((c) => [c.odId, c.kind]).sort()).toEqual([['b', 'changed'], ['c', 'removed'], ['e', 'added']]);
    expect(result.total).toBe(5);
  });

  it('ignores rect jitter within 2 px but flags larger moves', () => {
    const before = [node('a', 0), node('b', 20), node('c', 40)];
    const jitter = [node('a', 1), node('b', 21.5), node('c', 40)];
    expect(diffOutlines(before, jitter)).toMatchObject({ state: 'ok', changes: [] });
    const moved = [node('a', 0), node('b', 30), node('c', 40)];
    expect(diffOutlines(before, moved)).toMatchObject({ state: 'ok', changes: [{ odId: 'b', kind: 'changed' }] });
  });

  it('reports mostChanged above 60 % and degraded below 3 nodes', () => {
    const before = [node('a', 0), node('b', 20), node('c', 40), node('d', 60), node('e', 80)];
    const after = [node('a', 0, 'x'), node('b', 20, 'x'), node('c', 40, 'x'), node('d', 60, 'x'), node('e', 80)];
    const most = diffOutlines(before, after);
    expect(most.state).toBe('mostChanged');
    expect(diffOutlines([node('a', 0)], before)).toEqual({ state: 'degraded', reason: 'too-few-nodes' });
    expect(diffOutlines(before, [node('a', 0), node('b', 20)])).toEqual({ state: 'degraded', reason: 'too-few-nodes' });
  });
});

describe('dom outline diff — style-only changes (#87)', () => {
  const styled = (odId: string, y: number, style: string, text = 't'): OutlineNode => ({ ...node(odId, y, text), styleHash: outlineHash(style) });

  it('equal text/attr with a different style hash is a style change', () => {
    const before = [styled('a', 0, 's'), styled('b', 20, 'red'), styled('c', 40, 's')];
    const after = [styled('a', 0, 's'), styled('b', 20, 'blue'), styled('c', 40, 's')];
    expect(diffOutlines(before, after)).toMatchObject({ state: 'ok', changes: [{ odId: 'b', kind: 'style' }] });
  });

  it('a text edit wins over a style difference', () => {
    expect(classifyPair(styled('b', 20, 'red', 'old'), styled('b', 20, 'blue', 'new'))).toBe('changed');
  });

  it('equal everything is no change, and a block only pushed down is never a style change', () => {
    expect(classifyPair(styled('b', 20, 's'), styled('b', 20, 's'))).toBeNull();
    expect(classifyPair(styled('b', 20, 's'), styled('b', 80, 's'))).not.toBe('style');
  });

  it('older bridges without a style hash never report style changes', () => {
    expect(classifyPair(node('b', 20), { ...node('b', 20), styleHash: 'x' })).toBeNull();
  });
});
