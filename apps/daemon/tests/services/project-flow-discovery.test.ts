import { describe, expect, it } from 'vitest';
import { injectVariantStatesScript, normalizePrototypeStateReference } from '@open-design/contracts';
import { discoverProjectFlow, FLOW_DEFAULT_VIEWPORT, normalizeFlowEdgeRequest } from '../../src/services/project-flow-discovery.js';

const ref = (file: string, state: string | null = null) => normalizePrototypeStateReference({ file, state, viewport: FLOW_DEFAULT_VIEWPORT });
const sources = [
  { file: 'pages/list.html', html: '<title>Orders</title><a href="detail.html">Open order</a><a href="detail.html">Open order</a><button onclick="location.href=\'settings.html\'">Settings</button><script>var state = new URLSearchParams(location.search).get("od-state"); if (state === "empty") renderEmpty(); if (state === "drawer-open") openDrawer();</script>' },
  { file: 'pages/detail.html', html: '<title>Order detail</title><a href="list.html">Back</a><a href="list.html?od-state=drawer-open">Drawer</a><a href="https://example.test/help">Help</a><a href="../../escape.html">Bad</a>' },
  { file: 'pages/settings.html', html: '<h1>Settings</h1><a href="list.html">Orders</a>' },
];
describe('actor-supplied Flow discovery', () => {
  it('finds three pages, two declared named states, static navigations, loops and external destinations without duplicate edges', () => {
    const graph = discoverProjectFlow(sources);
    expect(graph.nodes).toHaveLength(5);
    expect(graph.nodes.map(node => node.id)).toEqual(expect.arrayContaining([ref('pages/list.html', 'empty').id, ref('pages/list.html', 'drawer-open').id]));
    expect(graph.nodes.every(node => node.declared)).toBe(true);
    expect(graph.edges).toHaveLength(6);
    expect(graph.edges).toEqual(expect.arrayContaining([
      expect.objectContaining({ from: ref('pages/list.html').id, to: ref('pages/detail.html').id, provenance: 'inferred' }),
      expect.objectContaining({ from: ref('pages/detail.html').id, to: ref('pages/list.html').id }),
      expect.objectContaining({ from: ref('pages/list.html').id, to: ref('pages/settings.html').id }),
      expect.objectContaining({ from: ref('pages/detail.html').id, to: ref('pages/list.html', 'drawer-open').id }),
      expect.objectContaining({ to: null, externalUrl: 'https://example.test/help' }),
    ]));
    expect(JSON.stringify(graph)).not.toContain('escape.html');
  });
  it('keeps identities stable across titles, bytes and input order, and shares the document reference tuple', () => {
    const initial = discoverProjectFlow(sources);
    const updated = discoverProjectFlow([...sources].reverse().map(page => ({ ...page, html: page.html.replace('Orders', 'Updated orders') })));
    expect(updated.nodes.map(node => node.id)).toEqual(initial.nodes.map(node => node.id));
    const viewport = { width: 390, height: 844 };
    const graph = discoverProjectFlow(sources, [{ file: 'docs/orders.html', html: '<figure data-od-snapshot="drawer" data-src="../pages/list.html" data-state="drawer-open" data-viewport="390x844"></figure>' }]);
    expect(graph.nodes).toContainEqual(expect.objectContaining({ ...normalizePrototypeStateReference({ file: 'pages/list.html', state: 'drawer-open', viewport }), declared: true }));
  });
  it('records caller-observed and manual branches while deriving canonical ids and rejecting traversal, credentials and unsupported URLs', () => {
    const from = { ...ref('pages/list.html'), id: 'caller-id-is-ignored' };
    const manual = { from, to: ref('pages/missing.html', 'unknown'), provenance: 'manual' as const, label: 'Unknown branch' };
    const observed = { from, to: ref('pages/detail.html'), provenance: 'observed' as const };
    const graph = discoverProjectFlow(sources, [], [manual, observed, manual]);
    expect(graph.nodes.find(node => node.file === 'pages/missing.html')).toMatchObject({ declared: false });
    expect(graph.edges.filter(edge => edge.provenance === 'manual')).toHaveLength(1);
    expect(graph.edges.filter(edge => edge.provenance === 'observed')).toHaveLength(1);
    expect(JSON.stringify(graph)).not.toContain('caller-id-is-ignored');
    for (const file of ['../escape.html', '/absolute.html', '.git/page.html', 'pages/%2e%2e/page.html']) expect(() => normalizeFlowEdgeRequest({ ...manual, to: { ...manual.to, file } })).toThrow();
    for (const url of ['javascript:alert(1)', 'file:///private/secret', 'https://secret:password@example.test/', 'https://example.test/?access_token=secret', 'https://example.test/?OD-preview-scope=secret', 'https://daemon.test/api/projects/project/preview/private-token/pages/main.html']) expect(() => normalizeFlowEdgeRequest({ from, to: null, externalUrl: url, provenance: 'manual' })).toThrow();
  });
  it('does not execute scripts or invent dynamic targets, recognizes switch states and state-specific markup navigation', () => {
    const graph = discoverProjectFlow([{ file: 'main.html', html: '<section data-od-state="panel"><a href="target.html">Target</a></section><script>let state = new URLSearchParams(location.search).get("od-state"); switch(state){case "done": finish();} location.href = dynamicTarget; window.open("https://example.test/guide"); throw new Error("never execute");</script>' }]);
    expect(graph.nodes.map(node => node.state)).toEqual(expect.arrayContaining([null, 'panel', 'done']));
    expect(graph.edges).toContainEqual(expect.objectContaining({ from: ref('main.html', 'panel').id, to: ref('target.html').id }));
    expect(graph.edges).toContainEqual(expect.objectContaining({ externalUrl: 'https://example.test/guide' }));
    expect(JSON.stringify(graph)).not.toContain('dynamicTarget');
    const secret = discoverProjectFlow([{ file: 'main.html', html: '<a href="https://example.test/?api_key=private">Blocked</a><a href="https://example.test/?section=canvas">Ordinary</a>' }]);
    expect(secret.edges).toHaveLength(1); expect(secret.edges[0]!.externalUrl).toBe('https://example.test/?section=canvas');
  });
  it('keeps a page\'s navigation edges on its default state after two variants are promoted (H5), and lists both states', () => {
    const page = '<html><body><title>Policies</title><nav><a data-od-nav="detail.html">Open</a><a href="settings.html">Settings</a></nav></body></html>';
    const promoted = injectVariantStatesScript(page, [
      { state: 'tabs:t2.pick:all', ops: [{ kind: 'tab', selector: '[role="tab"]:nth-of-type(2)' }] },
      { state: 'tabs:t3.pick:all', ops: [{ kind: 'tab', selector: '[role="tab"]:nth-of-type(3)' }] },
    ]);
    const graph = discoverProjectFlow([{ file: 'policies.html', html: promoted }, { file: 'detail.html', html: '<title>D</title>' }, { file: 'settings.html', html: '<title>S</title>' }]);
    expect(graph.nodes.map(node => node.state)).toEqual(expect.arrayContaining([null, 'tabs:t2.pick:all', 'tabs:t3.pick:all']));
    expect(graph.edges).toContainEqual(expect.objectContaining({ from: ref('policies.html').id, to: ref('detail.html').id, provenance: 'declared' }));
    expect(graph.edges).toContainEqual(expect.objectContaining({ from: ref('policies.html').id, to: ref('settings.html').id }));
    expect(graph.edges.filter(edge => edge.from !== ref('policies.html').id && graph.nodes.find(node => node.id === edge.from)?.file === 'policies.html')).toEqual([]);
  });
  it('bounds node, source-byte and page input sizes before discovery can grow without limit', () => {
    expect(() => discoverProjectFlow(Array.from({ length: 257 }, (_, i) => ({ file: 'page' + i + '.html', html: '' })))).toThrow('page count');
    expect(() => discoverProjectFlow([{ file: 'page.html', html: 'x'.repeat(2 * 1024 * 1024 + 1) }])).toThrow('HTML size');
    expect(() => discoverProjectFlow([{ file: 'page.html', html: Array.from({ length: 256 }, (_, i) => '<div data-od-state="state' + i + '"></div>').join('') }])).toThrow('state count');
  });
  it('accepts every page count the Flow loader accepts (129-256 pages)', () => {
    const graph = discoverProjectFlow(Array.from({ length: 200 }, (_, i) => ({ file: 'page' + i + '.html', html: '' })));
    expect(graph.nodes).toHaveLength(200);
    expect(() => discoverProjectFlow(Array.from({ length: 150 }, (_, i) => ({ file: 'p' + i + '.html', html: '' })), Array.from({ length: 107 }, (_, i) => ({ file: 'd' + i + '.html', html: '' })))).toThrow('page count');
  });
  it('fragment-only links create neither self-loops nor false state edges', () => {
    const graph = discoverProjectFlow([{ file: 'main.html', html: '<a href="#">Top</a><a href="#details">Details</a><section data-od-state="drawer"><a href="#">Close</a><a href="#x">Jump</a></section>' }]);
    expect(graph.nodes.map(node => node.state)).toEqual(expect.arrayContaining([null, 'drawer']));
    expect(graph.edges).toEqual([]);
    const sameFile = discoverProjectFlow([{ file: 'main.html', html: '<a href="main.html#top">Top</a><section data-od-state="drawer"><a href="?od-state=drawer">Self</a><a href="main.html">Reset</a></section>' }]);
    expect(sameFile.edges).toEqual([expect.objectContaining({ from: ref('main.html', 'drawer').id, to: ref('main.html').id })]);
  });
  it('folder links resolve to the folder index page', () => {
    const graph = discoverProjectFlow([
      { file: 'shop/cart.html', html: '<a href="checkout/">Checkout</a><a href="./">Shop home</a><a href="/">Site home</a><a href="../">Up</a><a href="checkout/?od-state=paid">Paid</a>' },
      { file: 'shop/checkout/index.html', html: '<title>Checkout</title>' },
    ]);
    const from = ref('shop/cart.html').id;
    expect(graph.edges).toEqual(expect.arrayContaining([
      expect.objectContaining({ from, to: ref('shop/checkout/index.html').id }),
      expect.objectContaining({ from, to: ref('shop/index.html').id }),
      expect.objectContaining({ from, to: ref('index.html').id }),
      expect.objectContaining({ from, to: ref('shop/checkout/index.html', 'paid').id }),
    ]));
    expect(graph.edges.filter(edge => edge.to === ref('index.html').id)).toHaveLength(2);
    expect(graph.nodes.some(node => node.file === 'shop/checkout' || node.file === 'shop')).toBe(false);
  });
});
