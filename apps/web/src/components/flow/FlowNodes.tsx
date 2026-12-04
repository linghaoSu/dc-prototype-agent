import { memo } from 'react';
import { Handle, Position, useNodeId, useStore, type Node, type NodeProps } from '@xyflow/react';
import type { ProjectFlowNode } from '@open-design/contracts';
import { useT } from '../../i18n';
import type { FlowCanvasNode, FlowPage, FlowVariant } from '../../runtime/project-flow-graph';
import { useFlowCanvas, useFlowThumbnail } from './flow-canvas-context';
import styles from '../ProjectFlow.module.css';

export type FlowNodeData = { canvas: FlowCanvasNode };
export type FlowRfNode = Node<FlowNodeData, 'page' | 'group' | 'variant' | 'external'>;

type StoreState = Parameters<Parameters<typeof useStore>[0]>[0];
/** Thumbnails decode lazily: only for nodes inside the visible area at a readable zoom. */
const visibleSelector = (id: string | null, minimumZoom: number) => (state: StoreState) => {
  const [x, y, zoom] = state.transform;
  if (zoom < minimumZoom || !id) return false;
  const node = state.nodeLookup.get(id);
  if (!node) return false;
  const { x: left, y: top } = node.internals.positionAbsolute, width = node.measured.width ?? node.width ?? 0, height = node.measured.height ?? node.height ?? 0;
  const margin = 200 / zoom;
  return left * zoom + x < state.width + margin * zoom && (left + width) * zoom + x > -margin * zoom
    && top * zoom + y < state.height + margin * zoom && (top + height) * zoom + y > -margin * zoom;
};

function describe(member: ProjectFlowNode, defaultState: string, title: string) {
  return { title, state: member.state ?? defaultState, viewport: `${member.viewport.width} × ${member.viewport.height}` };
}

function Thumbnail({ member, title }: { member: ProjectFlowNode; title: string }) {
  const { minimumImageZoom } = useFlowCanvas();
  const id = useNodeId();
  const readable = useStore(visibleSelector(id, minimumImageZoom));
  const url = useFlowThumbnail(member, readable);
  return <div className={styles.thumb} data-capture={member.capture.status}>
    {url && readable ? <img src={url} alt={title} draggable={false} /> : <span className={styles.placeholder}>{title}</span>}
  </div>;
}

function PageCard({ page, variant, compact }: { page: FlowPage; variant?: FlowVariant; compact?: boolean }) {
  const t = useT();
  const actions = useFlowCanvas();
  const member = variant?.primary ?? page.primary;
  const title = variant ? variant.state ?? actions.defaultStateLabel : page.title;
  const label = t('flow.canvas.nodeAria', describe(member, actions.defaultStateLabel, page.title));
  const entry = !variant && actions.entryFile === page.file;
  return <div className={styles.card} title={label} aria-label={label} data-entry={entry || undefined}
    data-highlighted={actions.highlighted.has(variant ? `variant:${page.file}#${variant.state ?? ''}` : `page:${page.file}`) || undefined}
    data-retired={page.retired || undefined} onDoubleClick={() => actions.open(member)}>
    <Handle type="target" position={Position.Left} className={styles.handle} isConnectable={!actions.readonly} />
    <div className={styles.cardHeader}>
      <strong>{title}</strong>
      {entry ? <span className={styles.entryBadge}>{t('flow.canvas.entry')}</span> : null}
    </div>
    <Thumbnail member={member} title={title} />
    {compact ? null : <div className={styles.cardFooter}>
      <span className={styles.file}>{page.file}</span>
      {page.variants.length > 1 ? <button type="button" className={`nodrag ${styles.variantBadge}`}
        aria-label={t('flow.canvas.expandVariants')} onClick={event => { event.stopPropagation(); actions.toggleExpanded(page.file); }}>
        {t('flow.canvas.variants', { count: page.variants.length })}
      </button> : null}
    </div>}
    <Handle type="source" position={Position.Right} className={styles.handle} isConnectable={!actions.readonly} />
  </div>;
}

export const FlowPageNode = memo(function FlowPageNode({ data }: NodeProps<FlowRfNode>) {
  return data.canvas.type === 'page' ? <PageCard page={data.canvas.page} /> : null;
});

export const FlowVariantNode = memo(function FlowVariantNode({ data }: NodeProps<FlowRfNode>) {
  return data.canvas.type === 'variant' ? <PageCard page={data.canvas.page} variant={data.canvas.variant} compact /> : null;
});

export const FlowGroupNode = memo(function FlowGroupNode({ data }: NodeProps<FlowRfNode>) {
  const t = useT();
  const actions = useFlowCanvas();
  if (data.canvas.type !== 'group') return null;
  const { page } = data.canvas;
  return <div className={styles.group} data-entry={actions.entryFile === page.file || undefined}>
    <div className={styles.groupHeader}>
      <strong>{page.title}</strong>
      {actions.entryFile === page.file ? <span className={styles.entryBadge}>{t('flow.canvas.entry')}</span> : null}
      <button type="button" className={`nodrag ${styles.variantBadge}`} onClick={() => actions.toggleExpanded(page.file)}>{t('flow.canvas.collapseVariants')}</button>
    </div>
  </div>;
});

export const FlowExternalNode = memo(function FlowExternalNode({ data }: NodeProps<FlowRfNode>) {
  const t = useT();
  if (data.canvas.type !== 'external') return null;
  return <div className={styles.external} title={data.canvas.externalUrl}>
    <Handle type="target" position={Position.Left} className={styles.handle} isConnectable={false} />
    <span aria-hidden="true">↗</span> <span>{data.canvas.label}</span>
    <small>{t('flow.canvas.external')}</small>
  </div>;
});

export const flowNodeTypes = { page: FlowPageNode, group: FlowGroupNode, variant: FlowVariantNode, external: FlowExternalNode };
