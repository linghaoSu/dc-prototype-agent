import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react';
import {
  applyNodeChanges, Background, Controls, MarkerType, MiniMap, Position, ReactFlow, ReactFlowProvider, useReactFlow,
  type Connection, type EdgeChange, type NodeChange, type OnSelectionChangeParams, type Viewport,
} from '@xyflow/react';
import '@xyflow/react/dist/base.css';
import {
  PROJECT_FLOW_EDGE_KINDS, type ProjectFlowEdgeEditRequest, type ProjectFlowEdgeKind, type ProjectFlowNode, type ProjectFlowPosition,
  type PrototypeStateReference, type WorkspaceCollabContext,
} from '@open-design/contracts';
import { Button, Dialog, DialogBody, DialogFooter, DialogTitle, Select } from '@open-design/components';
import { useI18n, useT } from '../i18n';
import { projectResourceAuthorizationScopeKey, useProjectCollabContext } from '../collab/collab-context';
import { authSessionAuthorityGeneration, useAuthSession } from '../runtime/auth/use-auth-session';
import { readCanvasView, writeCanvasView } from '../runtime/canvas-viewport';
import { useProjectFlow } from '../runtime/use-project-flow';
import { useProjectFlowLive } from '../runtime/use-project-flow-live';
import {
  buildFlowCanvasModel, DEFAULT_FLOW_KIND_FILTER,
  type FlowCanvasModel, type FlowCanvasNode, type FlowKindFilter,
} from '../runtime/project-flow-graph';
import { layoutFlowCanvas, pagePositionsForSave } from '../runtime/project-flow-layout';
import { ProjectFlowRequestError } from '../providers/project-flow';
import { FlowCanvasContext, FlowImageCache, flowImageSignature, type FlowCanvasActions } from './flow/flow-canvas-context';
import { flowNodeTypes, type FlowRfNode } from './flow/FlowNodes';
import { flowEdgeTypes, type FlowRfEdge } from './flow/FlowRelationEdge';
import { FlowRelationPanel } from './flow/FlowRelationPanel';
import { requestVariantPicker } from '../runtime/variant-expansion/open-intent';
import styles from './ProjectFlow.module.css';

const FLOW_ZOOM_BOUNDS = { min: 0.1, max: 4 };
const MINIMUM_IMAGE_ZOOM = 0.3;
const NUDGE = 8, NUDGE_LARGE = 32;

export interface ProjectFlowProps {
  projectId: string;
  filesRefreshKey?: number;
  viewerOnly?: boolean;
  onOpenState: (reference: PrototypeStateReference) => void;
  onGenerateDocument?: () => Promise<boolean>;
  /** H4: "View requirement spec" on a node — opens the document at that node's screen. Absent when the project has no spec. */
  onOpenSpec?: (nodeId: string, file: string) => void;
}

export function ProjectFlow(props: ProjectFlowProps) {
  const t = useT();
  const session = useAuthSession();
  const epoch = authSessionAuthorityGeneration();
  const context = useProjectCollabContext();
  const scope = projectResourceAuthorizationScopeKey(context.workspaceContextLoading, context.workspaceContext, context.projectResourceAuthority);
  const principal = session.me?.principal;
  const ready = session.status === 'ready' && session.fetchedAt > 0
    && (principal?.kind === 'user' || principal?.kind === 'local-implicit');
  if (!ready || !scope) return <div className={styles.empty} role="status">{t('flow.awaitingAccess')}</div>;
  const actor = principal.kind === 'user' ? `user:${principal.hubUserId}` : 'local';
  const preferenceKey = JSON.stringify([typeof window === 'undefined' ? '' : window.location.origin,
    session.me?.hubOrigin ?? '', actor, scope, props.projectId, 'flow-canvas']);
  return <ProjectFlowSession key={`${epoch}:${scope}:${props.projectId}`} {...props}
    workspaceContext={scope.startsWith('workspace:') ? context.workspaceContext : null}
    epoch={epoch} preferenceKey={preferenceKey} />;
}

/** Small, non-secret per-actor preferences (filters, hidden pages, observe switch). */
function usePreference<T>(key: string, fallback: T, valid: (value: unknown) => value is T): [T, (next: T) => void] {
  const storageKey = `open-design:flow-preference:${key}`;
  const [value, setValue] = useState<T>(() => {
    try { const raw = window.localStorage.getItem(storageKey); const parsed: unknown = raw === null ? null : JSON.parse(raw); return valid(parsed) ? parsed : fallback; }
    catch { return fallback; }
  });
  const update = useCallback((next: T) => {
    setValue(next);
    try { window.localStorage.setItem(storageKey, JSON.stringify(next)); } catch { /* preferences are optional */ }
  }, [storageKey]);
  return [value, update];
}
const isKindFilter = (value: unknown): value is FlowKindFilter => !!value && typeof value === 'object'
  && PROJECT_FLOW_EDGE_KINDS.every(kind => typeof (value as Record<string, unknown>)[kind] === 'boolean');
const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 512 && value.every(item => typeof item === 'string');
const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean';

function memberFor(node: FlowCanvasNode | undefined): ProjectFlowNode | null {
  if (!node || node.type === 'external') return null;
  return node.type === 'variant' ? node.variant.primary : node.page.primary;
}
const reference = (node: ProjectFlowNode): PrototypeStateReference => ({ id: node.id, file: node.file, state: node.state, viewport: node.viewport });
const editableTarget = (target: EventTarget | null) => target instanceof HTMLElement
  && (target.isContentEditable || ['INPUT', 'SELECT', 'TEXTAREA'].includes(target.tagName));

function ProjectFlowSession({ projectId, workspaceContext, epoch, preferenceKey, filesRefreshKey = 0, viewerOnly = false, onOpenState, onGenerateDocument, onOpenSpec }: ProjectFlowProps & {
  workspaceContext: WorkspaceCollabContext | null; epoch: number; preferenceKey: string;
}) {
  const t = useT();
  const fixedWorkspaceContext = useRef(workspaceContext).current;
  const flow = useProjectFlow({ projectId, workspaceContext: fixedWorkspaceContext, epoch, readonly: viewerOnly, filesRefreshKey });
  const [live, setLive] = useState(true);
  const [interactionActive, setInteractionActive] = useState(false);
  const [kinds, setKinds] = usePreference<FlowKindFilter>(`${preferenceKey}:kinds`, DEFAULT_FLOW_KIND_FILTER, isKindFilter);
  const [showHidden, setShowHidden] = usePreference(`${preferenceKey}:show-hidden`, false, isBoolean);
  const [hiddenList, setHiddenList] = usePreference<string[]>(`${preferenceKey}:hidden-pages`, [], isStringList);
  const [observeEnabled, setObserveEnabled] = usePreference(`${preferenceKey}:observe`, false, isBoolean);
  const [originalRelations, setOriginalRelations] = useState(false);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [generation, setGeneration] = useState<'pending' | 'submitted' | 'failed' | null>(null);
  const [confirmRelayout, setConfirmRelayout] = useState(false);
  const [relayoutRequest, setRelayoutRequest] = useState(0);
  const generationPending = useRef(false);
  const hiddenPages = useMemo(() => new Set(hiddenList), [hiddenList]);
  useProjectFlowLive({ data: flow.data, preferenceKey, enabled: live, readonly: viewerOnly, interactionActive,
    pending: Boolean(flow.pending), isCurrent: flow.isCurrent, reload: flow.reload, capture: flow.capture });
  const semanticSummary = flow.data?.semanticSummary;
  const model = useMemo(() => flow.data ? buildFlowCanvasModel(flow.data, {
    kinds, showHidden, expanded, hiddenPages, presentation: originalRelations ? 'original' : 'business',
  }) : null, [flow.data, kinds, showHidden, expanded, hiddenPages, originalRelations]);

  // Runtime observation is an optional second phase: the static scan is
  // already on screen, and each revision is observed at most once.
  const observedRevision = useRef<string | null>(null);
  useEffect(() => {
    const data = flow.data;
    if (!observeEnabled || viewerOnly || !data || flow.pending || !data.captureAvailable || data.observation.status === 'fresh'
      || observedRevision.current === data.revision || !flow.isCurrent()) return;
    observedRevision.current = data.revision;
    void flow.observe();
  }, [observeEnabled, viewerOnly, flow.data, flow.pending, flow.isCurrent, flow.observe]);

  const generateDocument = async () => {
    if (!onGenerateDocument || viewerOnly || flow.pending || !flow.isCurrent() || generationPending.current) return;
    generationPending.current = true; setGeneration('pending');
    try {
      const submitted = await onGenerateDocument();
      if (flow.isCurrent()) setGeneration(submitted ? 'submitted' : 'failed');
    } catch { if (flow.isCurrent()) setGeneration('failed'); }
    finally { generationPending.current = false; }
  };
  const toggleExpanded = useCallback((file: string) => setExpanded(current => {
    const next = new Set(current); if (next.has(file)) next.delete(file); else next.add(file); return next;
  }), []);
  const errorKey = flow.error instanceof ProjectFlowRequestError && flow.error.status === 409 ? 'flow.conflict'
    : flow.error instanceof ProjectFlowRequestError && [401, 403].includes(flow.error.status) ? 'flow.accessDenied' : 'flow.failed';
  const busy = Boolean(flow.pending) || !flow.isCurrent();
  const visibleRelations = model?.edges.reduce((sum, line) => sum + line.relations.length, 0) ?? 0;

  return <section className={styles.flow} data-testid="project-flow">
    <header className={styles.header}>
      <strong>{t('flow.title')}</strong>
      <span className={styles.count}>{t('flow.canvas.pagesCount', { count: model?.pages.length ?? 0 })} · {t('flow.canvas.relationsCount', { count: visibleRelations })}</span>
      <div className={styles.filters} role="group" aria-label={t('flow.canvas.filters')}>
        {PROJECT_FLOW_EDGE_KINDS.map(kind => <button type="button" key={kind} className={styles.chip} data-kind={kind} aria-pressed={kinds[kind]}
          onClick={() => setKinds({ ...kinds, [kind]: !kinds[kind] })}>{t(`flow.kind.${kind}`)}</button>)}
        <button type="button" className={styles.chip} aria-pressed={showHidden} onClick={() => setShowHidden(!showHidden)}>{t('flow.canvas.showHidden')}</button>
        {hiddenPages.size ? <button type="button" className={styles.chip} onClick={() => setHiddenList([])}>{t('flow.canvas.showHiddenPages', { count: hiddenPages.size })}</button> : null}
      </div>
      <div className={styles.actions}>
        {semanticSummary?.status === 'ready' ? <>
          <Button variant="ghost" aria-pressed={!originalRelations} disabled={!flow.isCurrent()} onClick={() => setOriginalRelations(false)}>{t('flow.businessOverview')}</Button>
          <Button variant="ghost" aria-pressed={originalRelations} disabled={!flow.isCurrent()} onClick={() => setOriginalRelations(true)}>{t('flow.originalRelationships')}</Button>
        </> : null}
        {onGenerateDocument ? <Button variant="ghost" title={t('flow.organizeBusinessTooltip')}
          disabled={viewerOnly || busy || generation === 'pending'} onClick={() => void generateDocument()}>{t('flow.organizeBusiness')}</Button> : null}
        <Button variant="ghost" aria-pressed={observeEnabled} title={t('flow.canvas.observeTooltip')} disabled={viewerOnly || !flow.data?.captureAvailable}
          onClick={() => { observedRevision.current = null; setObserveEnabled(!observeEnabled); }}>
          {t(flow.pending === 'observe' ? 'flow.canvas.observing' : 'flow.canvas.observe')}
        </Button>
        <Button variant="ghost" disabled={viewerOnly || busy || !model?.pages.length} onClick={() => setConfirmRelayout(true)}>{t('flow.canvas.relayout')}</Button>
        <Button variant="ghost" aria-pressed={live} disabled={!flow.isCurrent()} onClick={() => setLive(value => !value)}>{t('flow.live')}</Button>
        <Button variant="ghost" disabled={busy} onClick={() => void flow.reload()}>{t('flow.reload')}</Button>
        <Button variant="ghost" disabled={viewerOnly || !flow.data?.captureAvailable || busy} onClick={() => void flow.capture()}>{t(flow.pending === 'capture' ? 'flow.refreshing' : 'flow.refreshChanged')}</Button>
      </div>
    </header>
    {semanticSummary?.status === 'stale' || semanticSummary?.status === 'invalid' ? <p className={styles.notice}>{t('flow.businessRelationsStale')}</p> : null}
    {generation === 'submitted' || generation === 'failed' ? <p className={styles.notice} role="status">{t(generation === 'submitted' ? 'flow.documentGenerationSubmitted' : 'flow.documentGenerationFailed')}</p> : null}
    {flow.error ? <p role="alert" className={styles.notice}>{t(errorKey)}</p> : null}
    {flow.data && model && model.nodes.length && flow.isCurrent()
      ? <ReactFlowProvider>
        <FlowCanvas key={`${projectId}`} projectId={projectId} workspaceContext={fixedWorkspaceContext} flow={flow} model={model} readonly={viewerOnly} onOpenSpec={onOpenSpec}
          preferenceKey={preferenceKey} relayoutRequest={relayoutRequest} onInteraction={setInteractionActive} onOpenState={onOpenState}
          toggleExpanded={toggleExpanded} expanded={expanded} hidePage={file => setHiddenList([...new Set([...hiddenList, file])])} />
      </ReactFlowProvider>
      : <div className={styles.empty} role="status">{t(flow.data?.nodes.length || flow.loading ? 'flow.loading' : 'flow.empty')}</div>}
    {viewerOnly ? <span className={styles.readonly}>{t('flow.readonly')}</span>
      : flow.pending === 'layout' ? <span className={styles.readonly} role="status">{t('flow.savingLayout')}</span>
        : <span className={styles.readonly}>{t('flow.canvas.connectHint')}</span>}
    {confirmRelayout ? <Dialog role="alertdialog" ariaLabel={t('flow.canvas.relayout')} onClose={() => setConfirmRelayout(false)} closeOnEscape>
      <DialogTitle>{t('flow.canvas.relayout')}</DialogTitle>
      <DialogBody><p>{t('flow.canvas.relayoutConfirm')}</p></DialogBody>
      <DialogFooter>
        <Button variant="ghost" onClick={() => setConfirmRelayout(false)}>{t('common.cancel')}</Button>
        <Button variant="primary" onClick={() => { setConfirmRelayout(false); setRelayoutRequest(value => value + 1); }}>{t('flow.canvas.relayout')}</Button>
      </DialogFooter>
    </Dialog> : null}
  </section>;
}

type Flow = ReturnType<typeof useProjectFlow>;
interface FlowCanvasProps {
  projectId: string;
  workspaceContext: WorkspaceCollabContext | null;
  flow: Flow;
  model: FlowCanvasModel;
  readonly: boolean;
  preferenceKey: string;
  relayoutRequest: number;
  expanded: ReadonlySet<string>;
  onInteraction: (active: boolean) => void;
  onOpenState: (reference: PrototypeStateReference) => void;
  onOpenSpec?: (nodeId: string, file: string) => void;
  toggleExpanded: (file: string) => void;
  hidePage: (file: string) => void;
}

/** One zoom/pan system: React Flow's viewport, remembered per actor and project. */
function FlowCanvas({ projectId, workspaceContext, flow, model, readonly, preferenceKey, relayoutRequest, expanded, onInteraction, onOpenState, onOpenSpec, toggleExpanded, hidePage }: FlowCanvasProps) {
  const { t } = useI18n();
  const data = flow.data!;
  const reactFlow = useReactFlow<FlowRfNode, FlowRfEdge>();
  const [savedView] = useState(() => readCanvasView(preferenceKey, FLOW_ZOOM_BOUNDS));
  const [auto, setAuto] = useState<Record<string, ProjectFlowPosition> | null>(null);
  const [nodes, setNodes] = useState<FlowRfNode[]>([]);
  const [selection, setSelection] = useState<{ nodes: string[]; edges: string[] }>({ nodes: [], edges: [] });
  const [menu, setMenu] = useState<{ x: number; y: number; node: Exclude<FlowCanvasNode, { type: 'external' }> } | null>(null);
  const wrapper = useRef<HTMLDivElement>(null);
  const nudgeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handledRelayout = useRef(relayoutRequest);
  const images = useMemo(() => new FlowImageCache({ projectId, workspaceContext, isCurrent: flow.isCurrent, onResourceFailure: flow.onResourceFailure }),
    // One cache per mounted canvas; authority changes remount the session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [projectId, workspaceContext]);
  useEffect(() => () => images.dispose(), [images]);
  useEffect(() => { images.retain(new Set(data.nodes.map(flowImageSignature))); }, [images, data.nodes]);

  // Automatic placement for pages nobody placed; saved positions stay put.
  const layoutKey = JSON.stringify([model.nodes.filter(node => node.type !== 'variant').map(node => [node.id, node.width, node.height]),
    model.edges.map(edge => [edge.source, edge.target, edge.kind]), flow.positions, data.entry]);
  useEffect(() => {
    let active = true;
    const all = relayoutRequest !== handledRelayout.current;
    handledRelayout.current = relayoutRequest;
    void layoutFlowCanvas(data, model, flow.positions, { all }).then(result => {
      if (!active || !flow.isCurrent()) return;
      setAuto(result);
      if (all && !readonly) {
        void flow.saveLayout(pagePositionsForSave(model, result));
        requestAnimationFrame(() => { void reactFlow.fitView({ padding: 0.15, duration: 200 }); });
      }
    }).catch(() => { if (active) setAuto({}); });
    return () => { active = false; };
    // layoutKey stands for the model, positions and entry it is derived from.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layoutKey, relayoutRequest]);

  const lineEnds = useMemo(() => new Set(model.edges.filter(edge => selection.edges.includes(edge.id)).flatMap(edge => [edge.source, edge.target])), [model.edges, selection.edges]);
  useEffect(() => {
    if (!auto) return;
    setNodes(current => {
      const previous = new Map(current.map(node => [node.id, node]));
      return model.nodes.map(node => {
        const handles = [
          { type: 'target' as const, position: Position.Left, x: -4, y: node.height / 2 - 4, width: 8, height: 8 },
          { type: 'source' as const, position: Position.Right, x: node.width - 4, y: node.height / 2 - 4, width: 8, height: 8 },
        ];
        // Sizes are fixed by the model, so the node is measured from the
        // start; a rebuilt node that lost its measurement would leave React
        // Flow uninitialized and every later fitView queued forever.
        const base = { id: node.id, data: { canvas: node }, width: node.width, height: node.height, measured: { width: node.width, height: node.height }, handles, selected: previous.get(node.id)?.selected ?? false,
          ariaLabel: node.type === 'external' ? node.externalUrl : node.type === 'variant' ? `${node.page.title} · ${node.variant.state ?? t('flow.defaultState')}` : node.page.title };
        if (node.type === 'variant') return { ...base, type: 'variant' as const, parentId: node.parentId, extent: 'parent' as const, position: node.offset, draggable: false };
        return { ...base, type: node.type, position: auto[node.id] ?? previous.get(node.id)?.position ?? { x: 0, y: 0 },
          draggable: !readonly && node.type !== 'external', connectable: !readonly && node.type !== 'external' };
      });
    });
  }, [model.nodes, auto, readonly, t]);

  const edges = useMemo<FlowRfEdge[]>(() => model.edges.map(line => ({
    id: line.id, source: line.source, target: line.target, type: 'relation', data: { line }, selected: selection.edges.includes(line.id),
    markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14 }, deletable: false,
  })), [model.edges, selection.edges]);

  const savePositions = useCallback((ids: string[]) => {
    if (readonly) return;
    const moved: Record<string, ProjectFlowPosition> = {};
    for (const node of reactFlow.getNodes()) if (ids.includes(node.id) && !node.parentId) moved[node.id] = node.position;
    const positions = pagePositionsForSave(model, moved);
    if (Object.keys(positions).length) void flow.saveLayout(positions);
  }, [readonly, reactFlow, model, flow.saveLayout]);

  const onNodesChange = useCallback((changes: NodeChange<FlowRfNode>[]) => {
    setNodes(current => applyNodeChanges(changes, current));
  }, []);
  const onSelectionChange = useCallback(({ nodes: selectedNodes }: OnSelectionChangeParams) => {
    setSelection(current => ({ ...current, nodes: selectedNodes.map(node => node.id) }));
  }, []);
  // Edges are derived from the model, so their selection is kept here.
  const onEdgesChange = useCallback((changes: EdgeChange<FlowRfEdge>[]) => {
    setSelection(current => {
      let edges = current.edges;
      for (const change of changes) if (change.type === 'select') edges = change.selected ? [...new Set([...edges, change.id])] : edges.filter(id => id !== change.id);
      return edges === current.edges ? current : { ...current, edges };
    });
  }, []);
  const canvasNode = useCallback((id: string) => model.nodes.find(node => node.id === id), [model.nodes]);
  const onConnect = useCallback((connection: Connection) => {
    const from = memberFor(canvasNode(connection.source)), to = memberFor(canvasNode(connection.target));
    if (readonly || !from || !to || from.id === to.id) return;
    void flow.addEdge({ from: reference(from), to: reference(to), label: '', provenance: 'manual' });
  }, [readonly, canvasNode, flow.addEdge]);

  const selectedLines = model.edges.filter(edge => selection.edges.includes(edge.id));
  const deleteSelectedLines = async () => {
    for (const relation of selectedLines.flatMap(line => line.relations).filter(relation => relation.provenance === 'manual')) {
      if (!(await flow.editEdge({ action: 'delete', edgeId: relation.id }))) break;
    }
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (editableTarget(event.target) || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === 'f' || event.key === 'F') { event.preventDefault(); void reactFlow.fitView({ padding: 0.15, duration: 200 }); }
    else if (event.key === '1') {
      event.preventDefault();
      const box = wrapper.current?.getBoundingClientRect(), view = reactFlow.getViewport();
      const center = box ? reactFlow.screenToFlowPosition({ x: box.left + box.width / 2, y: box.top + box.height / 2 }) : { x: 0, y: 0 };
      void reactFlow.setCenter(center.x, center.y, { zoom: 1, duration: view.zoom === 1 ? 0 : 200 });
    } else if ((event.key === 'Delete' || event.key === 'Backspace') && selectedLines.length && !readonly) { event.preventDefault(); void deleteSelectedLines(); }
    else if (event.key.startsWith('Arrow') && !readonly) {
      const ids = selection.nodes.filter(id => canvasNode(id)?.type === 'page' || canvasNode(id)?.type === 'group');
      if (!ids.length) return;
      // A focused node is moved by React Flow's own keyboard handling; from
      // the pane, the selection is moved here. Either way the move is saved.
      if (!(event.target instanceof Element && event.target.closest('.react-flow__node'))) {
        event.preventDefault();
        const step = event.shiftKey ? NUDGE_LARGE : NUDGE;
        const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0, dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0;
        setNodes(current => current.map(node => ids.includes(node.id) ? { ...node, position: { x: node.position.x + dx, y: node.position.y + dy } } : node));
      }
      if (nudgeTimer.current) clearTimeout(nudgeTimer.current);
      nudgeTimer.current = setTimeout(() => savePositions(ids), 500);
    }
  };
  useEffect(() => () => { if (nudgeTimer.current) clearTimeout(nudgeTimer.current); }, []);

  const open = useCallback((member: ProjectFlowNode) => { if (flow.isCurrent()) onOpenState(reference(member)); }, [flow.isCurrent, onOpenState]);
  const actions = useMemo<FlowCanvasActions>(() => ({
    images, readonly, entryFile: data.entry?.file ?? null, highlighted: lineEnds, minimumImageZoom: MINIMUM_IMAGE_ZOOM,
    open, toggleExpanded, defaultStateLabel: t('flow.defaultState'),
  }), [images, readonly, data.entry?.file, lineEnds, open, toggleExpanded, t]);

  const onNodeContextMenu = (event: ReactMouseEvent, node: FlowRfNode) => {
    event.preventDefault();
    const box = wrapper.current?.getBoundingClientRect();
    const canvas = node.data.canvas;
    if (canvas.type !== 'external') setMenu({ x: event.clientX - (box?.left ?? 0), y: event.clientY - (box?.top ?? 0), node: canvas });
  };
  const ariaLabelConfig = useMemo(() => ({
    'node.a11yDescription.default': t('flow.canvas.a11yNode'), 'node.a11yDescription.keyboardDisabled': t('flow.canvas.a11yNode'),
    'node.a11yDescription.ariaLiveMessage': ({ x, y }: { direction: string; x: number; y: number }) => t('flow.canvas.a11yMoved', { x: Math.round(x), y: Math.round(y) }),
    'edge.a11yDescription.default': t('flow.canvas.a11yEdge'), 'controls.ariaLabel': t('flow.canvas.controls'),
    'controls.zoomIn.ariaLabel': t('flow.canvas.zoomIn'), 'controls.zoomOut.ariaLabel': t('flow.canvas.zoomOut'),
    'controls.fitView.ariaLabel': t('flow.canvas.fitView'), 'controls.interactive.ariaLabel': t('flow.canvas.controls'),
    'minimap.ariaLabel': t('flow.canvas.minimap'), 'handle.ariaLabel': t('flow.canvas.connectHint'),
  }), [t]);

  const selectedNode = selection.nodes.length === 1 ? canvasNode(selection.nodes[0]!) : undefined;
  const selectedLine = selectedLines[0];
  // Mount React Flow with its nodes so the first fit sees the whole graph.
  if (!auto || !nodes.length) return <div className={styles.empty} role="status">{t('flow.loading')}</div>;
  return <FlowCanvasContext.Provider value={actions}>
    <div className={styles.canvas} data-testid="flow-canvas">
      <div ref={wrapper} className={styles.viewport} onKeyDown={onKeyDown} data-testid="flow-viewport">
        <ReactFlow<FlowRfNode, FlowRfEdge> nodes={nodes} edges={edges} nodeTypes={flowNodeTypes} edgeTypes={flowEdgeTypes}
          onNodesChange={onNodesChange} onEdgesChange={onEdgesChange} onSelectionChange={onSelectionChange} onConnect={onConnect}
          onNodeDragStart={() => onInteraction(true)} onNodeDragStop={(_event, _node, dragged) => { onInteraction(false); savePositions(dragged.map(node => node.id)); }}
          onNodeContextMenu={onNodeContextMenu} onPaneClick={() => setMenu(null)} onMoveStart={() => setMenu(null)}
          onMoveEnd={(_event, view: Viewport) => writeCanvasView(preferenceKey, { x: view.x, y: view.y, zoom: view.zoom }, FLOW_ZOOM_BOUNDS)}
          {...(savedView ? { defaultViewport: { x: savedView.x, y: savedView.y, zoom: savedView.zoom } } : { fitView: true, fitViewOptions: { padding: 0.15 } })}
          minZoom={FLOW_ZOOM_BOUNDS.min} maxZoom={FLOW_ZOOM_BOUNDS.max}
          selectionOnDrag panOnDrag={[1]} panActivationKeyCode="Space" multiSelectionKeyCode="Shift" selectionKeyCode={null}
          deleteKeyCode={null} nodesConnectable={!readonly} nodesDraggable={!readonly} elevateEdgesOnSelect
          proOptions={{ hideAttribution: true }} ariaLabelConfig={ariaLabelConfig} aria-label={t('flow.canvas.aria')}>
          <Background gap={24} size={1} />
          <MiniMap pannable zoomable className={styles.minimap} nodeStrokeWidth={2} />
          <Controls showInteractive={false} fitViewOptions={{ padding: 0.15, duration: 200 }} />
        </ReactFlow>
        {menu ? <div className={styles.menu} role="menu" style={{ left: menu.x, top: menu.y }} onKeyDown={event => { if (event.key === 'Escape') setMenu(null); }}>
          {[
            { key: 'open', label: t('flow.openPage'), run: () => { const member = memberFor(menu.node); if (member) open(member); } },
            ...(menu.node.type !== 'variant' ? [{ key: 'grid', label: t('variants.flowMenu'), run: () => { const member = memberFor(menu.node); if (member && flow.isCurrent()) { open(member); requestVariantPicker(member.file); } } }] : []),
            ...(onOpenSpec ? [{ key: 'spec', label: t('projectSpec.flow.viewSpec'), run: () => { const member = memberFor(menu.node); if (member && flow.isCurrent()) onOpenSpec(member.id, member.file); } }] : []),
            ...(!readonly && menu.node.type !== 'variant' ? [{ key: 'entry', label: data.entry?.source === 'manual' && data.entry.file === menu.node.page.file ? t('flow.canvas.autoEntry') : t('flow.canvas.setEntry'),
              run: () => { void flow.setEntry({ file: data.entry?.source === 'manual' && data.entry.file === menu.node.page.file ? null : menu.node.page.file }); } }] : []),
            ...(menu.node.type !== 'variant' ? [{ key: 'hide', label: t('flow.canvas.hidePage'), run: () => hidePage(menu.node.page.file) }] : []),
            ...(!readonly && data.captureAvailable ? [{ key: 'capture', label: t('flow.canvas.recapture'), run: () => { const member = memberFor(menu.node); if (member) void flow.capture([member.id], true); } }] : []),
            ...(menu.node.page.variants.length > 1 ? [{ key: 'variants',
              label: t(expanded.has(menu.node.page.file) ? 'flow.canvas.collapseVariants' : 'flow.canvas.expandVariants'),
              run: () => toggleExpanded(menu.node.page.file) }] : []),
          ].map(item => <button type="button" role="menuitem" key={item.key} className={styles.menuItem}
            disabled={item.key !== 'open' && item.key !== 'grid' && item.key !== 'spec' && item.key !== 'hide' && item.key !== 'variants' && Boolean(flow.pending)}
            onClick={() => { setMenu(null); item.run(); }}>{item.label}</button>)}
        </div> : null}
      </div>
      {selectedLine ? <aside className={styles.inspector} aria-label={t('flow.canvas.relation')}>
        <h3>{t('flow.canvas.relation')}</h3>
        <FlowRelationPanel key={selectedLine.id} relations={selectedLine.relations}
          candidates={data.edges.filter(edge => !edge.mergedInto && selectedLine.relations.some(relation => data.nodes.find(node => node.id === relation.from)?.file === data.nodes.find(node => node.id === edge.from)?.file))}
          disabled={readonly || Boolean(flow.pending)} onEdit={(request: ProjectFlowEdgeEditRequest) => flow.editEdge(request)} />
      </aside> : selectedNode && selectedNode.type !== 'external' ? <NodeInspector node={selectedNode} flow={flow} readonly={readonly} open={open} toggleExpanded={toggleExpanded} expanded={expanded} /> : null}
    </div>
  </FlowCanvasContext.Provider>;
}

function NodeInspector({ node, flow, readonly, open, toggleExpanded, expanded }: {
  node: Exclude<FlowCanvasNode, { type: 'external' }>; flow: Flow; readonly: boolean; open: (member: ProjectFlowNode) => void;
  toggleExpanded: (file: string) => void; expanded: ReadonlySet<string>;
}) {
  const t = useT();
  const variant = node.type === 'variant' ? node.variant : node.page.variants[0]!;
  const [memberId, setMemberId] = useState(variant.primary.id);
  const member = node.page.members.find(candidate => candidate.id === memberId) ?? variant.primary;
  const outgoing = (flow.data?.edges ?? []).filter(edge => !edge.mergedInto && !edge.hidden && node.page.members.some(candidate => candidate.id === edge.from));
  const kindsShown = new Set<ProjectFlowEdgeKind>(outgoing.map(edge => edge.kind));
  return <aside className={styles.inspector} aria-label={node.page.title}>
    <h3>{node.page.title}</h3>
    <p className={styles.path}>{node.page.file}</p>
    <Select aria-label={t('fileViewer.viewportAria')} data-testid="flow-viewport-select" value={member.id} onChange={event => setMemberId(event.target.value)}>
      {node.page.members.map(candidate => <option value={candidate.id} key={candidate.id}>{candidate.state ?? t('flow.defaultState')} · {candidate.viewport.width} × {candidate.viewport.height}</option>)}
    </Select>
    <p>{t(`flow.status.${member.capture.status}`)}</p>
    <Button variant="primary" onClick={() => open(member)}>{t('flow.openPage')}</Button>
    <Button variant="ghost" disabled={readonly || !flow.data?.captureAvailable || Boolean(flow.pending)} onClick={() => void flow.capture([member.id], true)}>{t('flow.refreshSelected')}</Button>
    {node.page.variants.length > 1 ? <Button variant="ghost" onClick={() => toggleExpanded(node.page.file)}>
      {t(expanded.has(node.page.file) ? 'flow.canvas.collapseVariants' : 'flow.canvas.expandVariants')}</Button> : null}
    {[...kindsShown].map(kind => <div key={kind} className={styles.relationList}>
      <h4>{t(`flow.kind.${kind}`)}</h4>
      {outgoing.filter(edge => edge.kind === kind).map(edge => <p key={edge.id} className={styles.meta}>
        <span>{edge.label || t('flow.connection')}</span><span>×{edge.count}</span>
      </p>)}
    </div>)}
  </aside>;
}

