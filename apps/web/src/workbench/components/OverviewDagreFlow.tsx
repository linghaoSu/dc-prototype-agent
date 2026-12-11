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

let elkEnginePromise: Promise<ElkEngine> | null = null;
async function getElkEngine(): Promise<ElkEngine> {
  elkEnginePromise ??= import('elkjs/lib/elk.bundled.js').then((mod) => {
    const ElkCtor = (mod as unknown as { default: new () => ElkEngine }).default;
    return new ElkCtor();
  });
  return elkEnginePromise;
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

  // Place disconnected or cyclic remaining nodes on compact rows
  let maxLayer = 0;
  for (const l of layerById.values()) if (l > maxLayer) maxLayer = l;
  let orphanIdx = 0;
  for (const id of nodeIds) {
    if (!layerById.has(id)) {
      layerById.set(id, maxLayer + 1 + Math.floor(orphanIdx / 4));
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
  const gapX = direction === 'LR' ? NODE_WIDTH + 96 : NODE_WIDTH + 48;
  const gapY = direction === 'LR' ? NODE_HEIGHT + 40 : NODE_HEIGHT + 84;

  // When there are 0 edges, arrange in a neat 4-column grid instead of a single tall strip
  const hasAnyEdge = edges.some((e) => idSet.has(e.fromScreenId) && idSet.has(e.toScreenId) && e.fromScreenId !== e.toScreenId);
  if (!hasAnyEdge) {
    const cols = Math.min(4, Math.max(1, nodeIds.length));
    nodeIds.forEach((id, idx) => {
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      positions[id] = { x: col * (NODE_WIDTH + 44) + 24, y: row * (NODE_HEIGHT + 36) + 24 };
    });
    return positions;
  }

  const sortedLayers = [...columns.keys()].sort((a, b) => a - b);
  for (const layer of sortedLayers) {
    const bucket = columns.get(layer) ?? [];
    bucket.forEach((id, idx) => {
      positions[id] = direction === 'LR'
        ? { x: layer * gapX + 24, y: idx * gapY + 24 }
        : { x: idx * gapX + 24, y: layer * gapY + 24 };
    });
  }
  return positions;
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
  const uniqueEdges = [...new Map(validEdges.map((e) => [`${e.fromScreenId}->${e.toScreenId}`, e])).values()];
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

type FlowPageRfNode = Node<FlowPageNodeData, 'flowPage'>;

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

const NODE_TYPES = { flowPage: FlowPageNodeCard };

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

  const visibleIds = useMemo(() => visibleNodes.map((n) => n.screenId), [visibleNodes]);
  const visibleIdSet = useMemo(() => new Set(visibleIds), [visibleIds]);
  const visibleEdges = useMemo(() => {
    const raw = allEdges.filter(
      (e) =>
        visibleIdSet.has(e.fromScreenId) &&
        visibleIdSet.has(e.toScreenId) &&
        e.fromScreenId !== e.toScreenId,
    );
    // Merge parallel edges between the same (fromScreenId -> toScreenId) pair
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
  }, [allEdges, visibleIdSet, locale, isZh]);

  const fallbackPositions = useMemo(
    () => computeFallbackLayeredLayout(visibleIds, visibleEdges, direction),
    [visibleIds, visibleEdges, direction],
  );
  const [elkPositions, setElkPositions] = useState<Record<string, { x: number; y: number }> | null>(null);

  useEffect(() => {
    let cancelled = false;
    setElkPositions(null);
    void computeElkDagreLayout(visibleIds, visibleEdges, direction).then(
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
  }, [visibleIds, visibleEdges, direction, fitView]);

  useEffect(() => {
    if (!fullscreen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setFullscreen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    const timer = window.setTimeout(() => {
      void fitView({ padding: 0.14, duration: 180 });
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

  const incomingSet = useMemo(
    () => new Set(allEdges.filter((e) => e.toScreenId === activeScreenId).map((e) => e.fromScreenId)),
    [allEdges, activeScreenId],
  );
  const outgoingSet = useMemo(
    () => new Set(allEdges.filter((e) => e.fromScreenId === activeScreenId).map((e) => e.toScreenId)),
    [allEdges, activeScreenId],
  );

  const positions = elkPositions ?? fallbackPositions;

  const rfNodes = useMemo<FlowPageRfNode[]>(
    () =>
      visibleNodes.map((node) => {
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
        const incomingCount = allEdges.filter((e) => e.toScreenId === node.screenId).length;
        const outgoingCount = allEdges.filter((e) => e.fromScreenId === node.screenId).length;
        const pos = positions[node.screenId] ?? { x: 0, y: 0 };
        return {
          id: node.screenId,
          type: 'flowPage',
          position: pos,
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
            isEntry: incomingCount === 0 && allEdges.length > 0,
            direction,
            isZh,
          },
        };
      }),
    [
      visibleNodes,
      screensById,
      locale,
      resolvedReqIdForNode,
      reqById,
      allEdges,
      positions,
      thumbnailUrlFor,
      activeScreenId,
      incomingSet,
      outgoingSet,
      direction,
      isZh,
    ],
  );

  const rfEdges = useMemo<Edge[]>(
    () =>
      visibleEdges.map((edge) => {
        const isIncoming = edge.toScreenId === activeScreenId;
        const isOutgoing = edge.fromScreenId === activeScreenId;
        const highlighted = isIncoming || isOutgoing;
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
          },
          markerEnd: {
            type: MarkerType.ArrowClosed,
            color: strokeColor,
            width: 16,
            height: 16,
          },
        };
      }),
    [visibleEdges, activeScreenId, locale],
  );

  const handleFit = useCallback(() => {
    void fitView({ padding: 0.16, duration: 200 });
  }, [fitView]);

  const activeIncoming = useMemo(
    () => (activeNode ? allEdges.filter((e) => e.toScreenId === activeNode.screenId) : []),
    [allEdges, activeNode],
  );
  const activeOutgoing = useMemo(
    () => (activeNode ? allEdges.filter((e) => e.fromScreenId === activeNode.screenId) : []),
    [allEdges, activeNode],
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
            {isZh ? '左右布局 (LR)' : 'Left → Right'}
          </button>
          <button
            type="button"
            className={`wb-btn wb-btn-sm ${direction === 'TB' ? 'wb-btn-primary' : ''}`}
            onClick={() => setDirection('TB')}
          >
            <ArrowDownUp size={13} />
            {isZh ? '上下布局 (TB)' : 'Top → Bottom'}
          </button>
          <button type="button" className="wb-btn wb-btn-sm" onClick={handleFit}>
            <Scan size={13} />
            {isZh ? '适应画布' : 'Fit View'}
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
            {fullscreen ? (isZh ? '退出全屏 (Esc)' : 'Exit Fullscreen') : isZh ? '全屏查看' : 'Fullscreen'}
          </button>
        </div>

        <ReactFlow
          nodes={rfNodes}
          edges={rfEdges}
          nodeTypes={NODE_TYPES}
          fitView
          fitViewOptions={{ padding: 0.16 }}
          minZoom={0.2}
          maxZoom={1.8}
          nodesDraggable
          nodesConnectable={false}
          onNodeClick={(_event, node) => onSelectScreen(node.id)}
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
              {isZh ? `从哪一步过来的（上游入口 · ${activeIncoming.length}）` : `Incoming (${activeIncoming.length})`}
            </span>
            {activeIncoming.length === 0 ? (
              <span className="wb-muted wb-dagre-empty-hint">
                {isZh
                  ? '暂无上游跳转记录（若为 JS 动态渲染页面，可点上方「探测页面流转」）'
                  : 'No upstream transitions (click Observe Flow for JS-rendered pages)'}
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
              {isZh ? `可以跳去哪一步（下游去向 · ${activeOutgoing.length}）` : `Outgoing (${activeOutgoing.length})`}
            </span>
            {activeOutgoing.length === 0 ? (
              <span className="wb-muted wb-dagre-empty-hint">
                {isZh ? '暂无下游页面跳转' : 'No outgoing transitions'}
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
