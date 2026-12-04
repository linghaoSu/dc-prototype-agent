import { memo } from 'react';
import { BaseEdge, EdgeLabelRenderer, getBezierPath, getSmoothStepPath, type Edge, type EdgeProps } from '@xyflow/react';
import type { FlowCanvasEdge } from '../../runtime/project-flow-graph';
import styles from '../ProjectFlow.module.css';

export type FlowRfEdge = Edge<{ line: FlowCanvasEdge }, 'relation'>;

/** A relation to a page further left (a return, a submit back to a list)
 * arcs below both pages instead of doubling back behind its own card, so it
 * never covers the forward line between the same two pages. */
function returnPath(sx: number, sy: number, tx: number, ty: number): [string, number, number] {
  const dip = Math.max(sy, ty) + 96 + Math.min(160, Math.abs(sx - tx) * 0.08);
  return [`M ${sx} ${sy} C ${sx + 96} ${dip}, ${tx - 96} ${dip}, ${tx} ${ty}`, (sx + tx) / 2, (sy + ty) / 8 + dip * 0.75];
}

/** Kind decides the stroke: main flow solid, back dashed, global faint,
 * external with an outbound arrow, state switches curved. */
export const FlowRelationEdge = memo(function FlowRelationEdge(props: EdgeProps<FlowRfEdge>) {
  const { id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, markerEnd, selected, data } = props;
  const line = data?.line;
  const kind = line?.kind ?? 'primary';
  const [path, labelX, labelY] = targetX < sourceX - 24 ? returnPath(sourceX, sourceY, targetX, targetY)
    : kind === 'state'
      ? getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition })
      : getSmoothStepPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, borderRadius: 12, offset: 24 });
  const label = line ? `${kind === 'external' ? '↗ ' : ''}${line.label}` : '';
  return <>
    <BaseEdge id={id} path={path} markerEnd={markerEnd} className={styles.edge} interactionWidth={16}
      data-kind={kind} data-selected={selected || undefined} data-hidden={line?.hidden || undefined} />
    {line && (label.trim() || line.count > 1) ? <EdgeLabelRenderer>
      <div className={`nodrag nopan ${styles.edgeLabel}`} data-kind={kind} data-selected={selected || undefined}
        style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}>
        {label.trim() ? <span>{label}</span> : null}
        {line.count > 1 ? <span className={styles.edgeCount}>×{line.count}</span> : null}
      </div>
    </EdgeLabelRenderer> : null}
  </>;
});

export const flowEdgeTypes = { relation: FlowRelationEdge };
