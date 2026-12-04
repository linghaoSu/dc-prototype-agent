// @vitest-environment jsdom
// Finite component/real-built-bridge witness. This is not a native browser or
// GitLab acceptance: provider reads are controlled, product bridges are real.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildWorkspacePermissions, normalizePrototypeStateReference, type ProjectFlowResponse, type WorkspaceCollabContext } from '@open-design/contracts';
import { CollabProvider, type CollabContextValue } from '../../src/collab/collab-context';
import { FileViewer } from '../../src/components/FileViewer';
import * as registry from '../../src/providers/registry';
import * as snapshots from '../../src/providers/spec-snapshots';
import * as flow from '../../src/providers/project-flow';
import { authSessionStore, refreshAuthSession } from '../../src/runtime/auth/use-auth-session';
import type { ProjectFile } from '../../src/types';

const PROJECT = 'document-navigation';
const DOC = 'docs/spec.html';
const HTML = '<!doctype html><html><head><base href="https://author.example.test/"></head><body><h1>Document</h1><figure data-od-snapshot="drawer" data-src="../pages/orders.html" data-state="drawer-open" data-viewport="960x640"><img data-od-snapshot-img src="../od-snapshots/saved.png"><figcaption>Drawer</figcaption></figure></body></html>';
const REFERENCE = normalizePrototypeStateReference({ file: 'pages/orders.html', state: 'drawer-open', viewport: { width: 960, height: 640 } });
const windows: JSDOM[] = [];
const FILE: ProjectFile = { name: DOC, path: DOC, type: 'file', kind: 'html', mime: 'text/html', size: 1024, mtime: 1700000000,
  artifactManifest: { version: 1, kind: 'html', title: 'Document', entry: DOC, renderer: 'html', exports: ['html'] } };

function workspace(): WorkspaceCollabContext {
  return { workspaceId: 'ws-doc-nav', workspaceType: 'team', teamId: 'team-doc-nav', workspaceMemberId: 'member-doc-nav', role: 'member', gitlabAccessLevel: 30, memberStatus: 'active', lifecycleState: 'active', permissions: buildWorkspacePermissions({ role: 'member', gitlabAccessLevel: 30 as const, lifecycleState: 'active' }) };
}
function currentFlow(): ProjectFlowResponse {
  return { version: 1, revision: 'a'.repeat(64), sourceDigest: 'b'.repeat(64), nodes: [{ ...REFERENCE, title: 'Orders', sourceDigest: 'c'.repeat(64), capture: { status: 'fresh', imageUrl: null, capturedDigest: 'c'.repeat(64), capturedAt: 1, error: null } }], edges: [], layout: { revision: 0, positions: {} }, captureAvailable: true, entry: null, observation: { status: 'none' as const, observedAt: null, pages: [] } };
}

async function openDocument(withNavigation = true) {
  const open = vi.fn();
  const context = workspace();
  const scopes = vi.spyOn(registry, 'fetchProjectPreviewBaseHref').mockResolvedValue({ href: `http://localhost:3000/api/projects/${PROJECT}/preview/controlled-scope/docs/`, expiresAt: Date.now() + 60 * 60 * 1000 });
  vi.spyOn(registry, 'fetchProjectFiles').mockResolvedValue([]);
  vi.spyOn(snapshots, 'fetchSpecSnapshotStatus').mockResolvedValue({ doc: DOC, captureAvailable: true, rows: [{ ref: { id: 'drawer', src: REFERENCE.file, state: REFERENCE.state, selector: null, viewport: REFERENCE.viewport }, status: 'fresh', image: 'od-snapshots/saved.png', capturedAt: 1 }] });
  const sync = vi.spyOn(snapshots, 'syncSpecSnapshots').mockRejectedValue(new Error('navigation must not capture'));
  const read = vi.spyOn(flow, 'fetchProjectFlow').mockResolvedValue(currentFlow());
  const edge = vi.spyOn(flow, 'addProjectFlowEdge').mockRejectedValue(new Error('navigation must not record an edge'));
  const layout = vi.spyOn(flow, 'saveProjectFlowLayout').mockRejectedValue(new Error('navigation must not save layout'));
  const capture = vi.spyOn(flow, 'syncProjectFlow').mockRejectedValue(new Error('navigation must not capture Flow'));
  const value: CollabContextValue = { workspaceContext: context, workspaceContextLoading: false, enabled: false, member: null, present: [], publishedVersion: null, syncState: null, viewerOnly: false, writerAuthority: 'allowed', isOwner: false, isEffectiveOwner: false, isSharedNonOwner: false, ownerDisplayName: null, ownerRole: null, refreshPresence: () => {}, checkStatusNow: () => {} };
  // Spread stays well typed on the old component without importing a missing
  // symbol. The old implementation ignores this future optional callback.
  const props = { projectId: PROJECT, projectKind: 'prototype' as const, file: FILE, liveHtml: HTML,
    ...(withNavigation ? { onOpenPrototypeState: open } : {}) };
  const view = render(<CollabProvider value={value}><FileViewer {...props} /></CollabProvider>);
  await waitFor(() => {
    expect(scopes).toHaveBeenCalled();
    expect((screen.getByTestId('artifact-preview-frame') as HTMLIFrameElement).srcdoc).toContain('data-od-spec-snapshot-bridge');
  });
  await act(async () => { await Promise.resolve(); });
  const frame = screen.getByTestId('artifact-preview-frame') as HTMLIFrameElement;
  const dom = new JSDOM(frame.srcdoc, { runScripts: 'outside-only', pretendToBeVisual: true, url: 'about:blank' });
  windows.push(dom);
  const emitted: unknown[] = [];
  const parent = { postMessage: (data: unknown) => { emitted.push(data); window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, origin: 'null', data })); } };
  Object.defineProperty(dom.window, 'parent', { configurable: true, value: parent });
  const hostPosts = vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation(data => {
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', { source: dom.window.parent, origin: window.location.origin, data }));
  });
  for (const selector of ['script[data-od-preview-base-bridge]', 'script[data-od-spec-snapshot-bridge]']) {
    const text = dom.window.document.querySelector(selector)?.textContent;
    expect(text, `must execute actual FileViewer ${selector}`).toBeTruthy();
    dom.window.eval(text!);
  }
  await act(async () => {
    dom.window.document.dispatchEvent(new dom.window.Event('DOMContentLoaded'));
    fireEvent.load(frame);
    const probe = hostPosts.mock.calls.find(([data]) => (data as { type?: string }).type === 'od:srcdoc-transport-ready-probe')?.[0] as { probeId: string } | undefined;
    expect(probe?.probeId).toBeTruthy();
    const generation = frame.srcdoc.match(/data-od-srcdoc-transport-activation>[\s\S]*?var generation = "([^"]+)";/)?.[1];
    expect(generation).toBeTruthy();
    window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, origin: 'null', data: { type: 'od:srcdoc-transport-activated', generation, probeId: probe!.probeId, bodyComplete: true } }));
  });
  await waitFor(() => {
    const nested = dom.window.document.querySelector<HTMLIFrameElement>('[data-od-snapshot="drawer"] iframe');
    expect(nested).not.toBeNull();
    expect(nested!.src).toContain('od-state=drawer-open');
    expect(nested!.style.width).toBe('960px'); expect(nested!.style.height).toBe('640px');
  });
  const rerender = (next: { workspaceActive?: boolean; liveHtml?: string }) => view.rerender(<CollabProvider value={value}><FileViewer {...props} {...next} /></CollabProvider>);
  return { frame, dom, emitted, read, open, sync, edge, layout, capture, rerender };
}

beforeEach(async () => {
  authSessionStore.setFetcher(async () => ({ kind: 'ok', me: { mode: 'multi-user', principal: { kind: 'user', hubUserId: 'doc-nav-A', via: 'cookie', user: { id: 'doc-nav-A', email: 'doc-nav@example.test' } }, isolation: { kind: 'process', sharedProcessAcknowledged: true }, hubOrigin: 'https://hub.example.test', loginPath: '/api/auth/login' } }));
  await refreshAuthSession();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  for (const dom of windows.splice(0)) dom.window.close();
  authSessionStore.reset();
  vi.unstubAllGlobals();
});

describe('mounted document navigation authority fences', () => {
  it('works when a self-hosted HTTP browser has no randomUUID', async () => {
    const original = globalThis.crypto;
    const random = vi.fn(original.getRandomValues.bind(original));
    vi.stubGlobal('crypto', { getRandomValues: random });
    const fixture = await openDocument();
    await act(async () => fixture.dom.window.document.querySelector('figure')!.dispatchEvent(new fixture.dom.window.MouseEvent('click', { bubbles: true })));
    await waitFor(() => expect(fixture.open).toHaveBeenCalledTimes(1));
    expect(random).toHaveBeenCalled();
    const message = fixture.emitted.find(data => (data as { type?: string }).type === 'od:spec-snapshot-open') as { nonce: string };
    expect(message.nonce).toMatch(/^[a-f0-9]{64}$/);
  });
  it('refuses a wrong origin, unrelated Window or previous transport nonce before another GET', async () => {
    const fixture = await openDocument();
    await act(async () => fixture.dom.window.document.querySelector('figure')!.dispatchEvent(new fixture.dom.window.MouseEvent('click', { bubbles: true })));
    await waitFor(() => expect(fixture.open).toHaveBeenCalledTimes(1));
    const data = fixture.emitted.find(data => (data as { type?: string }).type === 'od:spec-snapshot-open');
    fixture.read.mockClear(); fixture.open.mockClear();
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', { source: fixture.frame.contentWindow, origin: 'https://wrong.example.test', data }));
      window.dispatchEvent(new MessageEvent('message', { source: window, origin: 'null', data }));
      window.dispatchEvent(new MessageEvent('message', { source: fixture.frame.contentWindow, origin: 'null', data: { ...(data as object), nonce: '0'.repeat(64) } }));
      await Promise.resolve();
    });
    expect(fixture.read).not.toHaveBeenCalled(); expect(fixture.open).not.toHaveBeenCalled();
  });
  it('drops a real pending FileViewer read when the verified account changes', async () => {
    const fixture = await openDocument();
    vi.spyOn(registry, 'fetchProjectFileText').mockResolvedValue(HTML);
    let finish!: (value: ProjectFlowResponse) => void;
    fixture.read.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    await act(async () => fixture.dom.window.document.querySelector('figure')!.dispatchEvent(new fixture.dom.window.MouseEvent('click', { bubbles: true })));
    expect(fixture.read).toHaveBeenCalledTimes(1);
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: { mode: 'multi-user', principal: { kind: 'user', hubUserId: 'doc-nav-B', via: 'cookie', user: { id: 'doc-nav-B', email: 'other@example.test' } }, isolation: { kind: 'process', sharedProcessAcknowledged: true }, hubOrigin: 'https://hub.example.test', loginPath: '/api/auth/login' } }));
    await act(async () => { await refreshAuthSession(); finish(currentFlow()); await Promise.resolve(); });
    expect(fixture.open).not.toHaveBeenCalled();
    expect(fixture.read).toHaveBeenCalledTimes(1);
    expect(fixture.read.mock.calls[0]![1]!.signal!.aborted).toBe(true);
    expect(fixture.sync).not.toHaveBeenCalled(); expect(fixture.capture).not.toHaveBeenCalled(); expect(fixture.edge).not.toHaveBeenCalled();
  });
  it.each(['hidden', 'document source'] as const)('drops a pending document read after the %s changes', async change => {
    const fixture = await openDocument();
    let finish!: (value: ProjectFlowResponse) => void;
    fixture.read.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    await act(async () => fixture.dom.window.document.querySelector('figure')!.dispatchEvent(new fixture.dom.window.MouseEvent('click', { bubbles: true })));
    expect(fixture.read).toHaveBeenCalledTimes(1);
    await act(async () => fixture.rerender(change === 'hidden' ? { workspaceActive: false } : { liveHtml: HTML.replace('<h1>Document</h1>', '<h1>Changed document</h1>') }));
    await act(async () => { finish(currentFlow()); await Promise.resolve(); });
    expect(fixture.open).not.toHaveBeenCalled();
    expect(fixture.read).toHaveBeenCalledTimes(1);
    expect(fixture.read.mock.calls[0]![1]!.signal!.aborted).toBe(true);
    expect(fixture.sync).not.toHaveBeenCalled(); expect(fixture.capture).not.toHaveBeenCalled(); expect(fixture.edge).not.toHaveBeenCalled();
  });
  it('keeps an ordinary preview caller without author navigation config static', async () => {
    const fixture = await openDocument(false);
    await act(async () => fixture.dom.window.document.querySelector('figure')!.dispatchEvent(new fixture.dom.window.MouseEvent('click', { bubbles: true })));
    expect(fixture.dom.window.document.querySelector('[data-od-spec-open]')).toBeNull();
    expect(fixture.read).not.toHaveBeenCalled(); expect(fixture.open).not.toHaveBeenCalled();
  });
});

describe('document figure current-state navigation', () => {
  it('clicks the actual built bridge figure and opens its exact named tuple after one read', async () => {
    const fixture = await openDocument();
    await act(async () => {
      fixture.dom.window.document.querySelector('[data-od-snapshot="drawer"]')!.dispatchEvent(new fixture.dom.window.MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    console.log('[D1_CAUSAL]', JSON.stringify({ builtBridgeExecuted: true, figureClicked: true, namedLiveFrameReady: true, flowReads: fixture.read.mock.calls.length, opens: fixture.open.mock.calls.length, captureCalls: fixture.sync.mock.calls.length + fixture.capture.mock.calls.length, edgeCalls: fixture.edge.mock.calls.length, layoutCalls: fixture.layout.mock.calls.length }));
    await waitFor(() => expect(fixture.open).toHaveBeenCalledTimes(1));
    expect(fixture.open.mock.calls[0]![0]).toEqual(REFERENCE);
    expect(fixture.open.mock.calls[0]![1]()).toBe(true);
    expect(fixture.read).toHaveBeenCalledTimes(1);
    expect(fixture.read.mock.calls[0]![0]).toBe(PROJECT);
    expect(fixture.sync).not.toHaveBeenCalled(); expect(fixture.capture).not.toHaveBeenCalled();
    expect(fixture.edge).not.toHaveBeenCalled(); expect(fixture.layout).not.toHaveBeenCalled();
  });
});
