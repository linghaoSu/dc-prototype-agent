import type { VariantAxis, VariantPlanResponse, VariantRef } from '@open-design/contracts';
import type { DesignConformanceSummary } from '@open-design/contracts';

/**
 * Pure grid logic for the variant view (H5): rows/cols/tabs from the plan's
 * layout, per-cell render status, and the summary line. No DOM.
 */

export type VariantCellStatus =
  | { kind: 'pending' }
  | { kind: 'applied'; changed: boolean; failed: number }
  | { kind: 'no-reaction' }
  | { kind: 'needs-agent' };

export type VariantCellBadge =
  | { kind: 'unknown' }
  | { kind: 'checking' }
  | { kind: 'ok' }
  | { kind: 'issues'; count: number; errors: number };

export interface VariantGridModel {
  rowsAxis: VariantAxis | null;
  colsAxis: VariantAxis | null;
  tabsAxis: VariantAxis | null;
  /** Value ids in order (one row per rows-axis value; one when no rows axis). */
  rows: Array<{ id: string; label: string }>;
  cols: Array<{ id: string; label: string }>;
  tabs: Array<{ id: string; label: string }>;
}

function valuesOf(axis: VariantAxis | null): Array<{ id: string; label: string }> {
  return axis ? [...axis.values, ...(axis.moreValues ?? [])].map((value) => ({ id: value.id, label: value.label })) : [];
}

export function variantGridModel(plan: VariantPlanResponse, variants: VariantRef[] = plan.variants): VariantGridModel {
  const find = (id?: string) => plan.axes.find((axis) => axis.id === id) ?? null;
  const rowsAxis = find(plan.layout.rowsAxis);
  const colsAxis = find(plan.layout.colsAxis);
  const tabsAxis = find(plan.layout.tabsAxis);
  const used = (axis: VariantAxis | null) => valuesOf(axis).filter((value) => variants.some((variant) => variant.axes[axis!.id] === value.id));
  return { rowsAxis, colsAxis, tabsAxis, rows: used(rowsAxis), cols: used(colsAxis), tabs: used(tabsAxis) };
}

/** Variants of one tab (or all when the plan has no tabs axis), keyed `row|col`. */
export function variantsForTab(model: VariantGridModel, variants: VariantRef[], tabId: string | null): Map<string, VariantRef> {
  const out = new Map<string, VariantRef>();
  for (const variant of variants) {
    if (model.tabsAxis && tabId !== null && variant.axes[model.tabsAxis.id] !== tabId) continue;
    const row = model.rowsAxis ? variant.axes[model.rowsAxis.id] ?? '' : '';
    const col = model.colsAxis ? variant.axes[model.colsAxis.id] ?? '' : '';
    out.set(`${row}|${col}`, variant);
  }
  return out;
}

export function cellKey(rowId: string, colId: string): string {
  return `${rowId}|${colId}`;
}

export function badgeFromSummary(summary: DesignConformanceSummary | null | undefined): VariantCellBadge {
  if (!summary) return { kind: 'unknown' };
  if (summary.issueCount === 0) return { kind: 'ok' };
  return { kind: 'issues', count: summary.issueCount, errors: summary.bySeverity.error };
}

export interface VariantGridSummary {
  total: number;
  issues: number;
  needsAgent: number;
  noReaction: number;
}

export function summarizeVariantGrid(variants: VariantRef[], status: Map<string, VariantCellStatus>, badges: Map<string, VariantCellBadge>): VariantGridSummary {
  let issues = 0;
  let needsAgent = 0;
  let noReaction = 0;
  for (const variant of variants) {
    const badge = badges.get(variant.state);
    if (badge?.kind === 'issues') issues += badge.count;
    const state = status.get(variant.state);
    if (variant.apply === 'agent' || state?.kind === 'needs-agent') needsAgent += 1;
    else if (state?.kind === 'no-reaction') noReaction += 1;
  }
  return { total: variants.length, issues, needsAgent, noReaction };
}

/**
 * The page's own state name to write into a cell's URL shim: the page-state
 * axis value — never the combined variant name, which the page's script would
 * not recognise and would silently ignore. Undefined when the plan has no
 * page-state axis (the control ops alone render the variant).
 */
export function variantShimState(plan: VariantPlanResponse, variant: VariantRef): string | undefined {
  // The page-state axis names the page's own states; the spec axis does too
  // for the states it found covered (their value id IS the page state).
  for (const axis of plan.axes) {
    if (axis.source !== 'page-state' && axis.source !== 'spec') continue;
    const id = variant.axes[axis.id];
    if (!id) continue;
    const value = [...axis.values, ...(axis.moreValues ?? [])].find((candidate) => candidate.id === id);
    if (value?.apply === 'od-state') return id;
  }
  return undefined;
}

/** The spec state a variant stands for, when the plan has the spec axis. */
export function variantSpecStateId(plan: VariantPlanResponse, variant: VariantRef): string | undefined {
  const axis = plan.axes.find((candidate) => candidate.source === 'spec');
  const id = axis ? variant.axes[axis.id] : undefined;
  if (!axis || !id) return undefined;
  return [...axis.values, ...(axis.moreValues ?? [])].find((candidate) => candidate.id === id)?.specStateId ?? id;
}

/** localStorage key for the last axis selection of a page. */
export function variantSelectionStorageKey(projectId: string, file: string): string {
  return `od:viewer:variants:${projectId}:${file}`;
}
