import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  VARIANT_EXPANSION_LIMITS,
  buildVariantBridgeScript,
  buildVariantPlan,
  buildVariantStatesScript,
  defaultSelectedAxes,
  discoverPageStates,
  discoverVariantAxes,
  injectVariantStatesScript,
  sampleVariantSelection,
  variantCopyFile,
  variantStateName,
} from '../src/api/variant-expansion.js';

const dce6List = readFileSync(fileURLToPath(new URL('./fixtures/design-templates/dce6.app.html', import.meta.url)), 'utf8');

describe('variant axis discovery (A1)', () => {
  it('gives every axis and value an ASCII id and every full-expansion variant of the dce6 page a distinct state', () => {
    const axes = discoverVariantAxes(dce6List);
    for (const axis of axes) {
      expect(axis.id).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
      for (const value of [...axis.values, ...(axis.moreValues ?? [])]) expect(value.id).toMatch(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
    }
    const plan = buildVariantPlan({ file: 'app.html', axes, selection: axes.slice(0, 3).map((axis) => ({ id: axis.id, values: axis.values.map((v) => v.id) })) });
    expect(plan.variants.length).toBeGreaterThan(0);
    expect(new Set(plan.variants.map((variant) => variant.state)).size).toBe(plan.variants.length);
  });

  it('reads the dce6 alert-policy list page: card tabs and the toolbar dropdowns', () => {
    const axes = discoverVariantAxes(dce6List);
    const tabs = axes.find((axis) => axis.id.startsWith('tabs-'))!;
    expect(tabs).toMatchObject({ label: '告警策略分类', source: 'controls', selectedByDefault: true, elementId: 'policy-tabs' });
    expect(tabs.values.map((value) => value.label)).toEqual(['告警策略', '内置告警策略', '告警模版']);
    expect(tabs.values[1]!.op).toEqual({ kind: 'tab', selector: '[data-od-id="policy-tabs"] div [role="tab"]:nth-of-type(2)' });

    const cluster = axes.find((axis) => axis.label === '集群')!;
    expect(cluster).toMatchObject({ source: 'controls', elementId: 'filter-cluster' });
    expect(cluster.values.map((value) => value.label)).toEqual(['全部集群', 'sample-central', 'sample-dev', 'sample-edge']);
    expect(cluster.values[1]!.op).toMatchObject({ kind: 'pick', trigger: '[data-od-id="filter-cluster"] button' });
    // No code words leak into designer-facing labels.
    for (const axis of axes) expect(axis.label).not.toMatch(/^[a-z-]+$|sel-|data-/);
  });

  it('reads native selects, checkboxes, switches and radio groups with their labels', () => {
    const html = `<body>
      <label for="s">数据量</label><select id="s"><option value="empty">空</option><option value="few">少量</option><option value="many" selected>很多</option><option>分页</option><option>超多</option></select>
      <label><input type="checkbox" data-od-id="ro"> 只读</label>
      <button role="switch" aria-checked="false" aria-label="深色模式"></button>
      <fieldset><legend>权限</legend><label><input type="radio" name="perm" value="admin">管理员</label><label><input type="radio" name="perm" value="viewer">观察者</label></fieldset>
      <style>select{}</style><script>var x = '<select>';</script>
    </body>`;
    const axes = discoverVariantAxes(html);
    expect(axes.map((axis) => [axis.label, axis.source, axis.values.length, axis.moreValues?.length ?? 0])).toEqual([
      ['数据量', 'controls', 4, 1],
      ['只读', 'controls', 2, 0],
      ['深色模式', 'controls', 2, 0],
      ['权限', 'controls', 2, 0],
    ]);
    expect(axes[0]!.values[0]!.op).toEqual({ kind: 'select', selector: '#s', value: 'empty' });
    expect(axes[1]!).toMatchObject({ elementId: 'ro', selectedByDefault: false });
    expect(axes[1]!.values[0]!.op).toEqual({ kind: 'check', selector: '[data-od-id="ro"]', checked: true });
    expect(axes[3]!.values.map((value) => value.id)).toEqual(['admin', 'viewer']);
  });

  it('turns declared page states into a page-state axis that outranks controls, and appends manual axes', () => {
    const axes = discoverVariantAxes('<body><select id="a"><option>1</option><option>2</option></select></body>', {
      pageStates: ['empty', 'loading', 'bad name!'],
      manualAxes: [{ id: 'theme', label: '主题', source: 'manual', selectedByDefault: false, values: [{ id: 'dark', label: '深色', apply: 'dom', op: { kind: 'class', selector: 'html', add: ['dark'] } }] }],
    });
    expect(axes[0]).toMatchObject({ id: 'page-state', source: 'page-state', values: [{ id: 'empty', apply: 'od-state' }, { id: 'loading', apply: 'od-state' }] });
    expect(axes.at(-1)).toMatchObject({ id: 'theme', source: 'manual' });
    expect(defaultSelectedAxes(axes)).toEqual(['page-state', expect.stringMatching(/^select-/)]);
  });

  it('discovers page states from attributes, script comparisons and a promoted states table', () => {
    const html = `<body data-od-state="empty loading"><script>
      var s = new URLSearchParams(location.search).get('od-state');
      if (s === 'drawer-open') open(); switch (s) { case 'error': break; }
    </script>${buildVariantStatesScript([{ state: 'a:b', ops: [{ kind: 'select', selector: '#d', value: 'x' }] }])}</body>`;
    expect(discoverPageStates(html).sort()).toEqual(['a:b', 'drawer-open', 'empty', 'error', 'loading']);
    // Op literals inside the promoted table are never mistaken for states.
    expect(discoverPageStates(html)).not.toContain('select');
  });
});

describe('variant naming and plan', () => {
  it('names a variant from its axis values, od-state legal, with a hash past 64 chars', () => {
    expect(variantStateName({ data: 'empty', perm: 'readonly' })).toBe('data:empty.perm:readonly');
    expect(variantStateName({ 'page-state': 'empty' }, 'page-state')).toBe('empty');
    expect(variantStateName({ 'select-数据量': '很多', 'tabs-告警策略分类': '内置告警策略' })).toMatch(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/u);
    // Non-ASCII labels of equal length must not collapse into one name.
    expect(variantStateName({ a: '全部' })).not.toBe(variantStateName({ a: '启用' }));
    expect(variantStateName({ tabs: '告警策略' })).not.toBe(variantStateName({ tabs: '告警模版' }));
    const long = variantStateName({ ['a'.repeat(40)]: 'b'.repeat(40) });
    expect(long).toHaveLength(64);
    expect(long).toMatch(/-[0-9a-f]{8}$/);
  });

  it('builds the Cartesian plan with rows/cols/tabs axes and keeps ops per variant', () => {
    const axes = discoverVariantAxes(`<body>
      <label for="d">数据量</label><select id="d"><option value="empty">空</option><option value="many">多</option></select>
      <label><input type="checkbox" id="ro"> 只读</label>
    </body>`);
    const plan = buildVariantPlan({ file: 'list.html', axes, selection: [{ id: axes[0]!.id, values: ['empty', 'many'] }, { id: axes[1]!.id, values: ['on', 'off'] }] });
    expect(plan.layout).toEqual({ rowsAxis: axes[0]!.id, colsAxis: axes[1]!.id });
    expect(plan.variants).toHaveLength(4);
    expect(plan.variants[0]).toMatchObject({ apply: 'dom', label: '空 · 开' });
    expect(plan.variants[0]!.ops).toEqual([{ kind: 'select', selector: '#d', value: 'empty' }, { kind: 'check', selector: '#ro', checked: true }]);
    expect(plan.overflow).toBeUndefined();
  });

  it('groups by the first axis when the product exceeds the cap, refuses past the hard cap, and samples', () => {
    const big = (id: string, n: number) => ({ id, label: id, source: 'controls' as const, selectedByDefault: true, values: Array.from({ length: n }, (_, i) => ({ id: `v${i}`, label: `v${i}`, apply: 'dom' as const })) });
    const axes = [big('a', 4), big('b', 4), big('c', 4)];
    const plan = buildVariantPlan({ file: 'p.html', axes, selection: axes.map((axis) => ({ id: axis.id, values: axis.values.map((v) => v.id) })) });
    expect(plan.variants).toHaveLength(64);
    expect(plan.overflow).toEqual({ total: 64, cap: VARIANT_EXPANSION_LIMITS.variants, suggestion: 'group' });
    expect(plan.groups).toHaveLength(4);
    expect(plan.groups![0]).toMatchObject({ fixed: { a: 'v0' }, label: 'a：v0' });
    expect(plan.groups![0]!.variants).toHaveLength(16);

    const over = buildVariantPlan({ file: 'p.html', axes: [big('a', 5), big('b', 5), big('c', 5)], selection: [{ id: 'a', values: ['v0', 'v1', 'v2', 'v3', 'v4'] }, { id: 'b', values: ['v0', 'v1', 'v2', 'v3', 'v4'] }, { id: 'c', values: ['v0', 'v1', 'v2', 'v3', 'v4'] }] });
    expect(over.variants).toEqual([]);
    expect(over.overflow).toMatchObject({ total: 125, suggestion: 'too-many' });

    expect(sampleVariantSelection([{ id: 'a', values: ['1', '2', '3', '4', '5'] }])).toEqual([{ id: 'a', values: ['1', '3', '5'] }]);
  });
});

describe('promote to page state', () => {
  it('appends a replayable states script that declares its states itself, leaves <body> alone, and replaces an older block', () => {
    const once = injectVariantStatesScript('<html><body class="x"><main></main></body></html>', [{ state: 'data:empty', ops: [{ kind: 'select', selector: '#d', value: 'empty' }] }]);
    // `data-od-state` on <body> would re-home every Flow edge; the script's own `switch` is the declaration.
    expect(once).toContain('<body class="x">');
    expect(once).not.toContain('data-od-state=');
    expect(once).toContain('<script data-od-variant-states>');
    expect(once).toContain('switch (state) { case "data:empty": break; default: return; }');
    expect(once.indexOf('<script data-od-variant-states>')).toBeLessThan(once.indexOf('</body>'));
    expect(discoverPageStates(once)).toContain('data:empty');
    const twice = injectVariantStatesScript(once, [{ state: 'data:empty', ops: [] }, { state: 'ro:on', ops: [] }]);
    expect(twice.match(/data-od-variant-states/g)).toHaveLength(1);
    expect(discoverPageStates(twice).sort()).toEqual(['data:empty', 'ro:on']);
    // A `</script>` inside an op's text cannot close the block early.
    const hostile = buildVariantStatesScript([{ state: 's', ops: [{ kind: 'text', selector: 'h1', text: '</script><img src=x>' }] }]);
    expect(hostile.match(/<\/script>/g)).toHaveLength(1);
  });
});

describe('copy-page file names', () => {
  it('keep ASCII names and hash whatever a name loses, so distinct states never share a file', () => {
    expect(variantCopyFile('pages/list.html', 'empty')).toBe('pages/list.variants/empty.html');
    expect(variantCopyFile('pages/list.html', 'a:b.c')).not.toBe(variantCopyFile('pages/list.html', 'a-b-c'));
    expect(variantCopyFile('pages/list.html', 'x:y')).not.toBe(variantCopyFile('pages/list.html', 'x.y'));
    expect(variantCopyFile('list.html', 'tabs:t2.pick:all')).toMatch(/^list\.variants\/tabs-t2-pick-all-[0-9a-f]{6}\.html$/);
  });
});

describe('emitted apply scripts', () => {
  // The scripts are authored inside template literals, where `\\(` and `\\s`
  // silently lose their backslash; the regex that recognises the dropdown
  // selector must survive emission or every `pick` op reports "missing".
  function listboxRegex(script: string): RegExp {
    const literal = /var m = (\/\^@listbox-after.*?\/)\.exec\(sel\)/.exec(script)?.[1];
    expect(literal).toBeDefined();
    return new Function(`return ${literal}`)() as RegExp;
  }
  it('recognise the @listbox-after selector the plan emits for dropdown picks', () => {
    const axes = discoverVariantAxes(dce6List);
    const cluster = axes.find((axis) => axis.label === '集群')!;
    const plan = buildVariantPlan({ file: 'app.html', axes, selection: [{ id: cluster.id, values: [cluster.values[1]!.id] }] });
    const pick = plan.variants[0]!.ops!.find((op) => op.kind === 'pick')!;
    for (const script of [buildVariantBridgeScript(), buildVariantStatesScript([{ state: 's', ops: [pick] }])]) {
      const m = listboxRegex(script).exec(pick.selector);
      expect(m?.[1]).toBe('[data-od-id="filter-cluster"] button');
      expect(m?.[2]).toBe('[role="option"]:nth-of-type(2)');
    }
  });
});
