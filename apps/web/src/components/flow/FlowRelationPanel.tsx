import { useEffect, useState } from 'react';
import { PROJECT_FLOW_EDGE_KINDS, type ProjectFlowEdge, type ProjectFlowEdgeEditRequest, type ProjectFlowEdgeKind } from '@open-design/contracts';
import { Button, Input, Select } from '@open-design/components';
import { useT } from '../../i18n';
import styles from '../ProjectFlow.module.css';

const provenanceKey = { manual: 'flow.manualConnection', declared: 'flow.declaredConnection', observed: 'flow.observedConnection', inferred: 'flow.inferredConnection' } as const;

/** Property panel for one relation: meaning, label (manual only), hide,
 * merge into another relation from the same page, delete (manual only).
 * New relations are drawn on the canvas by dragging between page handles. */
export function FlowRelationPanel({ relations, candidates, disabled, onEdit }: {
  /** The relations drawn by the selected line. */
  relations: ProjectFlowEdge[];
  /** Relations it may merge into (same source page, not merged). */
  candidates: ProjectFlowEdge[];
  disabled: boolean;
  onEdit: (request: ProjectFlowEdgeEditRequest) => Promise<boolean>;
}) {
  const t = useT();
  const [chosen, setChosen] = useState(relations[0]?.id ?? '');
  const relation = relations.find(item => item.id === chosen) ?? relations[0];
  const [kind, setKind] = useState<ProjectFlowEdgeKind>(relation?.kind ?? 'primary');
  const [label, setLabel] = useState(relation?.label ?? '');
  const [into, setInto] = useState('');
  useEffect(() => { setKind(relation?.kind ?? 'primary'); setLabel(relation?.label ?? ''); setInto(''); }, [relation?.id, relation?.kind, relation?.label]);
  if (!relation) return null;
  const manual = relation.provenance === 'manual';
  const others = candidates.filter(item => item.id !== relation.id);
  const changed = kind !== relation.kind || manual && label.trim() !== relation.label;
  return <form className={styles.panelForm} aria-label={t('flow.canvas.relation')} onSubmit={event => {
    event.preventDefault();
    if (disabled || !changed) return;
    void onEdit({ action: 'update', edgeId: relation.id, ...(kind !== relation.kind ? { kind } : {}), ...(manual && label.trim() !== relation.label ? { label: label.trim() } : {}) });
  }}>
    {relations.length > 1 ? <Select aria-label={t('flow.canvas.relation')} value={relation.id} onChange={event => setChosen(event.target.value)}>
      {relations.map(item => <option key={item.id} value={item.id}>{item.label || t('flow.connection')} ×{item.count}</option>)}
    </Select> : null}
    <p className={styles.meta}>
      <span>{t(provenanceKey[relation.provenance])}</span>
      <span>{t('flow.canvas.occurrences', { count: relation.count })}</span>
    </p>
    {relation.trigger ? <p className={styles.meta}><span>{t('flow.canvas.trigger')}</span><code>{relation.trigger}</code></p> : null}
    <label>{t('flow.canvas.relationKind')}
      <Select value={kind} disabled={disabled} onChange={event => setKind(event.target.value as ProjectFlowEdgeKind)}>
        {PROJECT_FLOW_EDGE_KINDS.map(value => <option key={value} value={value}>{t(`flow.kind.${value}`)}</option>)}
      </Select>
    </label>
    <label>{t('flow.connectionLabel')}
      <Input value={manual ? label : relation.label} maxLength={160} disabled={disabled || !manual} onChange={event => setLabel(event.target.value)} />
    </label>
    <div className={styles.panelActions}>
      <Button type="submit" variant="primary" disabled={disabled || !changed}>{t('flow.canvas.saveRelation')}</Button>
      <Button variant="ghost" disabled={disabled} onClick={() => void onEdit({ action: relation.hidden ? 'show' : 'hide', edgeId: relation.id })}>
        {t(relation.hidden ? 'flow.canvas.showRelation' : 'flow.canvas.hideRelation')}
      </Button>
      {manual ? <Button variant="ghost" disabled={disabled} onClick={() => void onEdit({ action: 'delete', edgeId: relation.id })}>{t('flow.canvas.deleteRelation')}</Button> : null}
    </div>
    {others.length ? <div className={styles.panelActions}>
      <Select aria-label={t('flow.canvas.mergeInto')} value={into} disabled={disabled} onChange={event => setInto(event.target.value)}>
        <option value="">{t('flow.canvas.mergeInto')}</option>
        {others.map(item => <option key={item.id} value={item.id}>{item.label || t('flow.connection')} · {t(`flow.kind.${item.kind}`)}</option>)}
      </Select>
      <Button variant="ghost" disabled={disabled || !into} onClick={() => void onEdit({ action: 'merge', edgeId: relation.id, into })}>{t('flow.canvas.mergeInto')}</Button>
    </div> : null}
  </form>;
}
