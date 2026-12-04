import type { ProjectFlowPosition, ProjectFlowResponse } from '@open-design/contracts';
import { flowPageDepths, pageNodeId, savedPagePosition, type FlowCanvasModel } from './project-flow-graph';

type ElkNode = { id: string; width: number; height: number; x?: number; y?: number; layoutOptions?: Record<string, string> };
type ElkGraph = { id: string; layoutOptions: Record<string, string>; children: ElkNode[]; edges: Array<{ id: string; sources: string[]; targets: string[] }> };
type ElkEngine = { layout: (graph: ElkGraph) => Promise<{ children?: ElkNode[] }> };

let engine: Promise<ElkEngine> | null = null;
/** ELK is ~1.6 MB; it loads only when a Flow needs automatic placement. */
async function elk(): Promise<ElkEngine> {
  engine ??= import('elkjs/lib/elk.bundled.js').then(module => {
    const Elk = (module as unknown as { default: new () => ElkEngine }).default;
    return new Elk();
  });
  return engine;
}

const MARGIN = 32;
const overlaps = (a: ProjectFlowPosition & { width: number; height: number }, b: ProjectFlowPosition & { width: number; height: number }) =>
  a.x < b.x + b.width + MARGIN && b.x < a.x + a.width + MARGIN && a.y < b.y + b.height + MARGIN && b.y < a.y + a.height + MARGIN;

/**
 * Positions for the canvas's top-level nodes. Layered left to right, one
 * layer per depth from the entry page. Pages the user placed keep their saved
 * position unless `all` is set (the explicit "re-arrange" action); new pages
 * are placed where the layout puts them, shifted into the placed pages' frame
 * and nudged down until they overlap nothing.
 */
export async function layoutFlowCanvas(data: ProjectFlowResponse, model: FlowCanvasModel, positions: Readonly<Record<string, ProjectFlowPosition>>,
  options: { all?: boolean } = {}): Promise<Record<string, ProjectFlowPosition>> {
  const topLevel = model.nodes.filter(node => node.type !== 'variant');
  if (!topLevel.length) return {};
  const depths = flowPageDepths(data, model.pages), deepest = Math.max(0, ...depths.values());
  const parentOf = new Map(model.nodes.flatMap(node => node.type === 'variant' ? [[node.id, node.parentId] as const] : []));
  const top = (id: string) => parentOf.get(id) ?? id;
  const graph: ElkGraph = {
    id: 'flow',
    layoutOptions: {
      'elk.algorithm': 'layered', 'elk.direction': 'RIGHT', 'elk.partitioning.activate': 'true', 'elk.separateConnectedComponents': 'false',
      'elk.spacing.nodeNode': '48', 'elk.layered.spacing.nodeNodeBetweenLayers': '120',
      'elk.layered.nodePlacement.strategy': 'BRANDES_KOEPF', 'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
    },
    children: topLevel.map(node => ({ id: node.id, width: node.width, height: node.height,
      layoutOptions: { 'elk.partitioning.partition': String(node.type === 'external' ? deepest + 2 : depths.get(node.page.file) ?? deepest + 1) } })),
    edges: [...new Map(model.edges.map(edge => [JSON.stringify([top(edge.source), top(edge.target)]), edge])).values()]
      .filter(edge => top(edge.source) !== top(edge.target) && edge.kind !== 'global')
      .map(edge => ({ id: edge.id, sources: [top(edge.source)], targets: [top(edge.target)] })),
  };
  const laid = await (await elk()).layout(graph);
  const auto = new Map((laid.children ?? []).map(child => [child.id, { x: child.x ?? 0, y: child.y ?? 0 }]));
  const saved = new Map<string, ProjectFlowPosition>();
  if (!options.all) for (const node of topLevel) if (node.type !== 'external') { const point = savedPagePosition(node.page, positions); if (point) saved.set(node.id, point); }
  const anchors = [...saved].filter(([id]) => auto.has(id));
  const shift = anchors.length ? {
    x: anchors.reduce((sum, [id, point]) => sum + point.x - auto.get(id)!.x, 0) / anchors.length,
    y: anchors.reduce((sum, [id, point]) => sum + point.y - auto.get(id)!.y, 0) / anchors.length,
  } : { x: 0, y: 0 };
  const result: Record<string, ProjectFlowPosition> = {};
  const placed: Array<ProjectFlowPosition & { width: number; height: number }> = [];
  for (const node of topLevel) { const point = saved.get(node.id); if (point) { result[node.id] = point; placed.push({ ...point, width: node.width, height: node.height }); } }
  for (const node of topLevel) {
    if (result[node.id]) continue;
    const base = auto.get(node.id) ?? { x: 0, y: 0 };
    const rect = { x: Math.round(base.x + shift.x), y: Math.round(base.y + shift.y), width: node.width, height: node.height };
    for (let guard = 0; guard < 256 && placed.some(other => overlaps(rect, other)); guard++) rect.y += node.height + MARGIN;
    result[node.id] = { x: rect.x, y: rect.y }; placed.push(rect);
  }
  return result;
}

/** Saved positions for a moved page: every member shares the page's position. */
export function pagePositionsForSave(model: FlowCanvasModel, moved: Readonly<Record<string, ProjectFlowPosition>>): Record<string, ProjectFlowPosition> {
  const result: Record<string, ProjectFlowPosition> = {};
  for (const page of model.pages) {
    const point = moved[pageNodeId(page.file)];
    if (point) for (const member of page.members) result[member.id] = { x: Math.round(point.x), y: Math.round(point.y) };
  }
  return result;
}
