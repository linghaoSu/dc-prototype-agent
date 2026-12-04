import { describe, expect, it } from 'vitest';
import { normalizePrototypeStateReference, type ProjectFlowEdge } from '../src/api/project-flow.js';
import { buildProjectFlowPresentation } from '../src/runtime/project-flow-presentation.js';

const node = (file: string, state: string | null = null, width = 1280, retired?: true) => ({
  ...normalizePrototypeStateReference({ file, state, viewport: { width, height: 900 } }),
  title: file, ...(retired ? { retired } : {}), capture: { status: 'fresh' },
});
const edge = (id: string, from: string, to: string | null, label = 'Next', provenance: ProjectFlowEdge['provenance'] = 'inferred', externalUrl: string | null = null): ProjectFlowEdge => ({ id, from, to, label, provenance, externalUrl, kind: 'primary', count: 1, trigger: null });

describe('project Flow presentation without changing canonical references', () => {
  it('groups sizes by page/state, preserves complete members, and separates retired captures', () => {
    const nodes = [node('orders.html', 'drawer', 1440), node('orders.html', 'drawer'), node('orders.html', null), node('orders.html', 'drawer', 960, true)];
    const before = JSON.stringify(nodes);
    const scene = buildProjectFlowPresentation(nodes, []);
    expect(scene.nodes).toHaveLength(3);
    const drawer = scene.nodes.find(group => group.state === 'drawer' && !group.retired)!;
    expect(drawer.members.map(member => member.viewport.width)).toEqual([1280, 1440]);
    expect(drawer.members[0]).toBe(nodes[1]);
    expect(drawer.members[0]!.capture.status).toBe('fresh');
    expect(drawer.rect).toMatchObject({ width: 240, height: 176 });
    expect(JSON.stringify(nodes)).toBe(before);
    expect(buildProjectFlowPresentation([...nodes].reverse(), [])).toEqual(scene);
  });

  it('deduplicates displayed relations while retaining every source edge and distinct external URLs', () => {
    const a = node('a.html'), aWide = node('a.html', null, 1440), b = node('b.html');
    const edges = [edge('wide', aWide.id, b.id), edge('base', a.id, b.id), edge('manual', a.id, b.id, 'Next', 'manual'),
      edge('other', a.id, b.id, 'Cancel'), edge('external-a', a.id, null, 'Guide', 'inferred', 'https://example.test/a'),
      edge('external-b', a.id, null, 'Guide', 'inferred', 'https://example.test/b')];
    const scene = buildProjectFlowPresentation([a, aWide, b], edges);
    expect(scene.edges).toHaveLength(5);
    expect(scene.edges.find(value => value.label === 'Next' && value.provenance === 'inferred')!.members).toEqual(['base', 'wide']);
    expect(scene.edges.flatMap(value => value.members).sort()).toEqual(edges.map(value => value.id).sort());
    expect(scene.edges.filter(value => value.to === null).map(value => value.externalUrl).sort()).toEqual(['https://example.test/a', 'https://example.test/b']);
    expect(buildProjectFlowPresentation([b, aWide, a], [...edges].reverse())).toEqual(scene);
  });

  it('organizes only reviewed actions while retaining original edges, conditions and complete source evidence', () => {
    const a = node('a.html'), wide = node('a.html', null, 1440), b = node('b.html');
    const nodes = [a, wide, b], edges = [edge('open-base', a.id, b.id, 'Open', 'observed'),
      edge('open-wide', wide.id, b.id, 'Open panel', 'manual'), edge('retry', a.id, b.id, 'Retry'),
      edge('external', a.id, null, 'Help', 'observed', 'https://example.test/help')];
    const evidence = [{ file: 'a.html', sha256: 'b'.repeat(64), lineStart: 1, lineEnd: 3 }];
    const relation = (id: string, edgeIds: string[], condition: string | null = null) => ({ id, from: a.id, to: b.id,
      label: 'Open order', condition, kind: 'navigation' as const, importance: 'primary' as const,
      provenance: 'inferred' as const, edgeIds, evidence });
    const summary = { status: 'ready' as const, sourceDigest: 'a'.repeat(64), relations: [
      relation('open-base-summary', ['open-base']), relation('open-wide-summary', ['open-wide']),
      relation('retry-summary', ['retry'], 'after failure'), relation('new-inference', []),
    ] };
    const original = JSON.stringify({ nodes, edges, summary });
    const raw = buildProjectFlowPresentation(nodes, edges);
    const scene = buildProjectFlowPresentation(nodes, edges, {}, summary);
    expect(scene.nodes).toEqual(raw.nodes);
    const opened = scene.edges.find(value => value.members.includes('open-base'))!;
    expect(opened.members).toEqual(['open-base', 'open-wide']);
    expect(opened.provenance).toBe('inferred');
    expect(opened.semantic?.sourceEdges.map(value => [value.id, value.provenance])).toEqual([['open-base', 'observed'], ['open-wide', 'manual']]);
    expect(opened.semantic?.relations.map(value => value.id)).toEqual(['open-base-summary', 'open-wide-summary']);
    expect(opened.semantic?.relations.every(value => value.evidence[0]!.sha256 === 'b'.repeat(64))).toBe(true);
    expect(scene.edges.find(value => value.members.includes('retry'))!.semantic?.relations[0]!.condition).toBe('after failure');
    expect(scene.edges.find(value => value.members.includes('external'))).toEqual(raw.edges.find(value => value.members.includes('external')));
    expect(scene.edges.filter(value => value.semantic && value.members.length === 0)).toHaveLength(1);
    expect(scene.edges.flatMap(value => value.members).sort()).toEqual(edges.map(value => value.id).sort());
    expect(buildProjectFlowPresentation([...nodes].reverse(), [...edges].reverse(), {}, { ...summary, relations: [...summary.relations].reverse() })).toEqual(scene);
    expect(JSON.stringify({ nodes, edges, summary })).toBe(original);
  });

  it('keeps all canonical connections when the summary is stale, invalid or claims a source edge twice', () => {
    const a = node('a.html'), b = node('b.html'), nodes = [a, b], edges = [edge('open', a.id, b.id)];
    const raw = buildProjectFlowPresentation(nodes, edges);
    expect(buildProjectFlowPresentation(nodes, edges, {}, { status: 'stale' })).toEqual(raw);
    expect(buildProjectFlowPresentation(nodes, edges, {}, { status: 'invalid' })).toEqual(raw);
    const relation = { id: 'one', from: a.id, to: b.id, label: 'Open', condition: null, kind: 'navigation' as const,
      importance: 'primary' as const, provenance: 'inferred' as const, edgeIds: ['open'],
      evidence: [{ file: 'a.html', sha256: 'b'.repeat(64), lineStart: 1, lineEnd: 1 }] };
    expect(buildProjectFlowPresentation(nodes, edges, {}, { status: 'ready', sourceDigest: 'a'.repeat(64),
      relations: [relation, { ...relation, id: 'two' }] })).toEqual(raw);
  });

  it('folds long directed ranks and preserves distinct branches, cycles and loops', () => {
    const nodes = Array.from({ length: 10 }, (_, index) => node(`${index}.html`));
    const edges = nodes.slice(1).map((value, index) => edge(`step-${index}`, nodes[index]!.id, value.id));
    const scene = buildProjectFlowPresentation(nodes, edges);
    const x = (id: string) => scene.nodes.find(group => group.members.some(member => member.id === id))!.rect.x;
    for (let index = 1; index < 6; index++) expect(x(nodes[index]!.id)).toBeGreaterThan(x(nodes[index - 1]!.id));
    expect(x(nodes[6]!.id)).toBe(x(nodes[5]!.id));
    expect(scene.nodes.find(group => group.members[0]!.id === nodes[6]!.id)!.rect.y)
      .toBeGreaterThan(scene.nodes.find(group => group.members[0]!.id === nodes[5]!.id)!.rect.y);
    for (let index = 7; index < nodes.length; index++) expect(x(nodes[index]!.id)).toBeLessThan(x(nodes[index - 1]!.id));
    const a = node('root.html'), b = node('branch-a.html'), c = node('branch-b.html'), d = node('result.html');
    const cyclic = buildProjectFlowPresentation([a, b, c, d], [edge('ab', a.id, b.id), edge('ac', a.id, c.id), edge('bd', b.id, d.id), edge('cd', c.id, d.id), edge('db', d.id, b.id), edge('bb', b.id, b.id)]);
    expect(cyclic.nodes).toHaveLength(4); expect(cyclic.edges).toHaveLength(6);
    expect(cyclic.edges.find(value => value.members.includes('bb'))!.points.length).toBeGreaterThan(3);
    for (const value of [...scene.edges, ...cyclic.edges]) {
      expect(value.points.every((point, index) => !index || point.x === value.points[index - 1]!.x || point.y === value.points[index - 1]!.y)).toBe(true);
      expect(Number.isFinite(value.labelPoint.x) && Number.isFinite(value.labelPoint.y)).toBe(true);
      const owner = scene.edges.includes(value) ? scene : cyclic;
      for (const box of owner.nodes.map(group => group.rect)) {
        for (let index = 1; index < value.points.length; index++) {
          const p = value.points[index - 1]!, q = value.points[index]!;
          const crosses = p.x === q.x
            ? p.x > box.x && p.x < box.x + box.width && Math.max(p.y, q.y) > box.y && Math.min(p.y, q.y) < box.y + box.height
            : p.y > box.y && p.y < box.y + box.height && Math.max(p.x, q.x) > box.x && Math.min(p.x, q.x) < box.x + box.width;
          expect(crosses).toBe(false);
        }
      }
    }
  });

  it('uses any finite member position without changing saved tuples and ignores invalid pins', () => {
    const a = node('a.html'), wide = node('a.html', null, 1440), b = node('b.html');
    const positions = { [a.id]: { x: Infinity, y: 0 }, [wide.id]: { x: -400, y: 750 }, [b.id]: { x: NaN, y: 0 } };
    const scene = buildProjectFlowPresentation([a, wide, b], [], positions);
    expect(scene.nodes[0]!.rect).toEqual({ x: -400, y: 750, width: 240, height: 176 });
    expect(Number.isFinite(scene.nodes[1]!.rect.x)).toBe(true);
    expect(scene.bounds.x).toBeLessThanOrEqual(-400);
    expect(scene.bounds.y + scene.bounds.height).toBeGreaterThanOrEqual(926);
    expect(positions[wide.id]).toEqual({ x: -400, y: 750 });
    expect(buildProjectFlowPresentation([a], [], { [a.id]: { x: 1_000_001, y: -10_000_000 } }).nodes[0]!.rect)
      .toMatchObject({ x: 1_000_001, y: -10_000_000 });
    expect(buildProjectFlowPresentation([], [])).toEqual({ nodes: [], edges: [], bounds: { x: 0, y: 0, width: 1, height: 1 } });
  });

  it('keeps independent transitions in the same row order instead of crossing them by filename', () => {
    const a = node('a.html'), b = node('b.html'), c = node('c.html'), d = node('d.html');
    const nodes = [a, b, c, d], edges = [edge('a-to-d', a.id, d.id), edge('b-to-c', b.id, c.id)];
    const original = JSON.stringify({ nodes, edges });
    const scene = buildProjectFlowPresentation(nodes, edges);
    const rect = (id: string) => scene.nodes.find(value => value.members.some(member => member.id === id))!.rect;
    expect((rect(a.id).y - rect(b.id).y) * (rect(d.id).y - rect(c.id).y)).toBeGreaterThan(0);
    expect(scene.edges.flatMap(value => value.members).sort()).toEqual(['a-to-d', 'b-to-c']);
    expect(buildProjectFlowPresentation([...nodes].reverse(), [...edges].reverse())).toEqual(scene);
    expect(JSON.stringify({ nodes, edges })).toBe(original);
  });

  it('keeps a default page before its returning dialog branches and the next component', () => {
    const home = node('project.html'), wide = node('project.html', null, 1440);
    const branches = ['drawer', 'concept', 'delete'].map(state => node('project.html', state));
    const result = node('result.html');
    const edges = branches.flatMap(value => [edge(`open-${value.state}`, home.id, value.id), edge(`back-${value.state}`, value.id, home.id)]);
    edges.push(edge('wide-drawer', wide.id, branches[0]!.id), edge('done', branches[0]!.id, result.id));
    const scene = buildProjectFlowPresentation([home, wide, ...branches, result], edges);
    const group = (id: string) => scene.nodes.find(value => value.members.some(member => member.id === id))!;
    expect(scene.nodes).toHaveLength(5);
    expect(group(home.id).members).toHaveLength(2);
    for (const value of branches) expect(group(value.id).rect.x).toBeGreaterThan(group(home.id).rect.x);
    expect(new Set(branches.map(value => group(value.id).rect.y)).size).toBe(3);
    expect(group(result.id).rect.x).toBeGreaterThan(Math.max(...branches.map(value => group(value.id).rect.x)));
    expect(scene.edges.flatMap(value => value.members).sort()).toEqual(edges.map(value => value.id).sort());
  });

  it('chooses unobstructed ports for nearby saved cards instead of routing through their interiors', () => {
    const a = node('a.html'), b = node('b.html');
    const scene = buildProjectFlowPresentation([a, b], [edge('nearby', a.id, b.id)], { [a.id]: { x: 0, y: 0 }, [b.id]: { x: 250, y: 0 } });
    const points = scene.edges[0]!.points;
    for (const { rect } of scene.nodes) for (let index = 1; index < points.length; index++) {
      const p = points[index - 1]!, q = points[index]!;
      const crosses = p.x === q.x
        ? p.x > rect.x && p.x < rect.x + rect.width && Math.max(p.y, q.y) > rect.y && Math.min(p.y, q.y) < rect.y + rect.height
        : p.y > rect.y && p.y < rect.y + rect.height && Math.max(p.x, q.x) > rect.x && Math.min(p.x, q.x) < rect.x + rect.width;
      expect(crosses).toBe(false);
    }
    expect(scene.nodes.map(value => value.rect.x)).toEqual([0, 250]);
  });

  it('keeps all 50 native members and 48 linked actions within six automatic columns', () => {
    const chain = [node('orders.html'), ...Array.from({ length: 47 }, (_, index) => node('orders.html', `state-${index}`))];
    const compact = node('orders.html', 'state-0', 960), status = node('status.html');
    const nodes = [...chain, compact, status];
    const edges = chain.map((value, index) => edge(`next-${index}`, value.id, chain[(index + 1) % chain.length]!.id));
    const original = JSON.stringify({ nodes, edges }), scene = buildProjectFlowPresentation(nodes, edges);
    expect(scene.nodes).toHaveLength(49); expect(scene.edges).toHaveLength(48);
    expect(new Set(scene.nodes.map(value => value.rect.x)).size).toBe(6);
    expect(scene.bounds.width).toBeLessThan(2200);
    expect(scene.nodes.flatMap(value => value.members.map(member => member.id)).sort()).toEqual(nodes.map(value => value.id).sort());
    expect(scene.edges.flatMap(value => value.members).sort()).toEqual(edges.map(value => value.id).sort());
    for (let index = 0; index < scene.nodes.length; index++) for (const other of scene.nodes.slice(index + 1)) {
      const a = scene.nodes[index]!.rect, b = other.rect;
      expect(a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y).toBe(false);
    }
    const pin = { x: -400, y: 750 };
    const pinned = buildProjectFlowPresentation(nodes, edges, { [compact.id]: pin });
    expect(pinned.nodes.find(value => value.members.some(member => member.id === compact.id))!.rect).toMatchObject(pin);
    expect(pin).toEqual({ x: -400, y: 750 }); expect(JSON.stringify({ nodes, edges })).toBe(original);
  });
});
