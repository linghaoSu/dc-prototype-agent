// @vitest-environment jsdom
import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizePrototypeStateReference, type ProjectFlowEdge, type ProjectFlowNode, type ProjectFlowResponse } from '@open-design/contracts';
import { ProjectFlow } from '../../src/components/ProjectFlow';
import { I18nProvider } from '../../src/i18n';
import { authSessionStore } from '../../src/runtime/auth/use-auth-session';
import { setMemorySubject } from '../helpers/memory-auth-session';

const NativeURL = URL;
const viewport = { width: 1280, height: 960 };
const json = (value: unknown, status = 200) => Response.json(value, { status });
const png = () => new Response(new Uint8Array([137, 80, 78, 71]), { headers: { 'Content-Type': 'image/png' } });
const ref = (file: string, state: string | null = null) => normalizePrototypeStateReference({ file, state, viewport });
function node(file: string, title: string, state: string | null = null, image = true): ProjectFlowNode {
  return { ...ref(file, state), title, sourceDigest: 'source', capture: { status: 'fresh', imageUrl: image ? `/api/projects/p/raw/od-snapshots/${title}.png` : null, capturedDigest: `d-${title}-${state}`, capturedAt: 1, error: null } };
}
const edge = (id: string, from: ProjectFlowNode, to: ProjectFlowNode, label: string, kind: ProjectFlowEdge['kind'], extra: Partial<ProjectFlowEdge> = {}): ProjectFlowEdge =>
  ({ id, from: from.id, to: to.id, externalUrl: null, label, provenance: 'inferred', kind, count: 1, trigger: label, ...extra });

function fixture(overrides: Partial<ProjectFlowResponse> = {}): ProjectFlowResponse {
  const home = node('index.html', 'Home'), list = node('list.html', 'Orders'), empty = node('list.html', 'Orders', 'empty'), detail = node('detail.html', 'Detail', null, false);
  return {
    version: 1, revision: 'r1', sourceDigest: 'source', nodes: [home, list, empty, detail],
    edges: [
      edge('edge-open', home, list, 'Browse orders', 'primary', { provenance: 'declared' }),
      edge('edge-row', list, detail, 'View', 'primary', { count: 5 }),
      edge('edge-back', detail, list, 'Back', 'back'),
      edge('edge-nav', detail, home, 'Home', 'global', { count: 2 }),
      edge('edge-state', list, empty, 'Clear', 'state'),
    ],
    layout: { revision: 3, positions: {} }, captureAvailable: true,
    entry: { file: 'index.html', source: 'index' }, observation: { status: 'none', observedAt: null, pages: [] }, ...overrides,
  };
}
interface Request { url: string; method: string; body: Record<string, unknown>; headers: Headers }
function daemon(getData: () => ProjectFlowResponse) {
  const requests: Request[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input), method = init?.method ?? 'GET';
    requests.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {}, headers: new Headers(init?.headers) });
    if (url === '/api/projects/p/flow' && method === 'GET') return json(getData());
    if (url.includes('/raw/')) return png();
    if (url.endsWith('/flow/layout')) return json({ revision: 4, positions: (JSON.parse(String(init!.body)) as { positions: unknown }).positions });
    if (url.endsWith('/flow/edges') || url.endsWith('/flow/entry')) return json(getData());
    if (url.endsWith('/flow/observe')) return json({ ...getData(), observed: [], skipped: [] });
    return json({ error: { code: 'NOT_FOUND', message: 'Not found' } }, 404);
  }));
  return requests;
}
function mount(props: Partial<Parameters<typeof ProjectFlow>[0]> = {}) {
  return render(<I18nProvider initial="en"><ProjectFlow projectId="p" onOpenState={vi.fn()} {...props} /></I18nProvider>);
}
const pageCard = (title: string) => screen.getAllByTitle(new RegExp(`^${title} · `))[0]!;
const edgeLabels = () => [...document.querySelectorAll('.react-flow__edgelabel-renderer [data-kind]')].map(element => `${element.getAttribute('data-kind')}:${element.textContent}`);
const transform = () => (document.querySelector('.react-flow__viewport') as HTMLElement | null)?.style.transform ?? '';

beforeEach(() => {
  authSessionStore.reset(); localStorage.clear();
  vi.stubGlobal('URL', class extends NativeURL { static createObjectURL = vi.fn(() => 'blob:flow-image'); static revokeObjectURL = vi.fn(); });
  // React Flow measures its container and nodes; jsdom has no layout.
  vi.stubGlobal('ResizeObserver', class { constructor(private callback: ResizeObserverCallback) {} observe(target: Element) { this.callback([{ target, contentRect: { x: 0, y: 0, width: 1600, height: 1000 } } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver); } unobserve() {} disconnect() {} });
  vi.stubGlobal('DOMMatrixReadOnly', class { m22: number; constructor(value?: string) { const scale = /scale\(([\d.]+)\)/.exec(value ?? '')?.[1]; this.m22 = scale ? Number(scale) : 1; } });
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(1600);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(1000);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ x: 0, y: 0, left: 0, top: 0, right: 1600, bottom: 1000, width: 1600, height: 1000, toJSON: () => ({}) });
});
afterEach(() => { cleanup(); authSessionStore.reset(); vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear(); });

describe('native Flow canvas', () => {
  it('makes no project reads while identity is cold', () => {
    const requests = daemon(() => fixture()); mount();
    expect(screen.getByRole('status').textContent).toContain('Confirming');
    expect(requests.filter(request => request.url.startsWith('/api/projects/'))).toHaveLength(0);
  });

  it('draws one node per page with variants folded in, the entry marked, and only main-flow relations by default', async () => {
    await setMemorySubject(); const requests = daemon(() => fixture()); mount();
    await screen.findByTestId('flow-canvas');
    await waitFor(() => expect(document.querySelectorAll('.react-flow__node')).toHaveLength(3));
    expect(within(pageCard('Home').closest('.react-flow__node') as HTMLElement).getByText('Entry')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Expand variants' }).textContent).toBe('2 variants');
    await waitFor(() => expect(edgeLabels().sort()).toEqual(['primary:Browse orders', 'primary:View×5']));
    // No iframe and no static reader: the canvas is native.
    expect(document.querySelector('iframe')).toBeNull();
    expect(requests.some(request => request.url.includes('/flow/viewer'))).toBe(false);
    expect(requests.every(request => request.method === 'GET')).toBe(true);
  });

  it('filters relation kinds from the toolbar and remembers the choice', async () => {
    await setMemorySubject(); daemon(() => fixture()); const view = mount();
    await waitFor(() => expect(edgeLabels()).toHaveLength(2));
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    fireEvent.click(screen.getByRole('button', { name: 'Global navigation' }));
    await waitFor(() => expect(edgeLabels().sort()).toEqual(['back:Back', 'global:Home×2', 'primary:Browse orders', 'primary:View×5']));
    fireEvent.click(screen.getByRole('button', { name: 'Main flow' }));
    await waitFor(() => expect(edgeLabels().sort()).toEqual(['back:Back', 'global:Home×2']));
    view.unmount(); mount();
    await waitFor(() => expect(edgeLabels().sort()).toEqual(['back:Back', 'global:Home×2']));
  });

  it('expands a page into its state variants with the state relation between them, then folds them back', async () => {
    await setMemorySubject(); daemon(() => fixture()); mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Expand variants' }));
    await waitFor(() => expect(document.querySelectorAll('.react-flow__node')).toHaveLength(5));
    expect(screen.getByTitle('Orders · empty · 1280 × 960')).toBeTruthy();
    await waitFor(() => expect(edgeLabels()).toContain('state:Clear'));
    fireEvent.click(screen.getByRole('button', { name: 'Collapse variants' }));
    await waitFor(() => expect(document.querySelectorAll('.react-flow__node')).toHaveLength(3));
  });

  it('restores the remembered viewport and fits the view with F', async () => {
    await setMemorySubject(); daemon(() => fixture()); const first = mount();
    await waitFor(() => expect(transform()).toMatch(/scale/));
    // Stored as React Flow's own viewport; there is no second camera.
    const key = Object.keys(localStorage).find(name => name.startsWith('open-design:canvas-view:'))
      ?? 'open-design:canvas-view:' + JSON.stringify([window.location.origin, '', 'local', 'local', 'p', 'flow-canvas']);
    localStorage.setItem(key, JSON.stringify({ version: 1, view: { x: 10, y: 20, zoom: 2 } }));
    first.unmount(); const requests = daemon(() => fixture({ revision: `r${Date.now()}` })); mount();
    await waitFor(() => expect(transform()).toBe('translate(10px,20px) scale(2)'));
    // A reload rebuilds every node; the fit must still run afterwards.
    fireEvent.click(screen.getByRole('button', { name: 'Reload Flow' }));
    await waitFor(() => expect(requests.filter(request => request.url === '/api/projects/p/flow').length).toBeGreaterThan(1));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    fireEvent.keyDown(screen.getByTestId('flow-viewport'), { key: 'f' });
    await waitFor(() => expect(transform()).not.toBe('translate(10px,20px) scale(2)'));
    // Panning and zooming are remembered from React Flow's own move events.
    await waitFor(() => expect(JSON.parse(localStorage.getItem(key)!).view).not.toEqual({ x: 10, y: 20, zoom: 2 }));
  });

  it('saves a nudged page for every state and viewport member through the layout CAS', async () => {
    await setMemorySubject(); const requests = daemon(() => fixture()); mount();
    await waitFor(() => expect(document.querySelectorAll('.react-flow__node')).toHaveLength(3));
    fireEvent.click(pageCard('Orders'));
    fireEvent.keyDown(screen.getByTestId('flow-viewport'), { key: 'ArrowRight', shiftKey: true });
    await waitFor(() => expect(requests.some(request => request.method === 'PUT')).toBe(true), { timeout: 2_000 });
    const put = requests.find(request => request.method === 'PUT')!;
    expect(put.url).toBe('/api/projects/p/flow/layout');
    expect(put.body.expectedRevision).toBe(3);
    const positions = put.body.positions as Record<string, { x: number; y: number }>;
    expect(Object.keys(positions).sort()).toEqual([ref('list.html').id, ref('list.html', 'empty').id].sort());
    expect(positions[ref('list.html').id]).toEqual(positions[ref('list.html', 'empty').id]);
  });

  it('edits a selected relation in the side panel and never deletes a discovered one', async () => {
    await setMemorySubject(); const requests = daemon(() => fixture()); mount();
    await waitFor(() => expect(edgeLabels()).toContain('primary:View×5'));
    fireEvent.click(document.querySelector('.react-flow__edge[data-id="line:edge-row"]')!);
    const panel = await screen.findByRole('complementary', { name: 'Relation' });
    expect(within(panel).getByText('Inferred from links')).toBeTruthy();
    expect(within(panel).queryByRole('button', { name: 'Delete relation' })).toBeNull();
    fireEvent.click(within(panel).getByRole('button', { name: 'Hide relation' }));
    await waitFor(() => expect(requests.find(request => request.method === 'PATCH')?.body).toEqual({ action: 'hide', edgeId: 'edge-row' }));
    fireEvent.keyDown(screen.getByTestId('flow-viewport'), { key: 'Delete' });
    expect(requests.filter(request => request.method === 'PATCH')).toHaveLength(1);
  });

  it('pins the entry from the page menu and opens a page on double-click', async () => {
    await setMemorySubject(); const requests = daemon(() => fixture()), onOpenState = vi.fn(); mount({ onOpenState });
    await waitFor(() => expect(document.querySelectorAll('.react-flow__node')).toHaveLength(3));
    fireEvent.contextMenu(pageCard('Orders'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Set as entry' }));
    await waitFor(() => expect(requests.find(request => request.method === 'PUT')).toMatchObject({ url: '/api/projects/p/flow/entry', body: { file: 'list.html' } }));
    fireEvent.doubleClick(pageCard('Detail'));
    expect(onOpenState).toHaveBeenCalledWith({ id: ref('detail.html').id, file: 'detail.html', state: null, viewport });
  });

  it('loads thumbnails with the session headers and shows the page name when there is no capture', async () => {
    // Development StrictMode replays effect cleanup; the image cache must survive it.
    await setMemorySubject(); const requests = daemon(() => fixture());
    render(<StrictMode><I18nProvider initial="en"><ProjectFlow projectId="p" onOpenState={vi.fn()} /></I18nProvider></StrictMode>);
    await waitFor(() => expect(document.querySelector('.react-flow__node img')?.getAttribute('src')).toBe('blob:flow-image'));
    await waitFor(() => expect(requests.filter(request => request.url.includes('/raw/')).length).toBeGreaterThan(0));
    expect(requests.filter(request => request.url.includes('/raw/')).every(request => !request.url.startsWith('http'))).toBe(true);
    expect(within(pageCard('Detail').closest('.react-flow__node') as HTMLElement).getAllByText('Detail').length).toBeGreaterThan(1);
  });

  it('observes clicks only when switched on, after the static scan is shown', async () => {
    await setMemorySubject(); const requests = daemon(() => fixture()); mount();
    await waitFor(() => expect(edgeLabels()).toHaveLength(2));
    expect(requests.some(request => request.url.endsWith('/observe'))).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Observe clicks' }));
    await waitFor(() => expect(requests.find(request => request.url.endsWith('/observe'))?.body).toEqual({ expectedRevision: 'r1' }));
  });

  it('read-only sessions keep pan and selection but offer no layout, entry or relation writes', async () => {
    await setMemorySubject(); const requests = daemon(() => fixture()); mount({ viewerOnly: true });
    await waitFor(() => expect(document.querySelectorAll('.react-flow__node')).toHaveLength(3));
    fireEvent.click(pageCard('Orders'));
    fireEvent.keyDown(screen.getByTestId('flow-viewport'), { key: 'ArrowRight' });
    fireEvent.contextMenu(pageCard('Orders'));
    expect(screen.queryByRole('menuitem', { name: 'Set as entry' })).toBeNull();
    expect((screen.getByRole('button', { name: 'Re-arrange' }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 700)); });
    expect(requests.every(request => request.method === 'GET')).toBe(true);
  });
});
