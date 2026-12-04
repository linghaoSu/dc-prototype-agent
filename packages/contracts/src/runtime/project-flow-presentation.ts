import type { ProjectFlowEdge, ProjectFlowNode, ProjectFlowPosition } from '../api/project-flow.js';
import { normalizeProjectFlowSemanticDocument, type ProjectFlowSemanticRelation, type ProjectFlowSemanticSummary } from './project-flow-semantics.js';

export type ProjectFlowPresentationInput = Pick<ProjectFlowNode, 'id' | 'file' | 'state' | 'viewport' | 'title' | 'retired'>;
export interface ProjectFlowPresentationPoint { x: number; y: number }
export interface ProjectFlowPresentationRect extends ProjectFlowPresentationPoint { width: number; height: number }
export interface ProjectFlowPresentationNode<Node extends ProjectFlowPresentationInput = ProjectFlowPresentationInput> {
  id: string; file: string; state: string | null; title: string; retired?: true;
  members: Node[]; rect: ProjectFlowPresentationRect;
}
export interface ProjectFlowPresentationEdge {
  id: string; from: string; to: string | null; externalUrl: string | null;
  label: string; provenance: ProjectFlowEdge['provenance']; members: string[];
  points: ProjectFlowPresentationPoint[]; path: string; labelPoint: ProjectFlowPresentationPoint;
  /** Inferred display interpretation; canonical labels/provenance remain intact. */
  semantic?: { relations: ProjectFlowSemanticRelation[]; sourceEdges: ProjectFlowEdge[] };
}
export interface ProjectFlowPresentationScene<Node extends ProjectFlowPresentationInput = ProjectFlowPresentationInput> {
  nodes: ProjectFlowPresentationNode<Node>[]; edges: ProjectFlowPresentationEdge[]; bounds: ProjectFlowPresentationRect;
}

const WIDTH = 240, HEIGHT = 176, COLUMN_GAP = 112, ROW_GAP = 88;
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const validPosition = (point: ProjectFlowPosition | undefined): point is ProjectFlowPosition => Boolean(point
  && Number.isFinite(point.x) && Number.isFinite(point.y) && Math.abs(point.x) <= 10_000_000 && Math.abs(point.y) <= 10_000_000);

/** Rank the component DAG, then spread each cycle from its most connected
 * entry. Returning dialog branches stay beside the page instead of one column. */
function ranks(count: number, edges: readonly { from: number; to: number }[]): number[] {
  const outgoing = Array.from({ length: count }, () => new Set<number>());
  for (const edge of edges) outgoing[edge.from]!.add(edge.to);
  const indexes = new Map<number, number>(), lows = new Map<number, number>(), stack: number[] = [];
  const onStack = new Set<number>(), components = new Array<number>(count);
  let next = 0, componentCount = 0;
  const visit = (node: number) => {
    indexes.set(node, next); lows.set(node, next++); stack.push(node); onStack.add(node);
    for (const to of outgoing[node]!) {
      if (!indexes.has(to)) { visit(to); lows.set(node, Math.min(lows.get(node)!, lows.get(to)!)); }
      else if (onStack.has(to)) lows.set(node, Math.min(lows.get(node)!, indexes.get(to)!));
    }
    if (lows.get(node) !== indexes.get(node)) return;
    let member: number;
    do { member = stack.pop()!; onStack.delete(member); components[member] = componentCount; } while (member !== node);
    componentCount++;
  };
  for (let node = 0; node < count; node++) if (!indexes.has(node)) visit(node);
  const parents = Array.from({ length: componentCount }, () => new Set<number>());
  for (const { from, to } of edges) if (components[from] !== components[to]) parents[components[to]!]!.add(components[from]!);
  const members = Array.from({ length: componentCount }, () => [] as number[]), offsets = new Array<number>(count).fill(0);
  components.forEach((component, node) => members[component]!.push(node));
  const spans = members.map((group, component) => {
    const degree = (node: number) => [...outgoing[node]!].filter(to => components[to] === component && to !== node).length;
    const root = [...group].sort((a, b) => degree(b) - degree(a) || a - b)[0]!, queue = [root], visited = new Set([root]);
    let span = 1;
    for (let index = 0; index < queue.length; index++) for (const to of outgoing[queue[index]!]!) {
      if (components[to] !== component || visited.has(to)) continue;
      visited.add(to); offsets[to] = offsets[queue[index]!]! + 1; span = Math.max(span, offsets[to]! + 1); queue.push(to);
    }
    return span;
  });
  const memo = new Map<number, number>();
  const rank = (component: number): number => {
    const saved = memo.get(component); if (saved !== undefined) return saved;
    let value = 0;
    for (const parent of parents[component]!) value = Math.max(value, rank(parent) + spans[parent]!);
    memo.set(component, value); return value;
  };
  return components.map((component, node) => rank(component) + offsets[node]!);
}

/** Keep related branches in a consistent row order across neighboring ranks.
 * This changes only automatic placement; authored positions remain authoritative. */
function orderedRows(layers: readonly number[], edges: readonly { from: number; to: number }[]): Map<number, number> {
  const groups = new Map<number, number[]>(), rows = new Map<number, number>();
  layers.forEach((layer, node) => {
    const group = groups.get(layer) ?? [];
    rows.set(node, group.length); group.push(node); groups.set(layer, group);
  });
  const parents = layers.map(() => new Set<number>()), children = layers.map(() => new Set<number>());
  for (const { from, to } of edges) if (layers[from]! < layers[to]!) {
    parents[to]!.add(from); children[from]!.add(to);
  }
  const ordered = [...groups.keys()].sort((a, b) => a - b);
  const sweep = (levels: readonly number[], neighbors: readonly Set<number>[]) => {
    for (const layer of levels) {
      const group = groups.get(layer)!;
      const scores = new Map(group.map(node => {
        const related = [...neighbors[node]!];
        return [node, related.length ? related.reduce((sum, other) => sum + rows.get(other)!, 0) / related.length : rows.get(node)!];
      }));
      group.sort((a, b) => scores.get(a)! - scores.get(b)! || rows.get(a)! - rows.get(b)! || a - b);
      group.forEach((node, row) => rows.set(node, row));
    }
  };
  sweep(ordered, parents); sweep([...ordered].reverse(), children);
  return rows;
}

const blocked = (a: ProjectFlowPresentationPoint, b: ProjectFlowPresentationPoint, boxes: readonly ProjectFlowPresentationRect[]) => boxes.some(box =>
  a.x === b.x ? a.x > box.x && a.x < box.x + box.width && Math.max(a.y, b.y) > box.y && Math.min(a.y, b.y) < box.y + box.height
    : a.y > box.y && a.y < box.y + box.height && Math.max(a.x, b.x) > box.x && Math.min(a.x, b.x) < box.x + box.width);

/** Manhattan visibility grid uses obstacle boundaries, rather than pixels.
 * A* visits the relevant corridors and permits flows with any number of ranks. */
function route(a: ProjectFlowPresentationPoint, b: ProjectFlowPresentationPoint, boxes: readonly ProjectFlowPresentationRect[]): ProjectFlowPresentationPoint[] | null {
  const clear = (points: ProjectFlowPresentationPoint[]) => points.slice(1).every((point, index) => !blocked(points[index]!, point, boxes));
  for (const corner of [{ x: b.x, y: a.y }, { x: a.x, y: b.y }]) if (clear([a, corner, b])) return [a, corner, b];
  const xs = [...new Set([a.x, b.x, ...boxes.flatMap(box => [box.x - 8, box.x + box.width + 8])])].sort((x, y) => x - y);
  const ys = [...new Set([a.y, b.y, ...boxes.flatMap(box => [box.y - 8, box.y + box.height + 8])])].sort((x, y) => x - y);
  const point = (key: number) => ({ x: xs[key % xs.length]!, y: ys[Math.floor(key / xs.length)]! });
  const start = ys.indexOf(a.y) * xs.length + xs.indexOf(a.x), end = ys.indexOf(b.y) * xs.length + xs.indexOf(b.x);
  const distance = new Map<number, number>([[start, 0]]), previous = new Map<number, number>();
  const heap: Array<{ key: number; cost: number; score: number }> = [];
  const push = (key: number, cost: number) => {
    const p = point(key), item = { key, cost, score: cost + Math.abs(p.x - b.x) + Math.abs(p.y - b.y) };
    heap.push(item); let index = heap.length - 1;
    while (index > 0) { const parent = Math.floor((index - 1) / 2); if (heap[parent]!.score <= item.score) break; heap[index] = heap[parent]!; index = parent; }
    heap[index] = item;
  };
  push(start, 0);
  while (heap.length) {
    const current = heap[0]!, tail = heap.pop()!;
    if (heap.length) {
      let index = 0;
      while (index * 2 + 1 < heap.length) {
        let child = index * 2 + 1;
        if (child + 1 < heap.length && heap[child + 1]!.score < heap[child]!.score) child++;
        if (tail.score <= heap[child]!.score) break;
        heap[index] = heap[child]!; index = child;
      }
      heap[index] = tail;
    }
    if (current.cost !== distance.get(current.key)) continue;
    if (current.key === end) {
      const result = [point(end)]; let key = end;
      while (key !== start) { key = previous.get(key)!; result.push(point(key)); }
      return result.reverse();
    }
    const x = current.key % xs.length, y = Math.floor(current.key / xs.length), p = point(current.key);
    for (const key of [x > 0 ? current.key - 1 : -1, x + 1 < xs.length ? current.key + 1 : -1, y > 0 ? current.key - xs.length : -1, y + 1 < ys.length ? current.key + xs.length : -1]) {
      if (key < 0) continue;
      const q = point(key), cost = current.cost + Math.abs(p.x - q.x) + Math.abs(p.y - q.y);
      if (cost >= (distance.get(key) ?? Infinity) || blocked(p, q, boxes)) continue;
      distance.set(key, cost); previous.set(key, current.key); push(key, cost);
    }
  }
  return null;
}

function ports(rect: ProjectFlowPresentationRect) {
  return [{ x: rect.x + rect.width, y: rect.y + rect.height / 2, dx: 24, dy: 0 },
    { x: rect.x, y: rect.y + rect.height / 2, dx: -24, dy: 0 },
    { x: rect.x + rect.width / 2, y: rect.y, dx: 0, dy: -24 },
    { x: rect.x + rect.width / 2, y: rect.y + rect.height, dx: 0, dy: 24 }]
    .map(({ x, y, dx, dy }) => ({ point: { x, y }, lead: { x: x + dx, y: y + dy }, dx, dy }));
}

function simplify(points: ProjectFlowPresentationPoint[]): ProjectFlowPresentationPoint[] {
  const result: ProjectFlowPresentationPoint[] = [];
  for (const point of points) {
    const prior = result[result.length - 1]; if (prior?.x === point.x && prior.y === point.y) continue;
    const before = result[result.length - 2];
    if (before && prior && (before.x === prior.x && prior.x === point.x || before.y === prior.y && prior.y === point.y)
      && (prior.x - before.x) * (point.x - prior.x) + (prior.y - before.y) * (point.y - prior.y) >= 0) result.pop();
    result.push(point);
  }
  return result;
}

export function buildProjectFlowPresentation<Node extends ProjectFlowPresentationInput>(
  nodes: readonly Node[], edges: readonly ProjectFlowEdge[], positions: Record<string, ProjectFlowPosition> = {},
  semanticSummary?: ProjectFlowSemanticSummary,
): ProjectFlowPresentationScene<Node> {
  const grouped = new Map<string, Node[]>();
  for (const node of nodes) {
    const key = JSON.stringify([node.file, node.state, node.retired === true]);
    const members = grouped.get(key) ?? []; members.push(node); grouped.set(key, members);
  }
  const displayed: ProjectFlowPresentationNode<Node>[] = [...grouped.values()].map(members => [...members].sort((a, b) => compare(a.id, b.id)))
    .sort((a, b) => compare(a[0]!.file, b[0]!.file) || compare(a[0]!.state ?? '', b[0]!.state ?? '') || Number(a[0]!.retired === true) - Number(b[0]!.retired === true))
    .map((members, index) => ({ id: `flow-state-${index}`, file: members[0]!.file, state: members[0]!.state, title: members[0]!.title,
      ...(members[0]!.retired ? { retired: true as const } : {}), members, rect: { x: 0, y: 0, width: WIDTH, height: HEIGHT } }));
  const byMember = new Map(displayed.flatMap((node, index) => node.members.map(member => [member.id, index] as const)));
  const internal = edges.flatMap(edge => { const from = byMember.get(edge.from), to = edge.to === null ? undefined : byMember.get(edge.to); return from !== undefined && to !== undefined ? [{ from, to }] : []; });
  const layers = ranks(displayed.length, internal), rowOrder = orderedRows(layers, internal), rows = new Map<number, number>(), bandRows: number[] = [], bandOffsets: number[] = [];
  for (const layer of layers) rows.set(layer, (rows.get(layer) ?? 0) + 1);
  for (const [layer, count] of rows) { const band = Math.floor(layer / 6); bandRows[band] = Math.max(bandRows[band] ?? 0, count); }
  for (let band = 0, y = 0; band < bandRows.length; band++) { bandOffsets[band] = y; y += (bandRows[band] ?? 1) * (HEIGHT + ROW_GAP); }
  displayed.forEach((node, index) => {
    const layer = layers[index]!, row = rowOrder.get(index)!;
    const band = Math.floor(layer / 6), column = band % 2 ? 5 - layer % 6 : layer % 6;
    const saved = node.members.map(member => positions[member.id]).find(validPosition);
    node.rect.x = saved?.x ?? column * (WIDTH + COLUMN_GAP); node.rect.y = saved?.y ?? (bandOffsets[band] ?? 0) + row * (HEIGHT + ROW_GAP);
  });
  const relations = new Map<string, { edge: ProjectFlowEdge; from: number; to: number | null; members: string[];
    semantic?: ProjectFlowPresentationEdge['semantic'] }>();
  // Shape/reference guards fail back to the complete canonical graph. Actual
  // source byte/digest authority is verified by the daemon before status ready.
  const semantic = semanticSummary?.status === 'ready' ? normalizeProjectFlowSemanticDocument({
    version: 1, sourceDigest: semanticSummary.sourceDigest, relations: semanticSummary.relations,
  }, { nodes, edges }) : null;
  const covered = new Set<string>(), sources = new Map(edges.map(edge => [edge.id, edge]));
  for (const relation of semantic?.relations ?? []) {
    const from = byMember.get(relation.from)!, to = byMember.get(relation.to)!;
    const key = JSON.stringify(['semantic', from, to, relation.label, relation.condition, relation.kind, relation.importance,
      relation.edgeIds.length ? null : relation.id]);
    const existing = relations.get(key);
    const sourceEdges = relation.edgeIds.map(id => sources.get(id)!);
    for (const id of relation.edgeIds) covered.add(id);
    if (existing) {
      existing.members.push(...relation.edgeIds); existing.semantic!.relations.push(relation); existing.semantic!.sourceEdges.push(...sourceEdges);
    } else relations.set(key, { edge: { id: relation.id, from: relation.from, to: relation.to, externalUrl: null,
      label: relation.label, provenance: 'inferred', kind: 'primary', count: relation.edgeIds.length || 1, trigger: null }, from, to, members: [...relation.edgeIds],
      semantic: { relations: [relation], sourceEdges } });
  }
  for (const edge of edges) {
    if (covered.has(edge.id)) continue;
    const from = byMember.get(edge.from), to = edge.to === null ? null : byMember.get(edge.to);
    if (from === undefined || to === undefined) continue;
    const key = JSON.stringify([from, to, edge.label, edge.provenance, edge.externalUrl]);
    const existing = relations.get(key);
    if (existing) existing.members.push(edge.id); else relations.set(key, { edge, from, to, members: [edge.id] });
  }
  const boxes = displayed.map(({ rect }) => rect);
  const obstacles = boxes.map(rect => ({ x: rect.x - 12, y: rect.y - 12, width: rect.width + 24, height: rect.height + 24 }));
  const presentedEdges: ProjectFlowPresentationEdge[] = [...relations].sort(([a], [b]) => compare(a, b)).map(([, value], index) => {
    const from = displayed[value.from]!, to = value.to === null ? null : displayed[value.to]!;
    const forward = to && to.rect.x > from.rect.x, self = from === to;
    const starts = ports(from.rect), ends = to ? ports(to.rect) : [];
    const firstStart = forward || self || !to || to.rect.x === from.rect.x ? 0 : 1, firstEnd = self ? 2 : forward ? 1 : 0;
    let routed: ProjectFlowPresentationPoint[] | null = null;
    for (const source of [starts[firstStart]!, ...starts.filter((_, i) => i !== firstStart)]) {
      if (blocked(source.point, source.lead, boxes)) continue;
      const destinations = to ? [ends[firstEnd]!, ...ends.filter((_, i) => i !== firstEnd)]
        : [{ point: { x: source.lead.x + source.dx * 3, y: source.lead.y + source.dy * 3 }, lead: { x: source.lead.x + source.dx * 3, y: source.lead.y + source.dy * 3 } }];
      for (const target of destinations) {
        if (self && target.point.x === source.point.x && target.point.y === source.point.y || blocked(target.lead, target.point, boxes)) continue;
        const middle = route(source.lead, target.lead, obstacles);
        if (middle) { routed = [source.point, ...middle, target.point]; break; }
      }
      if (routed) break;
    }
    // Overlapping authored pins can make every port impossible. Keep both
    // positions and the relation rather than discard those user-owned facts.
    const fallbackStart = starts[firstStart]!, fallbackEnd = ends[firstEnd] ?? { point: { x: fallbackStart.lead.x + 72, y: fallbackStart.lead.y } };
    const channel = Math.min(from.rect.y, to?.rect.y ?? from.rect.y) - 32;
    const points = simplify(routed ?? [fallbackStart.point, fallbackStart.lead, { x: fallbackStart.lead.x, y: channel }, { x: fallbackEnd.point.x, y: channel }, fallbackEnd.point]);
    let labelPoint = points[0]!, longest = -1;
    points.slice(1).forEach((point, i) => { const prior = points[i]!, length = Math.abs(point.x - prior.x) + Math.abs(point.y - prior.y); if (length > longest) { longest = length; labelPoint = { x: (point.x + prior.x) / 2, y: (point.y + prior.y) / 2 }; } });
    return { id: `flow-edge-${index}`, from: from.id, to: to?.id ?? null, externalUrl: value.edge.externalUrl,
      label: value.edge.label, provenance: value.edge.provenance, members: value.members.sort(compare), points,
      ...(value.semantic ? { semantic: { relations: value.semantic.relations.sort((a, b) => compare(a.id, b.id)),
        sourceEdges: value.semantic.sourceEdges.sort((a, b) => compare(a.id, b.id)) } } : {}),
      path: points.map((point, i) => `${i ? 'L' : 'M'} ${point.x} ${point.y}`).join(' '), labelPoint };
  });
  const points = [...displayed.flatMap(({ rect }) => [{ x: rect.x, y: rect.y }, { x: rect.x + rect.width, y: rect.y + rect.height }]), ...presentedEdges.flatMap(edge => edge.points)];
  const bounds = { x: Infinity, y: Infinity, right: -Infinity, bottom: -Infinity };
  for (const point of points) { bounds.x = Math.min(bounds.x, point.x); bounds.y = Math.min(bounds.y, point.y); bounds.right = Math.max(bounds.right, point.x); bounds.bottom = Math.max(bounds.bottom, point.y); }
  return { nodes: displayed, edges: presentedEdges, bounds: points.length ? { x: bounds.x, y: bounds.y, width: Math.max(1, bounds.right - bounds.x), height: Math.max(1, bounds.bottom - bounds.y) } : { x: 0, y: 0, width: 1, height: 1 } };
}
