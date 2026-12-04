import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { buildVariantPlan } from '../src/api/variant-expansion.js';
import { computeSpecCoverage, discoverComponentVariantAxes, fixtureModifierClasses, specVariantAxis } from '../src/api/variant-axes-sources.js';

const fixture = readFileSync(fileURLToPath(new URL('./fixtures/design-templates/dce6.components.html', import.meta.url)), 'utf8');

const screen = {
  screenId: 'screen.policies', screenTitle: '告警策略', stateMachine: {
    entity: '告警策略',
    states: [
      { id: 'draft', label: '草稿', meaning: '尚未提交' },
      { id: 'submitted', label: '已提交', meaning: '等待审批' },
      { id: 'approved', label: '已通过', meaning: '审批通过，生效中', pageState: 'tabs-t2' },
      { id: 'empty', label: '空列表', meaning: '没有任何策略' },
    ],
  },
};

describe('spec coverage (H5 V3 §6)', () => {
  it('ranks explicit mapping over a normalized name match, and lists the rest as missing with their meaning', () => {
    const coverage = computeSpecCoverage(screen, ['tabs-t2', 'data:empty', 'Draft']);
    expect(coverage).toMatchObject({ screenId: 'screen.policies', entity: '告警策略', total: 4 });
    expect(coverage.covered).toEqual([
      { id: 'draft', label: '草稿', pageState: 'Draft', via: 'name' },
      { id: 'approved', label: '已通过', pageState: 'tabs-t2', via: 'explicit' },
      { id: 'empty', label: '空列表', pageState: 'data:empty', via: 'name' },
    ]);
    expect(coverage.missing).toEqual([{ id: 'submitted', label: '已提交', meaning: '等待审批' }]);
    // A label can match too (`空列表` ↔ a page state named by the label), and an explicit mapping to a state the page lost is not covered.
    expect(computeSpecCoverage(screen, ['空列表']).covered.map((c) => c.id)).toEqual(['empty']);
    expect(computeSpecCoverage({ ...screen, stateMachine: { entity: 'x', states: [{ id: 'approved', label: '已通过', meaning: '', pageState: 'gone' }] } }, []).missing.map((c) => c.id)).toEqual(['approved']);
  });

  it('matches a value part only for a single axis:value name, never a combined variant name, and prefers the deliberate single-axis candidate', () => {
    // The review probe: combined grid variants and step ids must not count as spec states.
    const probe = computeSpecCoverage({ screenId: 's', screenTitle: 's', stateMachine: { entity: 'x', states: [
      { id: 'empty', label: '空', meaning: '' }, { id: 'error', label: '错', meaning: '' }, { id: 's1', label: '第一步', meaning: '' }, { id: 'done', label: '完成', meaning: '' },
    ] } }, ['data:empty', 'perm:empty', 'pick-3d814b:all.tabs-ea6d64:error', 'step:s1', 'Done', 'is-done']);
    expect(probe.missing.map((m) => m.id)).toEqual(['error']);
    expect(probe.covered.map((c) => [c.id, c.pageState])).toEqual([['empty', 'data:empty'], ['s1', 'step:s1'], ['done', 'Done']]);
    // Among two names for one state, the promoted single-axis one wins over an unknown declared one.
    const ranked = computeSpecCoverage({ screenId: 's', screenTitle: 's', stateMachine: { entity: 'x', states: [{ id: 'empty', label: '空', meaning: '' }] } }, [
      'data:empty', { state: 'list:empty', source: 'promoted', axes: { list: 'empty' } }, { state: 'a:empty', source: 'promoted', axes: { a: 'empty', b: 'x' } },
    ]);
    expect(ranked.covered[0]!.pageState).toBe('list:empty');
  });

  it('turns coverage into the spec axis: covered states by the page name, missing ones for the agent with the meaning as the brief', () => {
    const axis = specVariantAxis(computeSpecCoverage(screen, ['tabs-t2', 'data:empty']))!;
    expect(axis).toMatchObject({ id: 'spec', source: 'spec', label: '告警策略', selectedByDefault: true });
    expect(axis.values.map((v) => [v.id, v.apply, v.specStateId])).toEqual([
      ['tabs-t2', 'od-state', 'approved'], ['data:empty', 'od-state', 'empty'], ['draft', 'agent', 'draft'], ['submitted', 'agent', 'submitted'],
    ]);
    expect(axis.values[3]!.hint).toBe('等待审批');
    // A lone covered value keeps the page's own state name; a missing one carries the hint into the plan.
    const plan = buildVariantPlan({ file: 'p.html', axes: [axis], selection: [{ id: 'spec', values: ['data:empty', 'submitted'] }] });
    expect(plan.variants.map((v) => [v.state, v.apply])).toEqual([['data:empty', 'od-state'], ['spec:submitted', 'agent']]);
    expect(plan.variants[1]!.hint).toBe('等待审批');
    expect(specVariantAxis(computeSpecCoverage({ ...screen, stateMachine: { entity: 'x', states: [] } }, []))).toBeNull();
  });
});

describe('component variant axes from a fixture (A3, best effort)', () => {
  it('enumerates the modifier classes of fx-buttons: kinds and size, never the is-* states', () => {
    const shape = fixtureModifierClasses(fixture, 'fx-buttons')!;
    expect(shape.tag).toBe('button');
    expect(shape.base).toBe('btn');
    expect(shape.modifiers).toEqual(expect.arrayContaining(['b-primary', 'b-secondary', 'sm']));
    expect(shape.modifiers.some((cls) => cls.startsWith('is-'))).toBe(false);
    // Families: the `b-*` colours are one group; size/other classes never share it.
    const colours = shape.groups.find((group) => group.prefix === 'b')!;
    expect(colours.modifiers).toEqual(expect.arrayContaining(['b-primary', 'b-secondary']));
    expect(colours.modifiers).not.toContain('sm');
    expect(fixtureModifierClasses(fixture, 'fx-nope')).toBeNull();
  });

  it('gives a page button marked data-od-component a low-confidence, off-by-default axis whose values swap the modifier', () => {
    const html = '<body><button data-od-component="core/button" data-od-id="save" class="btn b-primary">保存</button><span data-od-component="core/nothing">x</span></body>';
    const axes = discoverComponentVariantAxes({ html, fixtureHtml: fixture, manifest: { components: [{ name: 'button', lib: 'core', fixture: 'fx-buttons', displayName: '按钮' }, { name: 'nothing', lib: 'core', fixture: null }] } });
    const colour = axes.find((axis) => axis.id.endsWith('-b'))!;
    expect(colour).toMatchObject({ source: 'component', confidence: 'low', selectedByDefault: false, componentRef: 'core/button', elementId: 'save' });
    expect(colour.label).toMatch(/^按钮 \(primary\)/);
    const secondary = [...colour.values, ...(colour.moreValues ?? [])].find((v) => v.id === 'b-secondary')!;
    expect(secondary.op).toMatchObject({ kind: 'class', selector: '[data-od-id="save"]', add: ['b-secondary'] });
    expect((secondary.op as { remove: string[] }).remove).toContain('b-primary');
    // Choosing a size never strips the colour: `sm` lives in another axis whose removes stay in its family.
    for (const axis of axes) for (const value of [...axis.values, ...(axis.moreValues ?? [])]) {
      if (value.id === 'sm') expect((value.op as { remove: string[] }).remove).not.toContain('b-primary');
    }
    expect(discoverComponentVariantAxes({ html, fixtureHtml: fixture, manifest: { components: [] } })).toEqual([]);
  });
});
