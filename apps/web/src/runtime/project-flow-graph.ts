import type {
  ProjectFlowEdge, ProjectFlowEdgeKind, ProjectFlowEdgeProvenance, ProjectFlowNode, ProjectFlowPosition, ProjectFlowResponse,
} from '@open-design/contracts';
import { PROJECT_FLOW_EDGE_PROVENANCE_RANK } from '@open-design/contracts';

/** Which relation kinds the canvas draws. Site chrome, returns and outbound
 * links are opt-in: they repeat on every page and bury the main flow. */
export type FlowKindFilter = Record<ProjectFlowEdgeKind, boolean>;
export const DEFAULT_FLOW_KIND_FILTER: FlowKindFilter = { primary: true, state: true, back: false, global: false, external: false };

export const FLOW_PAGE_SIZE = { width: 240, height: 200 } as const;
export const FLOW_VARIANT_SIZE = { width: 200, height: 176 } as const;
const GROUP_HEADER = 40, GROUP_PADDING = 16, GROUP_GAP = 16;
const DEFAULT_VIEWPORT = { width: 1280, height: 960 };

export interface FlowVariant {
  /** `state ?? ''`; one variant per named state, viewports are its members. */
  key: string;
  state: string | null;
  members: ProjectFlowNode[];
  primary: ProjectFlowNode;
}
export interface FlowPage {
  file: string;
  title: string;
  retired: boolean;
  variants: FlowVariant[];
  members: ProjectFlowNode[];
  /** Default state at the default viewport when present. */
  primary: ProjectFlowNode;
}
export type FlowCanvasNode =
  | { id: string; type: 'page'; page: FlowPage; width: number; height: number }
  | { id: string; type: 'group'; page: FlowPage; width: number; height: number }
  | { id: string; type: 'variant'; page: FlowPage; variant: FlowVariant; parentId: string; offset: ProjectFlowPosition; width: number; height: number }
  | { id: string; type: 'external'; externalUrl: string; label: string; width: number; height: number };
export interface FlowCanvasEdge {
  id: string;
  source: string;
  target: string;
  kind: ProjectFlowEdgeKind;
  label: string;
  count: number;
  provenance: ProjectFlowEdgeProvenance;
  /** Every relation drawn by this line; the inspector edits them one by one. */
  relations: ProjectFlowEdge[];
  hidden: boolean;
}
export interface FlowCanvasModel {
  pages: FlowPage[];
  nodes: FlowCanvasNode[];
  edges: FlowCanvasEdge[];
  /** Relations after merges, before filtering. */
  relationCount: number;
}
export interface FlowCanvasOptions {
  kinds: FlowKindFilter;
  showHidden: boolean;
  expanded: ReadonlySet<string>;
  hiddenPages: ReadonlySet<string>;
  /** `business` draws a ready AI summary's relations in place of the edges they cover. */
  presentation: 'business' | 'original';
}

export const pageNodeId = (file: string) => `page:${file}`;
export const variantNodeId = (file: string, state: string | null) => `variant:${file}#${state ?? ''}`;
const externalNodeId = (origin: string) => `external:${origin}`;

const preferDefault = (members: ProjectFlowNode[]) => members.find(node => node.viewport.width === DEFAULT_VIEWPORT.width && node.viewport.height === DEFAULT_VIEWPORT.height) ?? members[0]!;

/** Pages are files; states and viewports are variants inside the page. */
export function flowPages(nodes: readonly ProjectFlowNode[]): FlowPage[] {
  const byFile = new Map<string, ProjectFlowNode[]>();
  for (const node of nodes) byFile.set(node.file, [...(byFile.get(node.file) ?? []), node]);
  return [...byFile.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([file, members]) => {
    const byState = new Map<string, ProjectFlowNode[]>();
    for (const member of members) byState.set(member.state ?? '', [...(byState.get(member.state ?? '') ?? []), member]);
    const variants = [...byState.entries()].sort(([a], [b]) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)))
      .map(([key, list]) => ({ key, state: key || null, members: list, primary: preferDefault(list) }));
    const primary = variants[0]!.primary;
    return { file, title: primary.title, retired: members.every(member => member.retired === true), variants, members, primary };
  });
}

export function validFlowPosition(point: ProjectFlowPosition | undefined): point is ProjectFlowPosition {
  return Boolean(point && Number.isFinite(point.x) && Number.isFinite(point.y) && Math.abs(point.x) <= 1_000_000 && Math.abs(point.y) <= 1_000_000);
}
/** A page's saved position is any of its members' (they are saved together). */
export function savedPagePosition(page: FlowPage, positions: Readonly<Record<string, ProjectFlowPosition>>): ProjectFlowPosition | null {
  for (const member of [page.primary, ...page.members]) { const point = positions[member.id]; if (validFlowPosition(point)) return point; }
  return null;
}

function groupSize(count: number) {
  return { width: GROUP_PADDING * 2 + count * FLOW_VARIANT_SIZE.width + (count - 1) * GROUP_GAP, height: GROUP_HEADER + GROUP_PADDING + FLOW_VARIANT_SIZE.height };
}

/** Business relations from a ready AI summary, in place of the edges they cover. */
function presentedRelations(data: ProjectFlowResponse, presentation: FlowCanvasOptions['presentation']): ProjectFlowEdge[] {
  const summary = data.semanticSummary;
  if (presentation !== 'business' || summary?.status !== 'ready') return data.edges;
  const covered = new Set(summary.relations.flatMap(relation => relation.edgeIds));
  const kind = (value: string): ProjectFlowEdgeKind => value === 'return' ? 'back' : value === 'state-change' ? 'state' : 'primary';
  return [
    ...data.edges.filter(edge => !covered.has(edge.id)),
    ...summary.relations.map(relation => ({
      id: relation.id, from: relation.from, to: relation.to, externalUrl: null, label: relation.label, provenance: 'inferred' as const,
      kind: kind(relation.kind), count: Math.max(1, relation.edgeIds.length), trigger: relation.condition,
      ...(relation.importance === 'auxiliary' ? { hidden: true as const } : {}),
    })),
  ];
}

export function buildFlowCanvasModel(data: ProjectFlowResponse, options: FlowCanvasOptions): FlowCanvasModel {
  const pages = flowPages(data.nodes).filter(page => !options.hiddenPages.has(page.file));
  const pageByFile = new Map(pages.map(page => [page.file, page]));
  const memberById = new Map(data.nodes.map(node => [node.id, node]));
  const nodes: FlowCanvasNode[] = [];
  for (const page of pages) {
    if (options.expanded.has(page.file) && page.variants.length > 1) {
      const id = pageNodeId(page.file);
      nodes.push({ id, type: 'group', page, ...groupSize(page.variants.length) });
      page.variants.forEach((variant, index) => nodes.push({ id: variantNodeId(page.file, variant.state), type: 'variant', page, variant, parentId: id,
        offset: { x: GROUP_PADDING + index * (FLOW_VARIANT_SIZE.width + GROUP_GAP), y: GROUP_HEADER }, ...FLOW_VARIANT_SIZE }));
    } else nodes.push({ id: pageNodeId(page.file), type: 'page', page, ...FLOW_PAGE_SIZE });
  }
  const endpoint = (id: string): string | null => {
    const member = memberById.get(id), page = member && pageByFile.get(member.file);
    if (!member || !page) return null;
    return options.expanded.has(page.file) && page.variants.length > 1 ? variantNodeId(page.file, member.state) : pageNodeId(page.file);
  };
  const relations = presentedRelations(data, options.presentation).filter(edge => !edge.mergedInto);
  const lines = new Map<string, FlowCanvasEdge>();
  const externals = new Map<string, FlowCanvasNode>();
  for (const edge of relations) {
    if (edge.hidden && !options.showHidden || !options.kinds[edge.kind]) continue;
    const source = endpoint(edge.from);
    let target: string | null = null;
    if (edge.to) target = endpoint(edge.to);
    else if (edge.externalUrl) {
      let origin: string;
      try { origin = new URL(edge.externalUrl).origin; } catch { continue; }
      target = externalNodeId(origin);
      if (!externals.has(target)) externals.set(target, { id: target, type: 'external', externalUrl: origin, label: new URL(origin).host, width: 180, height: 56 });
    }
    if (!source || !target || source === target) continue;
    const key = JSON.stringify([source, target, edge.kind]), line = lines.get(key);
    if (!line) {
      lines.set(key, { id: `line:${edge.id}`, source, target, kind: edge.kind, label: edge.label, count: edge.count, provenance: edge.provenance, relations: [edge], hidden: Boolean(edge.hidden) });
      continue;
    }
    line.relations.push(edge); line.count += edge.count; line.hidden &&= Boolean(edge.hidden);
    if (PROJECT_FLOW_EDGE_PROVENANCE_RANK[edge.provenance] > PROJECT_FLOW_EDGE_PROVENANCE_RANK[line.provenance]) { line.provenance = edge.provenance; line.label = edge.label || line.label; }
  }
  return { pages, nodes: [...nodes, ...externals.values()], edges: [...lines.values()], relationCount: relations.length };
}

/** Page depth from the entry over main-flow relations; unreachable pages sit after the deepest. */
export function flowPageDepths(data: ProjectFlowResponse, pages: readonly FlowPage[]): Map<string, number> {
  const fileOf = new Map(data.nodes.map(node => [node.id, node.file]));
  const forward = new Map<string, Set<string>>();
  for (const edge of data.edges) {
    if (edge.kind !== 'primary' || edge.hidden || edge.mergedInto || !edge.to) continue;
    const from = fileOf.get(edge.from), to = fileOf.get(edge.to);
    if (from && to && from !== to) forward.set(from, (forward.get(from) ?? new Set()).add(to));
  }
  const entry = data.entry?.file && pages.some(page => page.file === data.entry!.file) ? data.entry.file : pages[0]?.file;
  const depth = new Map<string, number>();
  if (entry) {
    depth.set(entry, 0);
    const queue = [entry];
    for (let index = 0; index < queue.length; index++) for (const next of forward.get(queue[index]!) ?? []) {
      if (!depth.has(next)) { depth.set(next, depth.get(queue[index]!)! + 1); queue.push(next); }
    }
  }
  const deepest = Math.max(0, ...depth.values());
  for (const page of pages) if (!depth.has(page.file)) depth.set(page.file, deepest + 1);
  return depth;
}
