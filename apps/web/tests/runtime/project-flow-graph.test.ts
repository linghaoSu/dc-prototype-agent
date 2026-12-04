import { describe, expect, it } from 'vitest';
import { normalizePrototypeStateReference, type ProjectFlowEdge, type ProjectFlowNode, type ProjectFlowResponse } from '@open-design/contracts';
import { buildFlowCanvasModel, DEFAULT_FLOW_KIND_FILTER, pageNodeId, variantNodeId, type FlowCanvasOptions } from '../../src/runtime/project-flow-graph';
import { layoutFlowCanvas, pagePositionsForSave } from '../../src/runtime/project-flow-layout';

const viewport = { width: 1280, height: 960 };
const node = (file: string, state: string | null = null, size = viewport): ProjectFlowNode => ({
  ...normalizePrototypeStateReference({ file, state, viewport: size }), title: file.replace('.html', ''), sourceDigest: 's',
  capture: { status: 'missing', imageUrl: null, capturedDigest: null, capturedAt: null, error: null },
});
const edge = (id: string, from: ProjectFlowNode, to: ProjectFlowNode | null, kind: ProjectFlowEdge['kind'], extra: Partial<ProjectFlowEdge> = {}): ProjectFlowEdge =>
  ({ id, from: from.id, to: to?.id ?? null, externalUrl: null, label: id, provenance: 'inferred', kind, count: 1, trigger: null, ...extra });
const a = node('a.html'), aMobile = node('a.html', null, { width: 390, height: 844 }), aOpen = node('a.html', 'open'), b = node('b.html'), c = node('c.html'), d = node('d.html');
function data(edges: ProjectFlowEdge[], extra: Partial<ProjectFlowResponse> = {}): ProjectFlowResponse {
  return { version: 1, revision: 'r', sourceDigest: 's', nodes: [a, aMobile, aOpen, b, c, d], edges, layout: { revision: 0, positions: {} }, captureAvailable: true,
    entry: { file: 'a.html', source: 'index' }, observation: { status: 'none', observedAt: null, pages: [] }, ...extra };
}
const options = (extra: Partial<FlowCanvasOptions> = {}): FlowCanvasOptions => ({ kinds: DEFAULT_FLOW_KIND_FILTER, showHidden: false, expanded: new Set(), hiddenPages: new Set(), presentation: 'original', ...extra });

describe('Flow canvas model', () => {
  const edges = [
    edge('ab', a, b, 'primary', { count: 3 }), edge('ab-state', aOpen, b, 'primary', { label: 'ab' }), edge('ba', b, a, 'back'),
    edge('nav', c, a, 'global'), edge('open', a, aOpen, 'state'), edge('gone', b, c, 'primary', { hidden: true }),
    edge('dup', b, d, 'primary'), edge('folded', b, d, 'primary', { mergedInto: 'dup' }),
    { ...edge('docs', a, null, 'external'), externalUrl: 'https://docs.example.test/guide' },
  ];
  it('folds states and viewports into one page node and lines between pages into one counted edge', () => {
    const model = buildFlowCanvasModel(data(edges), options());
    expect(model.nodes.map(item => item.id)).toEqual(['a.html', 'b.html', 'c.html', 'd.html'].map(pageNodeId));
    expect(model.pages[0]).toMatchObject({ file: 'a.html', primary: { id: a.id } });
    expect(model.pages[0]!.variants.map(variant => [variant.state, variant.members.length])).toEqual([[null, 2], ['open', 1]]);
    const ab = model.edges.find(line => line.source === pageNodeId('a.html') && line.target === pageNodeId('b.html'))!;
    expect(ab).toMatchObject({ count: 4, kind: 'primary' });
    expect(ab.relations.map(relation => relation.id)).toEqual(['ab', 'ab-state']);
    // Back, global, external, hidden and merged relations are not drawn by default; the state switch is inside the folded page.
    expect(model.edges.map(line => line.relations[0]!.id).sort()).toEqual(['ab', 'dup']);
  });
  it('draws expanded states as child nodes, opt-in kinds, hidden relations and external sites on request', () => {
    const model = buildFlowCanvasModel(data(edges), options({ expanded: new Set(['a.html']), showHidden: true,
      kinds: { primary: true, state: true, back: true, global: true, external: true } }));
    expect(model.nodes.filter(item => item.type === 'variant').map(item => item.id)).toEqual([variantNodeId('a.html', null), variantNodeId('a.html', 'open')]);
    expect(model.nodes.find(item => item.id === pageNodeId('a.html'))?.type).toBe('group');
    expect(model.edges.find(line => line.kind === 'state')).toMatchObject({ source: variantNodeId('a.html', null), target: variantNodeId('a.html', 'open') });
    expect(model.edges.find(line => line.kind === 'external')).toMatchObject({ target: 'external:https://docs.example.test' });
    expect(model.edges.find(line => line.relations[0]!.id === 'gone')).toMatchObject({ hidden: true });
    expect(model.edges.some(line => line.relations.some(relation => relation.id === 'folded'))).toBe(false);
  });
  it('drops hidden pages and their relations', () => {
    const model = buildFlowCanvasModel(data(edges), options({ hiddenPages: new Set(['b.html']) }));
    expect(model.nodes.map(item => item.id)).not.toContain(pageNodeId('b.html'));
    expect(model.edges).toEqual([]);
  });
  it('replaces covered relations with a ready business summary', () => {
    const summary = { status: 'ready' as const, sourceDigest: 's', relations: [{ id: 'checkout', from: a.id, to: b.id, label: 'Checkout', condition: null, kind: 'navigation' as const,
      importance: 'primary' as const, provenance: 'inferred' as const, edgeIds: ['ab', 'ab-state'], evidence: [] }] };
    const model = buildFlowCanvasModel(data(edges, { semanticSummary: summary }), options({ presentation: 'business' }));
    expect(model.edges.find(line => line.target === pageNodeId('b.html'))).toMatchObject({ label: 'Checkout', count: 2 });
  });
});

describe('Flow canvas layout', () => {
  const chain = [edge('ab', a, b, 'primary'), edge('bc', b, c, 'primary'), edge('nav', d, a, 'global')];
  it('layers pages left to right by depth from the entry and places unreachable pages last', async () => {
    const flow = data(chain), model = buildFlowCanvasModel(flow, options());
    const positions = await layoutFlowCanvas(flow, model, {});
    const x = (file: string) => positions[pageNodeId(file)]!.x;
    expect(x('a.html')).toBeLessThan(x('b.html'));
    expect(x('b.html')).toBeLessThan(x('c.html'));
    expect(x('d.html')).toBeGreaterThan(x('c.html'));
  });
  it('keeps hand-placed pages, places the rest beside them without overlap, and re-arranges everything only on request', async () => {
    const flow = data(chain), model = buildFlowCanvasModel(flow, options());
    const saved = { [b.id]: { x: 5000, y: 5000 } };
    const positions = await layoutFlowCanvas(flow, model, saved);
    expect(positions[pageNodeId('b.html')]).toEqual({ x: 5000, y: 5000 });
    expect(positions[pageNodeId('a.html')]!.x).toBeLessThan(5000);
    const rects = Object.values(positions);
    for (const [index, first] of rects.entries()) for (const second of rects.slice(index + 1)) expect(Math.abs(first.x - second.x) >= 240 || Math.abs(first.y - second.y) >= 200).toBe(true);
    const all = await layoutFlowCanvas(flow, model, saved, { all: true });
    expect(all[pageNodeId('b.html')]).not.toEqual({ x: 5000, y: 5000 });
    expect(pagePositionsForSave(model, { [pageNodeId('a.html')]: { x: 1.4, y: 2.6 } })).toEqual({ [a.id]: { x: 1, y: 3 }, [aMobile.id]: { x: 1, y: 3 }, [aOpen.id]: { x: 1, y: 3 } });
  });
});
