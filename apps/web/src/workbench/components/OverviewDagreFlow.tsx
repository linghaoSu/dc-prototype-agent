import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import '@xyflow/react/dist/base.css';
import {
  ArrowDownUp,
  ArrowLeftRight,
  Compass,
  FolderKanban,
  GitFork,
  Maximize2,
  Minimize2,
  Radar,
  Scan,
} from 'lucide-react';
import type {
  PrototypeScreen,
  RequirementItem,
  UserFlowEdge,
  UserFlowNode,
  WorkbenchLocale,
} from '../types';
import { WorkbenchDropdown } from './WorkbenchDropdown';

type LayoutDirection = 'LR' | 'TB';

type ElkNode = { id: string; width: number; height: number; x?: number; y?: number };
type ElkGraph = {
  id: string;
  layoutOptions: Record<string, string>;
  children: ElkNode[];
  edges: Array<{ id: string; sources: string[]; targets: string[] }>;
};
type ElkEngine = { layout: (graph: ElkGraph) => Promise<{ children?: ElkNode[] }> };

const NODE_WIDTH = 224;
const NODE_HEIGHT = 178;
const GROUP_PAD_X = 28;
const GROUP_PAD_TOP = 54;
const GROUP_PAD_BOTTOM = 28;
const GROUP_GAP_X = 56;
const GROUP_GAP_Y = 52;

let elkEnginePromise: Promise<ElkEngine> | null = null;
async function getElkEngine(): Promise<ElkEngine> {
  elkEnginePromise ??= import('elkjs/lib/elk.bundled.js').then((mod) => {
    const ElkCtor = (mod as unknown as { default: new () => ElkEngine }).default;
    return new ElkCtor();
  });
  return elkEnginePromise;
}

/** Filters out global sidebar/chrome links (kind === 'global' or high fan-in identical-label links). */
export function filterBusinessFlowEdges(
  edges: readonly UserFlowEdge[],
  locale: WorkbenchLocale,
  includeGlobalNav: boolean,
): { kept: UserFlowEdge[]; hiddenGlobalCount: number } {
  if (includeGlobalNav) return { kept: [...edges], hiddenGlobalCount: 0 };

  // Detect high-fan-in identical-label sidebar targets (e.g. 5+ pages all linking to monitoring.html with "服务观测")
  const fanInByTargetLabel = new Map<string, Set<string>>();
  for (const edge of edges) {
    const lbl = edge.label[locale]?.trim() ?? '';
    const key = `${edge.toScreenId}\u0000${lbl}`;
    const set = fanInByTargetLabel.get(key) ?? new Set<string>();
    set.add(edge.fromScreenId);
    fanInByTargetLabel.set(key, set);
  }

  const kept: UserFlowEdge[] = [];
  let hiddenGlobalCount = 0;
  for (const edge of edges) {
    const lbl = edge.label[locale]?.trim() ?? '';
    const key = `${edge.toScreenId}\u0000${lbl}`;
    const fanIn = fanInByTargetLabel.get(key)?.size ?? 0;
    if (edge.kind === 'global' || fanIn >= 5) {
      hiddenGlobalCount += 1;
      continue;
    }
    kept.push(edge);
  }
  return { kept, hiddenGlobalCount };
}

/** Deterministic synchronous layered DAG layout used immediately before ELK resolves. */
export function computeFallbackLayeredLayout(
  nodeIds: readonly string[],
  edges: readonly Pick<UserFlowEdge, 'fromScreenId' | 'toScreenId'>[],
  direction: LayoutDirection,
): Record<string, { x: number; y: number }> {
  const idSet = new Set(nodeIds);
  const incoming = new Map<string, Set<string>>();
  const outgoing = new Map<string, Set<string>>();
  for (const id of nodeIds) {
    incoming.set(id, new Set());
    outgoing.set(id, new Set());
  }
  for (const edge of edges) {
    if (!idSet.has(edge.fromScreenId) || !idSet.has(edge.toScreenId)) continue;
    if (edge.fromScreenId === edge.toScreenId) continue;
    outgoing.get(edge.fromScreenId)!.add(edge.toScreenId);
    incoming.get(edge.toScreenId)!.add(edge.fromScreenId);
  }

  const hasAnyEdge = edges.some(
    (e) => idSet.has(e.fromScreenId) && idSet.has(e.toScreenId) && e.fromScreenId !== e.toScreenId,
  );
  if (!hasAnyEdge) {
    const cols = Math.min(3, Math.max(1, nodeIds.length));
    const positions: Record<string, { x: number; y: number }> = {};
    nodeIds.forEach((id, idx) => {
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      positions[id] = { x: col * (NODE_WIDTH + 36) + 24, y: row * (NODE_HEIGHT + 32) + 24 };
    });
    return positions;
  }

  const layerById = new Map<string, number>();
  const roots = nodeIds.filter((id) => (incoming.get(id)?.size ?? 0) === 0);
  const queue: string[] = roots.length > 0 ? [...roots] : nodeIds.slice(0, 1);
  for (const r of queue) layerById.set(r, 0);

  let cursor = 0;
  while (cursor < queue.length) {
    const current = queue[cursor++]!;
    const currentLayer = layerById.get(current) ?? 0;
    for (const next of outgoing.get(current) ?? []) {
      if (!layerById.has(next)) {
        layerById.set(next, currentLayer + 1);
        queue.push(next);
      }
    }
  }

  let maxLayer = 0;
  for (const l of layerById.values()) if (l > maxLayer) maxLayer = l;
  let orphanIdx = 0;
  for (const id of nodeIds) {
    if (!layerById.has(id)) {
      layerById.set(id, maxLayer + 1 + Math.floor(orphanIdx / 3));
      orphanIdx += 1;
    }
  }

  const columns = new Map<number, string[]>();
  for (const id of nodeIds) {
    const layer = layerById.get(id) ?? 0;
    const bucket = columns.get(layer) ?? [];
    bucket.push(id);
    columns.set(layer, bucket);
  }

  const positions: Record<string, { x: number; y: number }> = {};
  const gapX = direction === 'LR' ? NODE_WIDTH + 88 : NODE_WIDTH + 40;
  const gapY = direction === 'LR' ? NODE_HEIGHT + 36 : NODE_HEIGHT + 76;

  const sortedLayers = [...columns.keys()].sort((a, b) => a - b);
  for (const layer of sortedLayers) {
    const bucket = columns.get(layer) ?? [];
    bucket.forEach((id, idx) => {
      positions[id] =
        direction === 'LR'
          ? { x: layer * gapX + 24, y: idx * gapY + 24 }
          : { x: idx * gapX + 24, y: layer * gapY + 24 };
    });
  }
  return positions;
}

export interface ReqGroupBox {
  id: string;
  reqId: string | null;
  title: string;
  count: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Clusters nodes by requirement, runs layered DAG layout inside each group, and arranges groups in a readable grid. */
export function computeGroupedDagreLayout(
  groups: readonly { key: string; reqId: string | null; title: string; nodeIds: string[] }[],
  edges: readonly Pick<UserFlowEdge, 'fromScreenId' | 'toScreenId'>[],
  direction: LayoutDirection,
): { positions: Record<string, { x: number; y: number }>; boxes: ReqGroupBox[] } {
  const positions: Record<string, { x: number; y: number }> = {};
  const boxes: ReqGroupBox[] = [];

  // Compute local layout for each group using ONLY intra-group edges
  const laidGroups = groups.map((group) => {
    const idSet = new Set(group.nodeIds);
    const intraEdges = edges.filter(
      (e) => idSet.has(e.fromScreenId) && idSet.has(e.toScreenId) && e.fromScreenId !== e.toScreenId,
    );
    const localPos = computeFallbackLayeredLayout(group.nodeIds, intraEdges, direction);
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const id of group.nodeIds) {
      const p = localPos[id] ?? { x: 0, y: 0 };
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x + NODE_WIDTH > maxX) maxX = p.x + NODE_WIDTH;
      if (p.y + NODE_HEIGHT > maxY) maxY = p.y + NODE_HEIGHT;
    }
    if (!Number.isFinite(minX)) {
      minX = 0;
      minY = 0;
      maxX = NODE_WIDTH;
      maxY = NODE_HEIGHT;
    }
    const width = Math.max(NODE_WIDTH + GROUP_PAD_X * 2, maxX - minX + GROUP_PAD_X * 2);
    const height = Math.max(
      NODE_HEIGHT + GROUP_PAD_TOP + GROUP_PAD_BOTTOM,
      maxY - minY + GROUP_PAD_TOP + GROUP_PAD_BOTTOM,
    );
    return { group, localPos, minX, minY, width, height };
  });

  // Place groups in a clean 2-column grid (sorted by size desc or original requirement order)
  const cols = laidGroups.length <= 2 ? laidGroups.length : 2;
  const colHeights = new Array<number>(cols).fill(24);
  const colWidths = new Array<number>(cols).fill(0);

  // First pass: assign each group to the shortest column to compute column widths
  const assignment: Array<{ col: number; item: (typeof laidGroups)[number] }> = [];
  for (const item of laidGroups) {
    let bestCol = 0;
    for (let c = 1; c < cols; c++) {
      if (colHeights[c]! < colHeights[bestCol]!) bestCol = c;
    }
    assignment.push({ col: bestCol, item });
    colHeights[bestCol] = colHeights[bestCol]! + item.height + GROUP_GAP_Y;
    if (item.width > colWidths[bestCol]!) colWidths[bestCol] = item.width;
  }

  // Second pass: compute absolute X/Y for each group and its nodes
  const colOffsetX: number[] = [];
  let runX = 24;
  for (let c = 0; c < cols; c++) {
    colOffsetX.push(runX);
    runX += (colWidths[c] ?? 0) + GROUP_GAP_X;
  }
  const cursorY = new Array<number>(cols).fill(24);

  for (const { col, item } of assignment) {
    const gx = colOffsetX[col]!;
    const gy = cursorY[col]!;
    cursorY[col] = gy + item.height + GROUP_GAP_Y;

    boxes.push({
      id: `req-group-${item.group.key}`,
      reqId: item.group.reqId,
      title: item.group.title,
      count: item.group.nodeIds.length,
      x: gx,
      y: gy,
      width: item.width,
      height: item.height,
    });

    for (const id of item.group.nodeIds) {
      const lp = item.localPos[id] ?? { x: 0, y: 0 };
      positions[id] = {
        x: Math.round(gx + GROUP_PAD_X + (lp.x - item.minX)),
        y: Math.round(gy + GROUP_PAD_TOP + (lp.y - item.minY)),
      };
    }
  }

  return { positions, boxes };
}

async function computeElkDagreLayout(
  nodeIds: readonly string[],
  edges: readonly Pick<UserFlowEdge, 'id' | 'fromScreenId' | 'toScreenId'>[],
  direction: LayoutDirection,
): Promise<Record<string, { x: number; y: number }>> {
  const idSet = new Set(nodeIds);
  const validEdges = edges.filter(
    (e) => idSet.has(e.fromScreenId) && idSet.has(e.toScreenId) && e.fromScreenId !== e.toScreenId,
  );
  if (validEdges.length === 0) {
    return computeFallbackLayeredLayout(nodeIds, edges, direction);
  }
  const uniqueEdges = [
    ...new Map(validEdges.map((e) => [`${e.fromScreenId}->${e.toScreenId}`, e])).values(),
  ];
  const graph: ElkGraph = {
    id: 'overview-dagre-flow',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': direction === 'LR' ? 'RIGHT' : 'DOWN',
      'elk.spacing.nodeNode': '44',
      'elk.layered.spacing.nodeNodeBetweenLayers': '104',
      'elk.layered.nodePlacement.strategy': 'BRANDES_KOEPF',
      'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
    },
    children: nodeIds.map((id) => ({ id, width: NODE_WIDTH, height: NODE_HEIGHT })),
    edges: uniqueEdges.map((e) => ({ id: e.id, sources: [e.fromScreenId], targets: [e.toScreenId] })),
  };
  const laid = await (await getElkEngine()).layout(graph);
  const out: Record<string, { x: number; y: number }> = {};
  for (const child of laid.children ?? []) {
    out[child.id] = { x: Math.round(child.x ?? 0), y: Math.round(child.y ?? 0) };
  }
  return out;
}

interface FlowPageNodeData extends Record<string, unknown> {
  screenId: string;
  title: string;
  filename: string;
  thumbnailUrl: string | null;
  reqLabel: string | null;
  incomingCount: number;
  outgoingCount: number;
  isSelected: boolean;
  isUpstream: boolean;
  isDownstream: boolean;
  isEntry: boolean;
  direction: LayoutDirection;
  isZh: boolean;
}

interface ReqGroupNodeData extends Record<string, unknown> {
  title: string;
  count: number;
  width: number;
  height: number;
  isZh: boolean;
}

type FlowPageRfNode = Node<FlowPageNodeData, 'flowPage'>;
type ReqGroupRfNode = Node<ReqGroupNodeData, 'reqGroup'>;
type OverviewRfNode = FlowPageRfNode | ReqGroupRfNode;

function CachedThumbImg({
  src,
  alt,
  placeholder,
}: {
  src: string;
  alt: string;
  placeholder: string;
}) {
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [status, setStatus] = useState<'loading' | 'loaded' | 'error'>('loading');

  useEffect(() => {
    const img = imgRef.current;
    if (img && img.complete && img.naturalWidth > 0) {
      setStatus('loaded');
    } else {
      setStatus('loading');
    }
  }, [src]);

  return (
    <div className="wb-dagre-node-thumb">
      {status !== 'error' ? (
        <img
          ref={imgRef}
          className={`wb-dagre-node-thumb-img${status === 'loaded' ? ' is-loaded' : ''}`}
          src={src}
          alt={alt}
          decoding="async"
          onLoad={() => setStatus('loaded')}
          onError={() => setStatus('error')}
        />
      ) : null}
      {status !== 'loaded' ? (
        <span className="wb-dagre-node-thumb-placeholder">{placeholder}</span>
      ) : null}
    </div>
  );
}

function ReqGroupNodeCard({ data }: NodeProps<ReqGroupRfNode>) {
  return (
    <div
      className="wb-dagre-group-box"
      style={{ width: data.width, height: data.height }}
      aria-label={data.title}
    >
      <div className="wb-dagre-group-head">
        <strong>{data.title}</strong>
        <span className="wb-badge">
          {data.isZh ? `${data.count} 页` : `${data.count} pages`}
        </span>
      </div>
    </div>
  );
}

function FlowPageNodeCard({ data }: NodeProps<FlowPageRfNode>) {
  const targetPos = data.direction === 'LR' ? Position.Left : Position.Top;
  const sourcePos = data.direction === 'LR' ? Position.Right : Position.Bottom;
  const stateClass = [
    'wb-dagre-node',
    data.isSelected ? 'is-selected' : '',
    data.isUpstream ? 'is-upstream' : '',
    data.isDownstream ? 'is-downstream' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div className={stateClass} data-testid={`wb-dagre-node-${data.screenId}`}>
      <Handle type="target" position={targetPos} className="wb-dagre-handle" />
      <div className="wb-dagre-node-preview-wrap">
        {data.isEntry ? (
          <span className="wb-dagre-entry-tag">{data.isZh ? '入口页' : 'Entry'}</span>
        ) : null}
        {data.thumbnailUrl ? (
          <CachedThumbImg
            src={data.thumbnailUrl}
            alt={data.title}
            placeholder={data.isZh ? '生成预览图…' : 'Rendering…'}
          />
        ) : (
          <div className="wb-dagre-node-thumb">
            <span className="wb-dagre-node-thumb-placeholder">{data.filename}</span>
          </div>
        )}
      </div>
      <div className="wb-dagre-node-body">
        <div className="wb-dagre-node-title-row">
          <strong className="wb-dagre-node-title" title={data.title}>
            {data.title}
          </strong>
          <span className={`wb-badge ${data.reqLabel ? 'is-brand' : ''}`}>
            {data.reqLabel ?? (data.isZh ? '未关联' : 'Unlinked')}
          </span>
        </div>
        <div className="wb-dagre-node-meta">
          <span className="wb-mono wb-muted" title={data.filename}>
            {data.filename}
          </span>
          <span className="wb-muted">
            {`← ${data.incomingCount} · → ${data.outgoingCount}`}
          </span>
        </div>
      </div>
      <Handle type="source" position={sourcePos} className="wb-dagre-handle" />
    </div>
  );
}

const NODE_TYPES = { flowPage: FlowPageNodeCard, reqGroup: ReqGroupNodeCard };

export interface OverviewDagreFlowProps {
  locale: WorkbenchLocale;
  visibleNodes: readonly UserFlowNode[];
  allEdges: readonly UserFlowEdge[];
  flowNodesMap: ReadonlyMap<string, UserFlowNode>;
  screensById: ReadonlyMap<string, PrototypeScreen>;
  requirements: readonly RequirementItem[];
  reqById: ReadonlyMap<string, RequirementItem>;
  selectedScreenId: string | null;
  onSelectScreen: (screenId: string) => void;
  resolvedReqIdForNode: (node: UserFlowNode) => string | null;
  thumbnailUrlFor: (screenId: string) => string | null;
  aligningScreenKey: string | null;
  onBindRequirement?: (screenId: string, reqId: string) => Promise<void>;
  onOpenPrototype: (reqId: string | null, screenId: string) => void;
  onObserveFlow?: () => Promise<void>;
  observingFlow?: boolean;
}

function DagreCanvasInner({
  locale,
  visibleNodes,
  allEdges,
  flowNodesMap,
  screensById,
  requirements,
  reqById,
  selectedScreenId,
  onSelectScreen,
  resolvedReqIdForNode,
  thumbnailUrlFor,
  aligningScreenKey,
  onBindRequirement,
  onOpenPrototype,
  onObserveFlow,
  observingFlow = false,
}: OverviewDagreFlowProps) {
  const isZh = locale === 'zh';
  const { fitView } = useReactFlow();
  const [direction, setDirection] = useState<LayoutDirection>('LR');
  const [fullscreen, setFullscreen] = useState(false);
  const [groupByReq, setGroupByReq] = useState(true);
  const [showCrossGroupEdges, setShowCrossGroupEdges] = useState(false);
  const [showGlobalNav, setShowGlobalNav] = useState(false);

  const visibleIds = useMemo(() => visibleNodes.map((n) => n.screenId), [visibleNodes]);
  const visibleIdSet = useMemo(() => new Set(visibleIds), [visibleIds]);

  const { kept: businessEdges, hiddenGlobalCount } = useMemo(
    () => filterBusinessFlowEdges(allEdges, locale, showGlobalNav),
    [allEdges, locale, showGlobalNav],
  );

  // Deduplicate parallel edges between the same (fromScreenId -> toScreenId) pair
  const mergedBusinessEdges = useMemo(() => {
    const raw = businessEdges.filter(
      (e) =>
        visibleIdSet.has(e.fromScreenId) &&
        visibleIdSet.has(e.toScreenId) &&
        e.fromScreenId !== e.toScreenId,
    );
    const grouped = new Map<string, { base: UserFlowEdge; labels: string[]; count: number }>();
    for (const edge of raw) {
      const key = `${edge.fromScreenId}->${edge.toScreenId}`;
      const existing = grouped.get(key);
      const lbl = edge.label[locale]?.trim() ?? '';
      if (!existing) {
        grouped.set(key, { base: edge, labels: lbl ? [lbl] : [], count: 1 });
      } else {
        existing.count += 1;
        if (lbl && !existing.labels.includes(lbl) && existing.labels.length < 2) {
          existing.labels.push(lbl);
        }
      }
    }
    return [...grouped.values()].map(({ base, labels, count }) => {
      const merged =
        count > 2 && labels.length > 0
          ? isZh
            ? `${labels[0]} 等 ${count} 处`
            : `${labels[0]} (+${count - 1})`
          : labels.join(' / ');
      return {
        ...base,
        label: merged ? { zh: merged, en: merged } : base.label,
      };
    });
  }, [businessEdges, visibleIdSet, locale, isZh]);

  const reqKeyByScreenId = useMemo(() => {
    const map = new Map<string, string>();
    for (const node of visibleNodes) {
      map.set(node.screenId, resolvedReqIdForNode(node) ?? '__unbound__');
    }
    return map;
  }, [visibleNodes, resolvedReqIdForNode]);

  const requirementGroups = useMemo(() => {
    const buckets = new Map<string, string[]>();
    for (const node of visibleNodes) {
      const key = reqKeyByScreenId.get(node.screenId) ?? '__unbound__';
      const list = buckets.get(key) ?? [];
      list.push(node.screenId);
      buckets.set(key, list);
    }
    const ordered: Array<{ key: string; reqId: string | null; title: string; nodeIds: string[] }> = [];
    for (const req of requirements) {
      const list = buckets.get(req.id);
      if (list && list.length > 0) {
        ordered.push({ key: req.id, reqId: req.id, title: req.title[locale], nodeIds: list });
        buckets.delete(req.id);
      }
    }
    for (const [key, list] of buckets.entries()) {
      const req = reqById.get(key);
      ordered.push({
        key,
        reqId: req ? req.id : null,
        title: req ? req.title[locale] : isZh ? '未关联需求' : 'Unlinked Pages',
        nodeIds: list,
      });
    }
    return ordered;
  }, [visibleNodes, reqKeyByScreenId, requirements, reqById, locale, isZh]);

  const useGroupedLayout = groupByReq && requirementGroups.length > 1;

  const groupedLayout = useMemo(
    () =>
      useGroupedLayout
        ? computeGroupedDagreLayout(requirementGroups, mergedBusinessEdges, direction)
        : null,
    [useGroupedLayout, requirementGroups, mergedBusinessEdges, direction],
  );

  const fallbackPositions = useMemo(
    () => computeFallbackLayeredLayout(visibleIds, mergedBusinessEdges, direction),
    [visibleIds, mergedBusinessEdges, direction],
  );
  const [elkPositions, setElkPositions] = useState<Record<string, { x: number; y: number }> | null>(null);

  useEffect(() => {
    if (useGroupedLayout) {
      setElkPositions(null);
      window.requestAnimationFrame(() => {
        void fitView({ padding: 0.12, duration: 180 });
      });
      return;
    }
    let cancelled = false;
    setElkPositions(null);
    void computeElkDagreLayout(visibleIds, mergedBusinessEdges, direction).then(
      (pos) => {
        if (!cancelled) {
          setElkPositions(pos);
          window.requestAnimationFrame(() => {
            void fitView({ padding: 0.16, duration: 180 });
          });
        }
      },
      () => {
        // Fallback layered layout is already displayed
      },
    );
    return () => {
      cancelled = true;
    };
  }, [useGroupedLayout, visibleIds, mergedBusinessEdges, direction, fitView]);

  useEffect(() => {
    if (!fullscreen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setFullscreen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    const timer = window.setTimeout(() => {
      void fitView({ padding: 0.12, duration: 180 });
    }, 60);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.clearTimeout(timer);
    };
  }, [fullscreen, fitView]);

  const activeNode = useMemo(
    () => visibleNodes.find((n) => n.screenId === selectedScreenId) ?? visibleNodes[0] ?? null,
    [visibleNodes, selectedScreenId],
  );
  const activeScreenId = activeNode?.screenId ?? null;

  // When grouped, show intra-group edges by default, plus direct cross-group edges of the selected node
  const displayedEdges = useMemo(() => {
    if (!useGroupedLayout || showCrossGroupEdges) return mergedBusinessEdges;
    return mergedBusinessEdges.filter((edge) => {
      const sameGroup = reqKeyByScreenId.get(edge.fromScreenId) === reqKeyByScreenId.get(edge.toScreenId);
      const touchesActive = edge.fromScreenId === activeScreenId || edge.toScreenId === activeScreenId;
      return sameGroup || touchesActive;
    });
  }, [useGroupedLayout, showCrossGroupEdges, mergedBusinessEdges, reqKeyByScreenId, activeScreenId]);

  const crossGroupHiddenCount = useMemo(() => {
    if (!useGroupedLayout || showCrossGroupEdges) return 0;
    return mergedBusinessEdges.filter(
      (e) => reqKeyByScreenId.get(e.fromScreenId) !== reqKeyByScreenId.get(e.toScreenId),
    ).length;
  }, [useGroupedLayout, showCrossGroupEdges, mergedBusinessEdges, reqKeyByScreenId]);

  const incomingSet = useMemo(
    () => new Set(mergedBusinessEdges.filter((e) => e.toScreenId === activeScreenId).map((e) => e.fromScreenId)),
    [mergedBusinessEdges, activeScreenId],
  );
  const outgoingSet = useMemo(
    () => new Set(mergedBusinessEdges.filter((e) => e.fromScreenId === activeScreenId).map((e) => e.toScreenId)),
    [mergedBusinessEdges, activeScreenId],
  );

  const positions = groupedLayout?.positions ?? elkPositions ?? fallbackPositions;

  const rfNodes = useMemo<OverviewRfNode[]>(() => {
    const groupNodes: ReqGroupRfNode[] = (groupedLayout?.boxes ?? []).map((box) => ({
      id: box.id,
      type: 'reqGroup',
      position: { x: box.x, y: box.y },
      selectable: false,
      draggable: false,
      focusable: false,
      zIndex: -1,
      data: {
        title: box.title,
        count: box.count,
        width: box.width,
        height: box.height,
        isZh,
      },
    }));

    const pageNodes: FlowPageRfNode[] = visibleNodes.map((node) => {
      const screen = screensById.get(node.screenId);
      const screenName = screen?.name[locale];
      const filename = node.screenId.split('/').at(-1) ?? node.screenId;
      const title =
        node.title[locale] !== node.screenId
          ? node.title[locale]
          : screenName && screenName !== node.screenId
            ? screenName
            : filename;
      const boundReqId = resolvedReqIdForNode(node);
      const boundReq = boundReqId ? reqById.get(boundReqId) : null;
      const incomingCount = mergedBusinessEdges.filter((e) => e.toScreenId === node.screenId).length;
      const outgoingCount = mergedBusinessEdges.filter((e) => e.fromScreenId === node.screenId).length;
      const pos = positions[node.screenId] ?? { x: 0, y: 0 };
      return {
        id: node.screenId,
        type: 'flowPage',
        position: pos,
        zIndex: 2,
        data: {
          screenId: node.screenId,
          title,
          filename,
          thumbnailUrl: thumbnailUrlFor(node.screenId),
          reqLabel: boundReq ? boundReq.title[locale] : null,
          incomingCount,
          outgoingCount,
          isSelected: activeScreenId === node.screenId,
          isUpstream: incomingSet.has(node.screenId),
          isDownstream: outgoingSet.has(node.screenId),
          isEntry: incomingCount === 0 && mergedBusinessEdges.length > 0,
          direction,
          isZh,
        },
      };
    });

    return [...groupNodes, ...pageNodes];
  }, [
    groupedLayout,
    visibleNodes,
    screensById,
    locale,
    resolvedReqIdForNode,
    reqById,
    mergedBusinessEdges,
    positions,
    thumbnailUrlFor,
    activeScreenId,
    incomingSet,
    outgoingSet,
    direction,
    isZh,
  ]);

  const rfEdges = useMemo<Edge[]>(
    () =>
      displayedEdges.map((edge) => {
        const isIncoming = edge.toScreenId === activeScreenId;
        const isOutgoing = edge.fromScreenId === activeScreenId;
        const highlighted = isIncoming || isOutgoing;
        const isCrossGroup =
          useGroupedLayout &&
          reqKeyByScreenId.get(edge.fromScreenId) !== reqKeyByScreenId.get(edge.toScreenId);
        const strokeColor = isIncoming
          ? 'var(--accent)'
          : isOutgoing
            ? 'var(--brand-ink)'
            : 'var(--border-strong)';
        return {
          id: edge.id,
          source: edge.fromScreenId,
          target: edge.toScreenId,
          type: 'smoothstep',
          animated: highlighted,
          ...(highlighted && edge.label[locale] ? { label: edge.label[locale] } : {}),
          labelStyle: { fontSize: 11, fontWeight: 600, fill: strokeColor },
          labelBgStyle: { fill: 'var(--bg)', fillOpacity: 0.94 },
          style: {
            stroke: strokeColor,
            strokeWidth: highlighted ? 2.2 : 1.4,
            ...(isCrossGroup ? { strokeDasharray: '5 4' } : {}),
          },
          markerEnd: {
            type: MarkerType.ArrowClosed,
            color: strokeColor,
            width: 16,
            height: 16,
          },
        };
      }),
    [displayedEdges, activeScreenId, useGroupedLayout, reqKeyByScreenId, locale],
  );

  const handleFit = useCallback(() => {
    void fitView({ padding: 0.14, duration: 200 });
  }, [fitView]);

  const activeIncoming = useMemo(
    () => (activeNode ? mergedBusinessEdges.filter((e) => e.toScreenId === activeNode.screenId) : []),
    [mergedBusinessEdges, activeNode],
  );
  const activeOutgoing = useMemo(
    () => (activeNode ? mergedBusinessEdges.filter((e) => e.fromScreenId === activeNode.screenId) : []),
    [mergedBusinessEdges, activeNode],
  );
  const activeThumb = activeNode ? thumbnailUrlFor(activeNode.screenId) : null;
  const activeBoundReqId = activeNode ? resolvedReqIdForNode(activeNode) : null;

  return (
    <div className={`wb-flow-stage${fullscreen ? ' is-fullscreen' : ''}`} data-testid="wb-dagre-flow-stage">
      <div className="wb-dagre-canvas-wrap">
        <div className="wb-dagre-toolbar">
          <button
            type="button"
            className={`wb-btn wb-btn-sm ${direction === 'LR' ? 'wb-btn-primary' : ''}`}
            onClick={() => setDirection('LR')}
          >
            <ArrowLeftRight size={13} />
            {isZh ? '左右 (LR)' : 'LR'}
          </button>
          <button
            type="button"
            className={`wb-btn wb-btn-sm ${direction === 'TB' ? 'wb-btn-primary' : ''}`}
            onClick={() => setDirection('TB')}
          >
            <ArrowDownUp size={13} />
            {isZh ? '上下 (TB)' : 'TB'}
          </button>
          {requirementGroups.length > 1 ? (
            <button
              type="button"
              className={`wb-btn wb-btn-sm ${groupByReq ? 'wb-btn-primary' : ''}`}
              aria-pressed={groupByReq}
              onClick={() => setGroupByReq((prev) => !prev)}
            >
              <FolderKanban size={13} />
              {isZh ? '按需求分组' : 'Group by Req'}
            </button>
          ) : null}
          {useGroupedLayout ? (
            <button
              type="button"
              className={`wb-btn wb-btn-sm ${showCrossGroupEdges ? 'wb-btn-primary' : ''}`}
              aria-pressed={showCrossGroupEdges}
              onClick={() => setShowCrossGroupEdges((prev) => !prev)}
            >
              <GitFork size={13} />
              {showCrossGroupEdges
                ? isZh
                  ? '显示跨需求连线'
                  : 'Cross-req links'
                : isZh
                  ? `仅组内连线${crossGroupHiddenCount > 0 ? ` (${crossGroupHiddenCount} 跨组)` : ''}`
                  : `Intra-group only`}
            </button>
          ) : null}
          {hiddenGlobalCount > 0 || showGlobalNav ? (
            <button
              type="button"
              className={`wb-btn wb-btn-sm ${showGlobalNav ? 'wb-btn-primary' : ''}`}
              aria-pressed={showGlobalNav}
              onClick={() => setShowGlobalNav((prev) => !prev)}
            >
              <Compass size={13} />
              {showGlobalNav
                ? isZh
                  ? '隐藏侧栏导航'
                  : 'Hide Global Nav'
                : isZh
                  ? `显示侧栏导航 (${hiddenGlobalCount})`
                  : `Show Global Nav (${hiddenGlobalCount})`}
            </button>
          ) : null}
          <button type="button" className="wb-btn wb-btn-sm" onClick={handleFit}>
            <Scan size={13} />
            {isZh ? '适应画布' : 'Fit'}
          </button>
          {onObserveFlow ? (
            <button
              type="button"
              className="wb-btn wb-btn-sm"
              disabled={observingFlow}
              onClick={() => void onObserveFlow()}
            >
              <Radar size={13} />
              {observingFlow
                ? isZh
                  ? '正在探测流转…'
                  : 'Observing…'
                : isZh
                  ? '探测页面流转'
                  : 'Observe Flow'}
            </button>
          ) : null}
          <button
            type="button"
            className={`wb-btn wb-btn-sm ${fullscreen ? 'wb-btn-primary' : ''}`}
            onClick={() => setFullscreen((prev) => !prev)}
          >
            {fullscreen ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
            {fullscreen ? (isZh ? '退出全屏 (Esc)' : 'Exit') : isZh ? '全屏查看' : 'Fullscreen'}
          </button>
        </div>

        <ReactFlow
          nodes={rfNodes}
          edges={rfEdges}
          nodeTypes={NODE_TYPES}
          fitView
          fitViewOptions={{ padding: 0.12 }}
          minZoom={0.18}
          maxZoom={1.8}
          nodesDraggable
          nodesConnectable={false}
          onNodeClick={(_event, node) => {
            if (node.type === 'flowPage') onSelectScreen(node.id);
          }}
          proOptions={{ hideAttribution: true }}
        >
          <Background gap={20} size={1} />
          <Controls showInteractive={false} />
          <MiniMap pannable zoomable />
        </ReactFlow>
      </div>

      {activeNode ? (
        <aside className="wb-flow-inspector">
          <div className="wb-flow-ins-head">
            <strong>{activeNode.title[locale]}</strong>
            <button
              type="button"
              className="wb-btn wb-btn-sm wb-btn-primary"
              onClick={() => onOpenPrototype(activeBoundReqId ?? activeNode.reqId, activeNode.screenId)}
            >
              {isZh ? '打开原型' : 'Open'}
            </button>
          </div>
          {activeThumb ? (
            <button
              type="button"
              className="wb-dagre-ins-thumb-btn"
              aria-label={isZh ? `预览 ${activeNode.title[locale]}` : `Preview ${activeNode.title[locale]}`}
              onClick={() => onOpenPrototype(activeBoundReqId ?? activeNode.reqId, activeNode.screenId)}
            >
              <CachedThumbImg
                src={activeThumb}
                alt={activeNode.title[locale]}
                placeholder={isZh ? '生成预览图…' : 'Rendering preview…'}
              />
            </button>
          ) : null}
          {onBindRequirement && requirements.length > 0 ? (
            <div className="wb-flow-ins-section">
              <span className="wb-field-label">{isZh ? '关联到需求文档' : 'Link to Requirement'}</span>
              <WorkbenchDropdown
                ariaLabel={isZh ? '关联需求文档' : 'Link requirement'}
                size="sm"
                value={activeBoundReqId ?? ''}
                disabled={aligningScreenKey === activeNode.screenId}
                options={[
                  { value: '', label: isZh ? '— 选择要关联的需求 —' : '— Select requirement —' },
                  ...requirements.map((r) => ({ value: r.id, label: r.title[locale] })),
                ]}
                onChange={(val) => {
                  if (val) void onBindRequirement(activeNode.screenId, val);
                }}
              />
            </div>
          ) : null}
          <div className="wb-flow-ins-section">
            <span className="wb-field-label">
              {isZh ? `从哪一步过来的（上游业务入口 · ${activeIncoming.length}）` : `Incoming (${activeIncoming.length})`}
            </span>
            {activeIncoming.length === 0 ? (
              <span className="wb-muted wb-dagre-empty-hint">
                {hiddenGlobalCount > 0 && !showGlobalNav
                  ? isZh
                    ? '无业务上游跳转（已自动过滤全局侧栏导航）'
                    : 'No business upstream links (global sidebar nav hidden)'
                  : isZh
                    ? '暂无上游跳转记录（入口页或静态导入页）'
                    : 'No upstream transitions'}
              </span>
            ) : (
              <ul className="wb-userflow-edges">
                {activeIncoming.map((edge) => {
                  const src = flowNodesMap.get(edge.fromScreenId);
                  return (
                    <li key={edge.id}>
                      <button
                        type="button"
                        className="wb-btn-ghost wb-userflow-open"
                        onClick={() => onSelectScreen(edge.fromScreenId)}
                      >
                        ← {src?.title[locale] ?? edge.fromScreenId}
                      </button>
                      {edge.label[locale] ? <span className="wb-muted"> ({edge.label[locale]})</span> : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
          <div className="wb-flow-ins-section">
            <span className="wb-field-label">
              {isZh ? `可以跳去哪一步（下游业务去向 · ${activeOutgoing.length}）` : `Outgoing (${activeOutgoing.length})`}
            </span>
            {activeOutgoing.length === 0 ? (
              <span className="wb-muted wb-dagre-empty-hint">
                {isZh ? '暂无下游业务跳转' : 'No outgoing transitions'}
              </span>
            ) : (
              <ul className="wb-userflow-edges">
                {activeOutgoing.map((edge) => {
                  const dst = flowNodesMap.get(edge.toScreenId);
                  return (
                    <li key={edge.id}>
                      <button
                        type="button"
                        className="wb-btn-ghost wb-userflow-open"
                        onClick={() => onSelectScreen(edge.toScreenId)}
                      >
                        → {dst?.title[locale] ?? edge.toScreenId}
                      </button>
                      {edge.label[locale] ? <span className="wb-muted"> ({edge.label[locale]})</span> : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </aside>
      ) : null}
    </div>
  );
}

export function OverviewDagreFlow(props: OverviewDagreFlowProps) {
  return (
    <ReactFlowProvider>
      <DagreCanvasInner {...props} />
    </ReactFlowProvider>
  );
}
