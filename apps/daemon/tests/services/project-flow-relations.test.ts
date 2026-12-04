import { describe, expect, it } from 'vitest';
import { normalizePrototypeStateReference } from '@open-design/contracts';
import { discoverProjectFlow, FLOW_DEFAULT_VIEWPORT, flowEdgeIdForRequest } from '../../src/services/project-flow-discovery.js';

const ref = (file: string, state: string | null = null) => normalizePrototypeStateReference({ file, state, viewport: FLOW_DEFAULT_VIEWPORT });
const chrome = '<header class="topbar"><a href="index.html">Home</a><a href="list.html">Orders</a><a href="settings.html">Settings</a></header>'
  + '<nav><a href="index.html">首页</a><a href="list.html">订单</a></nav><footer><a href="about.html">About</a></footer>';
const site = [
  { file: 'index.html', html: `<title>Home</title>${chrome}<main><a href="list.html">Browse orders</a><a href="https://docs.example.test/help" target="_blank">Help</a></main>` },
  { file: 'list.html', html: `<title>Orders</title>${chrome}<main><table>${['vm-001', 'vm-002', 'vm-003', 'vm-004', 'vm-005'].map(id => `<tr><td><a href="detail.html?id=${id}">查看</a></td></tr>`).join('')}</table>`
    + '<a href="#">Top</a><a href="javascript:void(0)">Noop</a><a href="mailto:a@example.test">Mail</a><a href="list.html">Self</a></main>' },
  { file: 'detail.html', html: `<title>Detail</title>${chrome}<main><a href="list.html">返回</a><a href="edit.html" aria-label="Edit order">✎</a></main>` },
  { file: 'edit.html', html: `<title>Edit</title><main><a class="btn-back" href="detail.html">Done</a><a href="detail.html?od-state=saved">Save</a></main>` },
  { file: 'settings.html', html: `<title>Settings</title>${chrome}<main><p>Settings</p></main>` },
  { file: 'about.html', html: '<title>About</title>' },
];
const byPair = (graph: ReturnType<typeof discoverProjectFlow>, from: string, to: string, state: string | null = null) =>
  graph.edges.filter(edge => edge.from === ref(from).id && edge.to === ref(to, state).id);

describe('layered relation discovery', () => {
  it('classifies chrome links as global once per target and keeps the body flow primary', () => {
    const graph = discoverProjectFlow(site);
    // "Orders" in the header and "订单" in the nav are one global relation per page pair.
    // "Orders" in the header and "订单" in the nav, on every page, are one global relation to list.html,
    // drawn from the entry page and counting every link.
    const global = graph.edges.filter(edge => edge.kind === 'global' && edge.to === ref('list.html').id);
    expect(global).toEqual([expect.objectContaining({ from: ref('index.html').id, count: 6 })]);
    expect(graph.edges.filter(edge => edge.kind === 'global')).toHaveLength(4);
    expect(byPair(graph, 'index.html', 'list.html').filter(edge => edge.kind === 'primary')).toEqual([expect.objectContaining({ label: 'Browse orders', provenance: 'inferred' })]);
    expect(graph.edges.filter(edge => edge.kind === 'primary').map(edge => [edge.from, edge.to])).not.toContainEqual([ref('settings.html').id, ref('list.html').id]);
  });

  it('normalizes record query strings to one detail node and folds a table of rows into one counted relation', () => {
    const graph = discoverProjectFlow(site);
    expect(graph.nodes.filter(node => node.file === 'detail.html' && node.state === null)).toHaveLength(1);
    const detail = byPair(graph, 'list.html', 'detail.html');
    expect(detail).toEqual([expect.objectContaining({ label: '查看', kind: 'primary', count: 5 })]);
    expect(JSON.stringify(graph)).not.toContain('vm-00');
  });

  it('drops fragment, javascript:, mailto: and same-page links', () => {
    const graph = discoverProjectFlow(site);
    expect(graph.edges.some(edge => edge.from === ref('list.html').id && edge.to === ref('list.html').id)).toBe(false);
    expect(JSON.stringify(graph.edges)).not.toMatch(/mailto|javascript/);
  });

  it('classifies back, external and state relations and reads labels from aria-label before text', () => {
    const graph = discoverProjectFlow(site);
    expect(byPair(graph, 'detail.html', 'list.html').find(edge => edge.label === '返回')).toMatchObject({ kind: 'back' });
    expect(byPair(graph, 'edit.html', 'detail.html').find(edge => edge.label === 'Done')).toMatchObject({ kind: 'back' });
    expect(byPair(graph, 'detail.html', 'edit.html')).toEqual([expect.objectContaining({ label: 'Edit order', kind: 'primary', trigger: '✎' })]);
    expect(graph.edges.find(edge => edge.externalUrl)).toMatchObject({ kind: 'external', from: ref('index.html').id });
    // An unnamed page-script navigation folds into the named relation to the same target.
    const scripted = discoverProjectFlow([{ file: 'a.html', html: '<main><button onclick="go()">Edit</button><script>function go(){ location.assign("b.html"); }</script></main>' }],
      [], [], { observed: [{ from: ref('a.html'), to: ref('b.html'), label: 'Edit', provenance: 'observed', trigger: 'button' }] });
    expect(scripted.edges).toEqual([expect.objectContaining({ label: 'Edit', provenance: 'observed', count: 2 })]);
    // A form posting back to the list continues the flow; it is not a return.
    const forms = discoverProjectFlow([{ file: 'index.html', html: '<main><a href="create.html">New</a></main>' }, { file: 'create.html', html: '<main><form action="index.html"><button>Create</button></form></main>' }]);
    expect(forms.edges.find(edge => edge.from === ref('create.html').id)).toMatchObject({ label: 'Create', kind: 'primary' });
    // A link into another page's state is a page relation (here a return to the shallower detail page), never a same-page state switch.
    expect(byPair(graph, 'edit.html', 'detail.html', 'saved')).toEqual([expect.objectContaining({ kind: 'back', label: 'Save' })]);
    const states = discoverProjectFlow([{ file: 'main.html', html: '<main><a href="?od-state=empty">Clear</a></main>' }]);
    expect(states.edges).toEqual([expect.objectContaining({ to: ref('main.html', 'empty').id, kind: 'state' })]);
  });

  it('marks a derived link back to a shallower page that links straight to it as back, whatever its label', () => {
    const graph = discoverProjectFlow([
      { file: 'index.html', html: '<main><a href="step.html">Start</a></main>' },
      { file: 'step.html', html: '<main><a href="index.html">Overview</a><a href="done.html">Next</a></main>' },
      { file: 'done.html', html: '<main><a href="index.html">Overview</a></main>' },
    ]);
    expect(byPair(graph, 'step.html', 'index.html')[0]).toMatchObject({ kind: 'back' });
    // done.html is not linked from index.html, so its return is still part of the flow.
    expect(byPair(graph, 'done.html', 'index.html')[0]).toMatchObject({ kind: 'primary' });
    expect(graph.entry).toEqual({ file: 'index.html', source: 'index' });
  });

  it('declared relations win over links to the same target and carry their declared kind and label', () => {
    const graph = discoverProjectFlow([{ file: 'list.html', html: '<main><a href="create.html">New</a><button data-od-nav="create.html?od-state=draft" data-od-nav-label="Create draft">+</button>'
      + '<a href="create.html?od-state=draft">Start a draft</a><a data-od-nav="settings.html" data-od-nav-kind="global" href="settings.html">Gear</a></main>' }]);
    expect(graph.edges.filter(edge => edge.to === ref('create.html', 'draft').id)).toEqual([expect.objectContaining({ provenance: 'declared', label: 'Create draft', count: 2 })]);
    expect(graph.edges.find(edge => edge.to === ref('settings.html').id)).toMatchObject({ provenance: 'declared', kind: 'global' });
    // A link to another target from the same page is untouched.
    expect(graph.edges.find(edge => edge.to === ref('create.html').id)).toMatchObject({ provenance: 'inferred', label: 'New' });
  });

  it('keeps one relation per page, target and label with manual > declared > observed > inferred', () => {
    const page = { file: 'a.html', html: '<main><a href="b.html">Go</a></main>' };
    const observed = { from: ref('a.html'), to: ref('b.html'), label: 'Go', provenance: 'observed' as const, trigger: 'button#go' };
    const graph = discoverProjectFlow([page], [], [], { observed: [observed] });
    expect(graph.edges).toEqual([expect.objectContaining({ provenance: 'observed', count: 2, trigger: 'button#go' })]);
    const manual = discoverProjectFlow([page], [], [{ ...observed, provenance: 'manual', kind: 'back' }], { observed: [observed] });
    expect(manual.edges).toEqual([expect.objectContaining({ provenance: 'manual', kind: 'back', count: 2 })]);
    expect(manual.edges[0]!.id).toBe(graph.edges[0]!.id);
    expect(flowEdgeIdForRequest({ ...observed, provenance: 'manual' })).toBe(graph.edges[0]!.id);
  });

  it('applies hidden, merged and kind overrides by stable relation id and honours a pinned entry', () => {
    const pages = [
      { file: 'a.html', html: '<main><a href="b.html">Open</a><a href="b.html">View</a></main>' },
      { file: 'b.html', html: '<main><a href="c.html">Next</a></main>' },
      { file: 'c.html', html: '' },
    ];
    const plain = discoverProjectFlow(pages);
    const open = plain.edges.find(edge => edge.label === 'Open')!, view = plain.edges.find(edge => edge.label === 'View')!, next = plain.edges.find(edge => edge.label === 'Next')!;
    const graph = discoverProjectFlow(pages, [], [], { entry: 'b.html', overrides: { [view.id]: { mergedInto: open.id }, [next.id]: { hidden: true, kind: 'back' } } });
    expect(graph.edges.find(edge => edge.id === view.id)).toMatchObject({ mergedInto: open.id });
    expect(graph.edges.find(edge => edge.id === open.id)).toMatchObject({ count: 2 });
    expect(graph.edges.find(edge => edge.id === next.id)).toMatchObject({ hidden: true, kind: 'back' });
    expect(graph.entry).toEqual({ file: 'b.html', source: 'manual' });
    expect(plain.entry).toEqual({ file: 'a.html', source: 'graph' });
    // A pin to something that is not a page falls back to automatic.
    expect(discoverProjectFlow(pages, [], [], { entry: 'missing.html' }).entry?.source).toBe('graph');
  });
});
