import { useEffect, useMemo, useState } from 'react';
import type { VariantAxis, VariantPlanResponse, VariantSpecCoverage } from '@open-design/contracts';
import { VARIANT_EXPANSION_LIMITS, buildVariantPlan, defaultSelectedAxes, sampleVariantSelection } from '@open-design/contracts';
import { Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from '@open-design/components';
import { useT } from '../../i18n';
import type { Dict } from '../../i18n/types';
import styles from './AxisPickerDialog.module.css';

export type AxisSelection = Array<{ id: string; values: string[] }>;

export interface AxisPickerDialogProps {
  file: string;
  /** null while loading */
  axes: VariantAxis[] | null;
  initialSelection?: AxisSelection | null;
  /** V3: how far the requirement spec's states are covered; shown above the axes. */
  specCoverage?: VariantSpecCoverage | null;
  hasDesignSystem: boolean;
  onExpand: (selection: AxisSelection, plan: VariantPlanResponse) => void;
  onClose: () => void;
}

function sourceKey(source: VariantAxis['source']): keyof Dict {
  return `variants.source.${source}` as keyof Dict;
}

/**
 * "Expand states": pick the axes and values; the dialog previews how many
 * states that makes and, past the cap, offers grouping or sampling. The plan
 * is computed with the shared contracts function, so what the dialog promises
 * is exactly what the grid renders.
 */
export function AxisPickerDialog({ file, axes, initialSelection, specCoverage = null, hasDesignSystem, onExpand, onClose }: AxisPickerDialogProps) {
  const t = useT();
  const [selection, setSelection] = useState<AxisSelection>([]);
  useEffect(() => {
    if (!axes) return;
    if (initialSelection && initialSelection.length > 0) {
      const valid = initialSelection.filter((pick) => axes.some((axis) => axis.id === pick.id));
      if (valid.length > 0) { setSelection(valid); return; }
    }
    setSelection(defaultSelectedAxes(axes).map((id) => {
      const axis = axes.find((candidate) => candidate.id === id)!;
      return { id, values: axis.values.map((value) => value.id) };
    }));
  }, [axes, initialSelection]);

  const plan = useMemo(() => (axes ? buildVariantPlan({ file, axes, selection }) : null), [axes, file, selection]);

  const toggleAxis = (axis: VariantAxis) => {
    setSelection((current) => {
      if (current.some((pick) => pick.id === axis.id)) return current.filter((pick) => pick.id !== axis.id);
      if (current.length >= VARIANT_EXPANSION_LIMITS.axes) return current;
      return [...current, { id: axis.id, values: axis.values.map((value) => value.id) }];
    });
  };
  const toggleValue = (axis: VariantAxis, valueId: string) => {
    setSelection((current) => current.map((pick) => {
      if (pick.id !== axis.id) return pick;
      const values = pick.values.includes(valueId) ? pick.values.filter((id) => id !== valueId) : [...pick.values, valueId];
      return { ...pick, values };
    }));
  };

  const total = plan?.variants.length ?? 0;
  const canExpand = Boolean(plan) && total > 0 && plan!.overflow?.suggestion !== 'too-many';

  return (
    <Dialog onClose={onClose} ariaLabelledBy="variant-picker-title" closeOnEscape className={styles.dialog} data-testid="variant-picker">
      <DialogHeader>
        <DialogTitle id="variant-picker-title">{t('variants.pickerTitle')}</DialogTitle>
        <p className={styles.hint}>{t('variants.pickerHint')}</p>
        {specCoverage && specCoverage.total > 0 ? (
          <p className={styles.hint} data-testid="variant-picker-coverage">
            {t('variants.specCoverage', { covered: specCoverage.covered.length, total: specCoverage.total })}
            {specCoverage.missing.length > 0 ? ` · ${t('variants.specMissing', { states: specCoverage.missing.map((m) => m.label).join('、') })}` : ''}
          </p>
        ) : null}
      </DialogHeader>
      <DialogBody>
        {axes === null ? (
          <p className={styles.empty} data-testid="variant-picker-loading">{t('variants.loading')}</p>
        ) : axes.length === 0 ? (
          <p className={styles.empty} data-testid="variant-picker-empty">{t('variants.noAxes')}</p>
        ) : (
          <ul className={styles.axes}>
            {axes.map((axis) => {
              const pick = selection.find((entry) => entry.id === axis.id) ?? null;
              const disabled = !pick && selection.length >= VARIANT_EXPANSION_LIMITS.axes;
              const allValues = [...axis.values, ...(axis.moreValues ?? [])];
              return (
                <li key={axis.id} className={pick ? `${styles.axis} ${styles.axisOn}` : styles.axis} data-testid="variant-axis" data-axis-id={axis.id} data-selected={pick ? 'true' : 'false'}>
                  <label className={styles.axisHead}>
                    <input type="checkbox" checked={Boolean(pick)} disabled={disabled} onChange={() => toggleAxis(axis)} />
                    <span className={styles.axisLabel}>{axis.label || t(sourceKey(axis.source))}</span>
                    <span className={styles.axisSource}>{t(sourceKey(axis.source))}{axis.confidence === 'low' ? ` · ${t('variants.lowConfidence')}` : ''}</span>
                  </label>
                  <div className={styles.values}>
                    {allValues.map((value, index) => {
                      const on = pick?.values.includes(value.id) ?? false;
                      const hidden = index >= axis.values.length && !on;
                      if (hidden && !pick) return null;
                      return (
                        <button
                          key={value.id}
                          type="button"
                          className={on ? `${styles.value} ${styles.valueOn}` : styles.value}
                          disabled={!pick}
                          aria-pressed={on}
                          data-testid="variant-value"
                          onClick={() => toggleValue(axis, value.id)}
                        >
                          {value.label}
                        </button>
                      );
                    })}
                    {axis.moreValues?.length && !pick ? <span className={styles.more}>{t('variants.moreValues', { n: axis.moreValues.length })}</span> : null}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </DialogBody>
      <DialogFooter>
        <div className={styles.footer}>
          <div className={styles.estimate} data-testid="variant-picker-estimate">
            {plan && plan.overflow?.suggestion === 'too-many' ? (
              <span className={styles.warn}>{t('variants.overflowTooMany', { total: plan.overflow.total, cap: plan.overflow.cap })}</span>
            ) : plan && plan.overflow ? (
              <span className={styles.warn}>
                {plan.overflow.suggestion === 'group'
                  ? t('variants.overflowGroup', { cap: plan.overflow.cap, groups: plan.groups?.length ?? 0, axis: plan.axes[0]?.label ?? '' })
                  : t('variants.overflowSample', { cap: plan.overflow.cap })}
                {' '}
                <Button variant="subtle" size="sm" onClick={() => setSelection((current) => sampleVariantSelection(current))} data-testid="variant-picker-sample">{t('variants.sample')}</Button>
              </span>
            ) : (
              <span>{t('variants.willRender', { n: total })}</span>
            )}
            {!hasDesignSystem ? <span className={styles.note}>{t('variants.noDesignSystem')}</span> : null}
          </div>
          <Button variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
          <Button variant="primary" disabled={!canExpand} onClick={() => { if (plan && canExpand) onExpand(selection, plan); }} data-testid="variant-picker-expand">
            {t('variants.expand')}
          </Button>
        </div>
      </DialogFooter>
    </Dialog>
  );
}
