import { describe, expect, it } from 'vitest';
import { normalizePrototypeStateReference } from '@open-design/contracts';
import { clampFlowObserveBudget, FLOW_DOM_LINKS_SCRIPT, observeProjectFlow, type FlowProbePage, type FlowProbeSession } from '../../src/services/project-flow-observer.js';

const viewport = { width: 1280, height: 960 };
const page = (file: string) => normalizePrototypeStateReference({ file, state: null, viewport });
type Control = { label: string; navigate?: string; states?: string[]; dialogs?: string[]; throws?: boolean; changes?: boolean };

function session(pages: Record<string, Control[] | 'unloadable'>, options: { onClick?: () => void } = {}) {
  const log: string[] = [];
  const probe: FlowProbeSession = {
    open: async target => {
      const controls = pages[target.file];
      if (controls === 'unloadable' || !controls) throw new Error('timed out loading a Flow page');
      let navigations: string[] = [];
      const value: FlowProbePage = {
        evaluate: async expression => {
          const click = /click\((\d+)/.exec(expression);
          if (!click) return controls.map((control, index) => ({ index, label: control.label, selector: `#c${index}` }));
          const control = controls[Number(click[1])]!;
          log.push(`click ${target.file} ${control.label}`); options.onClick?.();
          if (control.throws) throw new Error('page script failed');
          if (control.navigate) navigations.push(control.navigate);
          const before = { href: `https://preview.test/${target.file}`, states: [], dialogs: [], size: 1 };
          return { before, after: { ...before, states: control.states ?? [], dialogs: control.dialogs ?? [], size: control.changes ? 2 : 1 }, navigations: [] };
        },
        takeNavigations: () => navigations.splice(0),
        reload: async () => { log.push(`reload ${target.file}`); navigations = []; },
        close: async () => { log.push(`close ${target.file}`); },
      };
      return value;
    },
    locate: url => {
      const parsed = new URL(url);
      if (parsed.origin !== 'https://preview.test') return { externalUrl: parsed.href };
      return { file: parsed.pathname.slice(1), state: parsed.searchParams.get('od-state') };
    },
  };
  return { probe, log };
}

describe('Flow click observation', () => {
  it('turns navigations, od-state switches and state-bearing dialogs into observed relations', async () => {
    const { probe, log } = session({ 'list.html': [
      { label: 'Create', navigate: 'https://preview.test/create.html?id=9' },
      { label: 'Filter', states: ['filtered'] },
      { label: 'Delete', dialogs: ['confirm-delete', ''] },
      { label: '返回', navigate: 'https://preview.test/index.html' },
      { label: 'Docs', navigate: 'https://docs.example.test/' },
      { label: 'Noop' },
    ] });
    const [result] = await observeProjectFlow(probe, [page('list.html')]);
    expect(result).toMatchObject({ file: 'list.html', status: 'observed', probed: 6 });
    expect(result!.edges.map(edge => [edge.label, edge.kind, edge.to?.id ?? edge.externalUrl])).toEqual([
      ['Create', 'primary', page('create.html').id],
      ['Filter', 'state', normalizePrototypeStateReference({ file: 'list.html', state: 'filtered', viewport }).id],
      ['Delete', 'state', normalizePrototypeStateReference({ file: 'list.html', state: 'confirm-delete', viewport }).id],
      ['返回', 'back', page('index.html').id],
      ['Docs', 'external', 'https://docs.example.test/'],
    ]);
    expect(result!.edges.every(edge => edge.provenance === 'observed' && edge.from.id === page('list.html').id && edge.trigger?.startsWith('#c'))).toBe(true);
    // Every control that changed the page is restored; the no-op one is not.
    expect(log.filter(entry => entry.startsWith('reload'))).toHaveLength(5);
  });

  it('respects the per-page element budget and the total time budget', async () => {
    const controls = Array.from({ length: 30 }, (_, index) => ({ label: `b${index}` }));
    const budget = clampFlowObserveBudget({ maxElementsPerPage: 3, timeBudgetMs: 5_000 });
    const first = session({ 'a.html': controls });
    expect((await observeProjectFlow(first.probe, [page('a.html')], budget))[0]!.probed).toBe(3);
    let now = 0;
    const timed = session({ 'a.html': controls, 'b.html': controls }, { onClick: () => { now += 2_000; } });
    const results = await observeProjectFlow(timed.probe, [page('a.html'), page('b.html')], { ...budget, maxElementsPerPage: 10 }, () => now);
    expect(results.map(result => [result.file, result.status, result.probed])).toEqual([['a.html', 'partial', 3], ['b.html', 'skipped', 0]]);
    expect(clampFlowObserveBudget({ maxElementsPerPage: 999, timeBudgetMs: 1 })).toMatchObject({ maxElementsPerPage: 40, timeBudgetMs: 1_000 });
  });

  it('degrades a failing control to a skip and a page that will not load to a failure, then keeps going', async () => {
    const { probe, log } = session({ 'a.html': 'unloadable', 'b.html': [{ label: 'Broken', throws: true }, { label: 'Next', navigate: 'https://preview.test/c.html' }] });
    const results = await observeProjectFlow(probe, [page('a.html'), page('b.html')]);
    expect(results[0]).toMatchObject({ file: 'a.html', status: 'failed', edges: [] });
    expect(results[1]).toMatchObject({ file: 'b.html', status: 'observed', probed: 2 });
    expect(results[1]!.edges.map(edge => edge.label)).toEqual(['Next']);
    expect(log).toContain('close b.html');
  });

  it('harvests JS-rendered DOM links (<a href> and [data-od-nav]) without requiring clicks', async () => {
    const probe: FlowProbeSession = {
      open: async () => ({
        evaluate: async (expression: string) => {
          if (expression === FLOW_DOM_LINKS_SCRIPT) {
            return [
              { url: 'https://preview.test/test-create.html', label: '新建测试', selector: 'a.btn', inChrome: false },
              { url: 'https://preview.test/tests.html', label: '返回', selector: 'a.back', inChrome: false },
              { url: 'https://preview.test/templates.html', label: '部署模板库', selector: 'a.nav', inChrome: true },
            ];
          }
          return [];
        },
        takeNavigations: () => [],
        reload: async () => {},
        close: async () => {},
      }),
      locate: (url: string) => {
        const parsed = new URL(url);
        return { file: parsed.pathname.slice(1), state: parsed.searchParams.get('od-state') };
      },
    };
    const [result] = await observeProjectFlow(probe, [page('index.html')]);
    expect(result!.edges.map(edge => [edge.to?.file, edge.label, edge.kind])).toEqual([
      ['test-create.html', '新建测试', 'primary'],
      ['tests.html', '返回', 'back'],
      ['templates.html', '部署模板库', 'global'],
    ]);
  });
});
