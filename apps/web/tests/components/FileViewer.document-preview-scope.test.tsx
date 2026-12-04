// @vitest-environment jsdom

// Component causal witness, not a native expiry test. Use the existing one-hour
// preview lifetime and 55-minute renewal seam. The real FileViewer sends mode /
// base messages into its injected production bridges, which create nested DOM
// iframes. No product API routes or global fetch implementation are replaced.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildWorkspacePermissions,
  type SpecSnapshotStatusResponse,
  type WorkspaceCollabContext,
} from '@open-design/contracts';
import { CollabProvider, type CollabContextValue } from '../../src/collab/collab-context';
import { installPreviewIframeMessageObserver } from '../../src/observability/iframe-error';
import { FileViewer } from '../../src/components/FileViewer';
import * as registry from '../../src/providers/registry';
import * as snapshots from '../../src/providers/spec-snapshots';
import { authSessionStore, refreshAuthSession } from '../../src/runtime/auth/use-auth-session';
import type { ProjectFile } from '../../src/types';

const START_TIME = new Date('2026-08-20T10:00:00Z').getTime();
const SCOPE_TTL_MS = 60 * 60 * 1000;
const RENEW_MARGIN_MS = 5 * 60 * 1000;
const PROJECT_ID = 'doc-scope-project';
const DOC = 'docs/spec.html';
const AUTHORED_BASE = 'https://author.example.test/reference/';
const bridgeWindows: JSDOM[] = [];

const file: ProjectFile = {
  name: DOC, path: DOC, type: 'file', kind: 'html', mime: 'text/html',
  size: 1024, mtime: 1710000000,
  artifactManifest: { version: 1, kind: 'html', title: 'Spec', entry: DOC, renderer: 'html', exports: ['html'] },
};

function docHtml(authoredBase = false): string {
  return `<!doctype html><html><head>${authoredBase ? `<base href="${AUTHORED_BASE}">` : ''}</head><body>
    <h1>Frozen and live document</h1>
    <figure data-od-snapshot="default" data-src="../pages/list.html" data-viewport="1440x900">
      <img data-od-snapshot-img src="../od-snapshots/default.png"><figcaption>Default</figcaption>
    </figure>
    <figure data-od-snapshot="drawer" data-src="../pages/detail.html" data-state="drawer-open" data-viewport="960x640">
      <img data-od-snapshot-img src="../od-snapshots/drawer.png"><figcaption>Drawer</figcaption>
    </figure>
  </body></html>`;
}

function workspace(): WorkspaceCollabContext {
  return {
    workspaceId: 'ws-doc', workspaceType: 'team', teamId: 'team-doc', workspaceMemberId: 'member-doc',
    role: 'member', gitlabAccessLevel: 30, memberStatus: 'active', lifecycleState: 'active', permissions: buildWorkspacePermissions({ role: 'member', gitlabAccessLevel: 30 as const, lifecycleState: 'active' }),
  };
}

function renderDocument(authoredBase = false) {
  const value: CollabContextValue = {
    workspaceContext: workspace(), workspaceContextLoading: false, enabled: false, member: null, present: [],
    publishedVersion: null, syncState: null, viewerOnly: false, writerAuthority: 'allowed', isOwner: false,
    isEffectiveOwner: false, isSharedNonOwner: false, ownerDisplayName: null, ownerRole: null,
    refreshPresence: () => {}, checkStatusNow: () => {},
  };
  return render(<CollabProvider value={value}>
    <FileViewer projectId={PROJECT_ID} projectKind="prototype" file={file} liveHtml={docHtml(authoredBase)} />
  </CollabProvider>);
}

function scopeFixture() {
  let minted = 0;
  const expiry = new Map<string, number>();
  const renewed: string[] = [];
  const mint = vi.spyOn(registry, 'fetchProjectPreviewBaseHref').mockImplementation(async (projectId, name) => {
    expect(projectId).toBe(PROJECT_ID);
    expect(name).toBe(DOC);
    const href = `http://localhost:3000/api/projects/${PROJECT_ID}/preview/doc-scope-${++minted}/docs/`;
    const expiresAt = Date.now() + SCOPE_TTL_MS;
    expiry.set(href, expiresAt);
    return { href, expiresAt };
  });
  vi.spyOn(registry, 'renewProjectPreviewBaseScope').mockImplementation(async (projectId, href) => {
    expect(projectId).toBe(PROJECT_ID);
    renewed.push(href);
    if ((expiry.get(href) ?? 0) <= Date.now()) return null;
    const expiresAt = Date.now() + SCOPE_TTL_MS;
    expiry.set(href, expiresAt);
    return expiresAt;
  });
  vi.spyOn(registry, 'fetchProjectFiles').mockResolvedValue([]);
  const status: SpecSnapshotStatusResponse = {
    doc: DOC, captureAvailable: true,
    rows: [
      { ref: { id: 'default', src: 'pages/list.html', state: null, selector: null, viewport: { width: 1440, height: 900 } }, status: 'fresh', image: 'od-snapshots/default.png', capturedAt: START_TIME },
      { ref: { id: 'drawer', src: 'pages/detail.html', state: 'drawer-open', selector: null, viewport: { width: 960, height: 640 } }, status: 'fresh', image: 'od-snapshots/drawer.png', capturedAt: START_TIME },
    ],
  };
  vi.spyOn(snapshots, 'fetchSpecSnapshotStatus').mockResolvedValue(status);
  const sync = vi.spyOn(snapshots, 'syncSpecSnapshots').mockRejectedValue(new Error('This preview-only workflow must never capture'));
  return {
    mint, renewed, sync,
    loseScopes: () => expiry.clear(),
    scopeFor: (url: string) => [...expiry.keys()].find(href => url.startsWith(href.slice(0, -'docs/'.length))) ?? null,
    live: (url: string) => [...expiry].some(([href, expiresAt]) => url.startsWith(href.slice(0, -'docs/'.length)) && expiresAt > Date.now()),
  };
}

/**
 * JSDOM does not execute iframe.srcdoc. Forward the actual host postMessage
 * payloads to a separate JSDOM document running ONLY the two production bridges
 * extracted from FileViewer's generated srcdoc. The shim labels both directions
 * with the rendered iframe's identity; it does not generate mode/root payloads.
 */
async function mountDocumentBridge(frame: HTMLIFrameElement) {
  const dom = new JSDOM(frame.srcdoc, { runScripts: 'outside-only', pretendToBeVisual: true, url: 'about:blank' });
  bridgeWindows.push(dom);
  const host = {
    postMessage: (data: unknown) => window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, data })),
  };
  Object.defineProperty(dom.window, 'parent', { configurable: true, value: host });
  const post = vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation((data) => {
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', { source: dom.window.parent, data }));
  });
  for (const selector of ['script[data-od-preview-base-bridge]', 'script[data-od-spec-snapshot-bridge]']) {
    const script = dom.window.document.querySelector(selector)?.textContent;
    expect(script, `FileViewer must inject the production ${selector}`).toBeTruthy();
    dom.window.eval(script!);
  }
  await act(async () => {
    dom.window.document.dispatchEvent(new dom.window.Event('DOMContentLoaded'));
    fireEvent.load(frame);
    const probe = post.mock.calls.find(([message]) => (message as { type?: string }).type === 'od:srcdoc-transport-ready-probe')?.[0] as { probeId?: string } | undefined;
    expect(probe?.probeId).toBeTruthy();
    const generation = frame.srcdoc.match(/data-od-srcdoc-transport-activation>[\s\S]*?var generation = "([^"]+)";/)?.[1];
    expect(generation).toBeTruthy();
    window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, data: {
      type: 'od:srcdoc-transport-activated', generation, probeId: probe!.probeId, bodyComplete: true,
    } }));
  });
  const nested = (id = 'drawer') => dom.window.document.querySelector<HTMLIFrameElement>(`figure[data-od-snapshot="${id}"] iframe`);
  await waitFor(() => expect(nested()).not.toBeNull());
  return { dom, post, nested };
}

async function openDocument(authoredBase = false) {
  const scopes = scopeFixture();
  renderDocument(authoredBase);
  await waitFor(() => {
    expect(scopes.mint).toHaveBeenCalled();
    expect(screen.getByTestId('spec-snapshot-bar')).toBeTruthy();
    expect((screen.getByTestId('artifact-preview-frame') as HTMLIFrameElement).srcdoc).toContain('data-od-spec-snapshot-bridge');
  });
  // Let both initial asynchronous scope effects settle before observing the
  // document. No assertion assumes which effect minted scope A or B first.
  await act(async () => { await Promise.resolve(); });
  const frame = screen.getByTestId('artifact-preview-frame') as HTMLIFrameElement;
  return { scopes, frame, ...await mountDocumentBridge(frame) };
}

beforeEach(async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(START_TIME);
  authSessionStore.setFetcher(async () => ({ kind: 'ok', me: {
    mode: 'multi-user', principal: { kind: 'user', hubUserId: 'doc-user', via: 'cookie', user: { id: 'doc-user', email: 'doc@example.test' } },
    isolation: { kind: 'process', sharedProcessAcknowledged: true }, hubOrigin: 'https://hub.example.test', loginPath: '/api/auth/login',
  } }));
  await refreshAuthSession();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  for (const dom of bridgeWindows.splice(0)) dom.window.close();
  vi.useRealTimers();
  authSessionStore.reset();
});

describe('document Live preview scope lifetime', () => {
  it('runs the real bridge with exact named state/viewport and preserves Frozen without sync', async () => {
    const { scopes, dom, nested } = await openDocument();
    const initialImages = [...dom.window.document.querySelectorAll('img[data-od-snapshot-img]')].map(img => img.getAttribute('src'));
    expect(nested()!.src).toContain('/pages/detail.html?od-state=drawer-open');
    expect(nested()!.style.width).toBe('960px');
    expect(nested()!.style.height).toBe('640px');
    expect(scopes.live(nested()!.src)).toBe(true);
    fireEvent.click(screen.getByRole('radio', { name: 'Frozen' }));
    expect(nested()).toBeNull();
    expect([...dom.window.document.querySelectorAll('img[data-od-snapshot-img]')].map(img => img.getAttribute('src'))).toEqual(initialImages);
    expect([...dom.window.document.querySelectorAll<HTMLImageElement>('img[data-od-snapshot-img]')].every(img => img.style.display === '')).toBe(true);
    expect(scopes.sync).not.toHaveBeenCalled();
  });

  it.each([false, true])('keeps a newly mounted Live frame authorized after one hour (authored base: %s)', async (authoredBase) => {
    const { scopes, dom, nested } = await openDocument(authoredBase);
    const originalBase = dom.window.document.querySelector('base')!.getAttribute('href');
    const originalScope = scopes.scopeFor(nested()!.src);
    expect(originalScope).not.toBeNull();
    expect(scopes.live(nested()!.src)).toBe(true);
    if (authoredBase) expect(originalBase).toBe(AUTHORED_BASE);
    await act(async () => { await vi.advanceTimersByTimeAsync(SCOPE_TTL_MS - RENEW_MARGIN_MS); });
    await act(async () => { await vi.advanceTimersByTimeAsync(RENEW_MARGIN_MS + 1); });
    fireEvent.click(screen.getByRole('radio', { name: 'Frozen' }));
    expect(nested()).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'Live' }));
    expect(nested()).not.toBeNull();
    if (authoredBase) expect(dom.window.document.querySelector('base')!.getAttribute('href')).toBe(AUTHORED_BASE);
    expect(scopes.sync).not.toHaveBeenCalled();
    expect(scopes.live(nested()!.src), `Live nested URL ${nested()!.src} must use an unexpired scope; renewed=${scopes.renewed.join(',')}, original=${originalScope}`).toBe(true);
  });

  it('uses a reminted scope in the existing Live document when the daemon loses its scopes', async () => {
    const { scopes, frame, dom, nested } = await openDocument();
    const oldLiveUrl = nested()!.src;
    const hostSrcdoc = frame.srcdoc;
    scopes.loseScopes();
    await act(async () => { await vi.advanceTimersByTimeAsync(SCOPE_TTL_MS - RENEW_MARGIN_MS); });
    expect(scopes.renewed).toHaveLength(1);
    expect(screen.getByTestId('artifact-preview-frame')).toBe(frame);
    expect(frame.srcdoc).toBe(hostSrcdoc);
    const currentBase = dom.window.document.querySelector('base')!.getAttribute('href')!;
    expect(scopes.live(currentBase), 'the existing formal base-remint mechanism must have succeeded').toBe(true);
    expect(scopes.live(oldLiveUrl)).toBe(false);
    expect(scopes.sync).not.toHaveBeenCalled();
    expect(scopes.live(nested()!.src), `nested URL ${nested()!.src} must follow the recovered formal scope ${currentBase}`).toBe(true);
  });
});

// A daemon restart (a deploy) forgets every scope at once. Waiting for the
// renewal near expiry left a document rebuilt on the dead scope — the agent
// rewrote the page — without any of its stylesheets, scripts or images for up
// to 55 minutes (linghaoSu/open-design: the GitLab team project whose preview
// stuck on "正在载入工作空间与本地资源…"). The bridge's own subresource failure
// is the signal: the host checks the scope at once and rebuilds the document.
describe('preview scope lost to a daemon restart', () => {
  it('a subresource refused under the lost scope rebuilds the document on a fresh scope, without waiting for renewal', async () => {
    const teardownObserver = installPreviewIframeMessageObserver();
    try {
      const { scopes, frame } = await openDocument();
      const deadBase = frame.srcdoc.match(/<base href="([^"]+)" data-od-project-preview-base/)?.[1];
      expect(deadBase, 'the document is built on a minted scope').toBeTruthy();
      const mintsBefore = scopes.mint.mock.calls.length;
      scopes.loseScopes();
      await act(async () => {
        window.dispatchEvent(new MessageEvent('message', {
          source: frame.contentWindow,
          data: { type: 'od:preview-observability', version: 1, event: 'resource_error', resource_tag: 'script', resource_url: `${deadBase}../shared/data.js` },
        }));
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(scopes.renewed.length, 'the scope is checked right away, not at its renewal time').toBeGreaterThanOrEqual(1);
      expect(scopes.mint.mock.calls.length).toBeGreaterThan(mintsBefore);
      await waitFor(() => {
        const current = screen.getByTestId('artifact-preview-frame') as HTMLIFrameElement;
        const base = current.srcdoc.match(/<base href="([^"]+)" data-od-project-preview-base/)?.[1];
        expect(base).toBeTruthy();
        expect(scopes.live(base!), `rebuilt document base ${base} must be a live scope`).toBe(true);
      });
    } finally {
      teardownObserver();
    }
  });

  const failResource = async (frameNow: HTMLIFrameElement, url: string) => {
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', {
        source: frameNow.contentWindow,
        data: { type: 'od:preview-observability', version: 1, event: 'resource_error', resource_tag: 'img', resource_url: url },
      }));
      await vi.advanceTimersByTimeAsync(1_000);
    });
  };
  const currentBase = () => (screen.getByTestId('artifact-preview-frame') as HTMLIFrameElement).srcdoc.match(/<base href="([^"]+)" data-od-project-preview-base/)?.[1]!;

  it('#68: a refused renewal (403: the scope may still be alive) with a missing file neither remints nor rebuilds', async () => {
    const teardownObserver = installPreviewIframeMessageObserver();
    try {
      const { scopes, frame } = await openDocument();
      const renew = vi.spyOn(registry, 'renewProjectPreviewBaseScope').mockResolvedValue('refused');
      const srcdoc = frame.srcdoc;
      const mintsBefore = scopes.mint.mock.calls.length;
      for (let i = 0; i < 5; i += 1) {
        await failResource(screen.getByTestId('artifact-preview-frame') as HTMLIFrameElement, `${currentBase()}missing.png`);
      }
      expect(renew).toHaveBeenCalled();
      expect(scopes.mint.mock.calls.length).toBe(mintsBefore);
      expect((screen.getByTestId('artifact-preview-frame') as HTMLIFrameElement).srcdoc).toBe(srcdoc);
    } finally {
      teardownObserver();
    }
  });

  it('#68: a document whose fresh scope keeps failing is rebuilt at most once per interval', async () => {
    const teardownObserver = installPreviewIframeMessageObserver();
    try {
      const { scopes } = await openDocument();
      // Every renewal answers "not found", every mint succeeds: the shape of
      // the loop the review reproduced (a missing file → remint → rebuild → …).
      vi.spyOn(registry, 'renewProjectPreviewBaseScope').mockResolvedValue(null);
      const mintsBefore = scopes.mint.mock.calls.length;
      for (let i = 0; i < 5; i += 1) {
        await failResource(screen.getByTestId('artifact-preview-frame') as HTMLIFrameElement, `${currentBase()}missing.png`);
      }
      expect(scopes.mint.mock.calls.length - mintsBefore).toBe(1);
      // After the interval the next lost-scope failure may rebuild again.
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      await failResource(screen.getByTestId('artifact-preview-frame') as HTMLIFrameElement, `${currentBase()}missing.png`);
      expect(scopes.mint.mock.calls.length - mintsBefore).toBeGreaterThanOrEqual(2);
    } finally {
      teardownObserver();
    }
  });

  it('a failed resource under a live scope (a genuinely missing file) neither remints nor rebuilds', async () => {
    const teardownObserver = installPreviewIframeMessageObserver();
    try {
      const { scopes, frame } = await openDocument();
      const base = frame.srcdoc.match(/<base href="([^"]+)" data-od-project-preview-base/)?.[1]!;
      const srcdoc = frame.srcdoc;
      const mintsBefore = scopes.mint.mock.calls.length;
      await act(async () => {
        window.dispatchEvent(new MessageEvent('message', {
          source: frame.contentWindow,
          data: { type: 'od:preview-observability', version: 1, event: 'resource_error', resource_tag: 'img', resource_url: `${base}missing.png` },
        }));
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(scopes.renewed).toHaveLength(1);
      expect(scopes.mint.mock.calls.length).toBe(mintsBefore);
      expect((screen.getByTestId('artifact-preview-frame') as HTMLIFrameElement).srcdoc).toBe(srcdoc);
    } finally {
      teardownObserver();
    }
  });
});

describe('scoped preview base minting', () => {
  function flakyMint(failures: number) {
    const scopeHref = `http://localhost:3000/api/projects/${PROJECT_ID}/preview/late-scope/docs/`;
    let calls = 0;
    const mint = vi.spyOn(registry, 'fetchProjectPreviewBaseHref').mockImplementation(async () => {
      calls += 1;
      return calls <= failures ? null : { href: scopeHref, expiresAt: Date.now() + SCOPE_TTL_MS };
    });
    vi.spyOn(registry, 'renewProjectPreviewBaseScope').mockResolvedValue(Date.now() + SCOPE_TTL_MS);
    vi.spyOn(registry, 'fetchProjectFiles').mockResolvedValue([]);
    vi.spyOn(snapshots, 'fetchSpecSnapshotStatus').mockResolvedValue({ doc: DOC, captureAvailable: true, rows: [] });
    vi.spyOn(snapshots, 'syncSpecSnapshots').mockRejectedValue(new Error('never capture'));
    return { mint, scopeHref };
  }
  const frameSrcdoc = () => (screen.queryByTestId('artifact-preview-frame') as HTMLIFrameElement | null)?.srcdoc ?? '';

  it('retries a failed capability fetch before falling back to the raw base', async () => {
    const { mint, scopeHref } = flakyMint(2);
    renderDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(mint).toHaveBeenCalledTimes(3);
    await waitFor(() => expect(frameSrcdoc()).toContain(scopeHref));
  });

  it('replaces the raw-base fallback when a later capability fetch succeeds', async () => {
    const { mint, scopeHref } = flakyMint(3);
    renderDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(mint).toHaveBeenCalledTimes(3);
    await waitFor(() => expect(frameSrcdoc()).toContain(`/api/projects/${PROJECT_ID}/raw/docs/`));
    expect(frameSrcdoc()).not.toContain(scopeHref);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(mint).toHaveBeenCalledTimes(4);
    await waitFor(() => expect(frameSrcdoc()).toContain(scopeHref));
  });
});

