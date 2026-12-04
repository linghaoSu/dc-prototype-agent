import { describe, expect, it } from 'vitest';
import type { VariantPlanResponse } from '@open-design/contracts';

import {
  badgeFromSummary,
  summarizeVariantGrid,
  variantGridModel,
  variantShimState,
  variantSpecStateId,
  variantsForTab,
} from '../../src/runtime/variant-expansion/grid';
import { consumeVariantPickerRequest, requestVariantPicker } from '../../src/runtime/variant-expansion/open-intent';

const summary = (issueCount: number, errors: number) => ({ ok: errors === 0, issueCount, bySeverity: { error: errors, warning: issueCount - errors, info: 0 }, byKind: {}, coverage: {} }) as unknown as import('@open-design/contracts').DesignConformanceSummary;

const plan: VariantPlanResponse = {
  file: 'list.html',
  axes: [
    { id: 'tabs', label: '分类', source: 'controls', selectedByDefault: true, values: [{ id: 'a', label: 'A', apply: 'dom' }, { id: 'b', label: 'B', apply: 'dom' }] },
    { id: 'size', label: '尺寸', source: 'controls', selectedByDefault: true, values: [{ id: 's', label: 'S', apply: 'dom' }, { id: 'l', label: 'L', apply: 'dom' }] },
    { id: 'ns', label: '命名空间', source: 'controls', selectedByDefault: true, values: [{ id: 'x', label: 'X', apply: 'dom' }, { id: 'y', label: 'Y', apply: 'dom' }] },
  ],
  layout: { rowsAxis: 'tabs', colsAxis: 'size', tabsAxis: 'ns' },
  variants: (['a', 'b'] as const).flatMap((tab) => (['s', 'l'] as const).flatMap((size) => (['x', 'y'] as const).map((ns) => ({
    file: 'list.html', state: `${tab}.${size}.${ns}`, label: `${tab} ${size} ${ns}`, axes: { tabs: tab, size, ns }, apply: 'dom' as const, ops: [],
  })))),
};

describe('variant grid model (H5)', () => {
  it('lays rows, cols and tabs out from the plan and only lists values the shown variants use', () => {
    const model = variantGridModel(plan);
    expect(model.rows.map((row) => row.id)).toEqual(['a', 'b']);
    expect(model.cols.map((col) => col.id)).toEqual(['s', 'l']);
    expect(model.tabs.map((tab) => tab.id)).toEqual(['x', 'y']);
    const subset = plan.variants.filter((variant) => variant.axes.tabs === 'a');
    expect(variantGridModel(plan, subset).rows.map((row) => row.id)).toEqual(['a']);
  });

  it('keys one tab worth of variants by row|col', () => {
    const model = variantGridModel(plan);
    const cells = variantsForTab(model, plan.variants, 'y');
    expect(cells.size).toBe(4);
    expect(cells.get('a|l')?.state).toBe('a.l.y');
    expect(variantsForTab(model, plan.variants, null).size).toBe(4);
  });

  it('summarises issues, agent-only and unreactive cells', () => {
    const status = new Map([['a.s.x', { kind: 'no-reaction' as const }], ['a.s.y', { kind: 'needs-agent' as const }]]);
    const badges = new Map([['a.l.x', badgeFromSummary(summary(3, 1))]]);
    expect(summarizeVariantGrid(plan.variants, status, badges)).toEqual({ total: 8, issues: 3, needsAgent: 1, noReaction: 1 });
    expect(badgeFromSummary(summary(0, 0))).toEqual({ kind: 'ok' });
    expect(badgeFromSummary(null)).toEqual({ kind: 'unknown' });
  });
});

describe('variant URL shim state', () => {
  it('writes the page-state axis VALUE for a mixed page-state × control variant, and nothing without such an axis', () => {
    const mixed: VariantPlanResponse = {
      ...plan,
      axes: [{ id: 'page-state', label: '', source: 'page-state', selectedByDefault: true, values: [{ id: 'empty', label: 'empty', apply: 'od-state' }] }, plan.axes[1]!],
      layout: { rowsAxis: 'page-state', colsAxis: 'size' },
      variants: [{ file: 'list.html', state: 'page-state:empty.size:s', label: 'empty · S', axes: { 'page-state': 'empty', size: 's' }, apply: 'od-state', ops: [{ kind: 'select', selector: '#s', value: 's' }] }],
    };
    expect(variantShimState(mixed, mixed.variants[0]!)).toBe('empty');
    expect(variantShimState(plan, plan.variants[0]!)).toBeUndefined();
  });

  it('treats a covered spec-axis value as the page state it maps to, and knows which spec state a variant stands for (V3)', () => {
    const specPlan: VariantPlanResponse = {
      ...plan,
      axes: [{ id: 'spec', label: '订单', source: 'spec', selectedByDefault: true, values: [
        { id: 'approved', label: '已通过', apply: 'od-state', specStateId: 'approved' },
        { id: 'rejected', label: '已驳回', apply: 'agent', specStateId: 'rejected', hint: '审批未通过' },
      ] }],
      layout: { rowsAxis: 'spec' },
      variants: [
        { file: 'list.html', state: 'approved', label: '已通过', axes: { spec: 'approved' }, apply: 'od-state' },
        { file: 'list.html', state: 'spec:rejected', label: '已驳回', axes: { spec: 'rejected' }, apply: 'agent', hint: '审批未通过' },
      ],
    };
    expect(variantShimState(specPlan, specPlan.variants[0]!)).toBe('approved');
    expect(variantShimState(specPlan, specPlan.variants[1]!)).toBeUndefined();
    expect(variantSpecStateId(specPlan, specPlan.variants[1]!)).toBe('rejected');
    expect(variantSpecStateId(plan, plan.variants[0]!)).toBeUndefined();
  });
});

describe('variant picker open intent (Flow → viewer)', () => {
  it('is consumed once, by the viewer showing the requested file', () => {
    requestVariantPicker('policies.html');
    expect(consumeVariantPickerRequest('index.html')).toBe(false);
    expect(consumeVariantPickerRequest('policies.html')).toBe(true);
    expect(consumeVariantPickerRequest('policies.html')).toBe(false);
  });
});
