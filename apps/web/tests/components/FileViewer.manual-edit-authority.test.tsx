// @vitest-environment jsdom
import type { ComponentProps } from 'react';
import type { AuthMeResponse } from '@open-design/contracts';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authSessionStore, refreshAuthSession } from '../../src/runtime/auth/use-auth-session';
import { emptyManualEditStyles, type ManualEditTarget } from '../../src/edit-mode/types';
import type { ProjectFile } from '../../src/types';

const panel = vi.hoisted(() => ({ props: null as ComponentProps<typeof import('../../src/components/ManualEditPanel').ManualEditPanel> | null }));
// Replace only the inspector's visual form. The mounted viewer owns its real
// Save/Undo/Redo callbacks, source reads, HTTP writes, and session subscription.
vi.mock('../../src/components/ManualEditPanel', async (original) => ({
  ...await original<typeof import('../../src/components/ManualEditPanel')>(),
  ManualEditPanel: (props: ComponentProps<typeof import('../../src/components/ManualEditPanel').ManualEditPanel>) => {
    panel.props = props;
    return <button data-testid="authority-save" disabled={props.busy} onClick={props.onSaveDraft}>Save</button>;
  },
}));
import { FileViewer } from '../../src/components/FileViewer';
import { LoginGate } from '../../src/components/auth/LoginGate';
import { htmlSourceSnapshotRefreshKey, resetHtmlSourceSnapshotCache, setHtmlSourceSnapshot } from '../../src/components/html-source-snapshot-cache';

function userMe(id: string): AuthMeResponse {
  return { mode: 'multi-user', principal: { kind: 'user', hubUserId: id, via: 'cookie', user: { id, email: `${id}@example.test` } }, isolation: { kind: 'process', sharedProcessAcknowledged: true }, hubOrigin: 'https://hub.example.test', loginPath: '/api/auth/login' };
}
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done; }); return { promise, resolve }; }
const file: ProjectFile = { name: 'preview.html', path: 'preview.html', type: 'file', size: 200, mtime: 1, kind: 'html', mime: 'text/html', artifactManifest: { version: 1, kind: 'html', title: 'Preview', entry: 'preview.html', renderer: 'html', exports: ['html'] } };
const sourceFor = (id: string) => `<!doctype html><html><body><script>localStorage.getItem('preview');</script><main data-od-id="hero" style="width:100px;height:80px">${id} only</main></body></html>`;
const target: ManualEditTarget = { id: 'hero', kind: 'container', label: 'Hero', tagName: 'main', className: '', text: '', rect: { x: 20, y: 20, width: 100, height: 80 }, fields: {}, attributes: {}, styles: { ...emptyManualEditStyles(), width: '100px', height: '80px' }, isLayoutContainer: true, outerHtml: '<main data-od-id="hero">Hero</main>' };
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => { window.history.replaceState(null, '', '/?forceInline=1'); authSessionStore.reset(); resetHtmlSourceSnapshotCache(); panel.props = null; });
afterEach(() => { cleanup(); window.history.replaceState(null, '', '/'); authSessionStore.reset(); resetHtmlSourceSnapshotCache(); panel.props = null; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function subject(id: string) {
  authSessionStore.setFetcher(async () => ({ kind: 'ok', me: userMe(id) }));
  await act(async () => { await refreshAuthSession(); });
}
async function enterAndSelect() {
  const frame = await waitFor(() => { const node = screen.getByTestId('artifact-preview-frame') as HTMLIFrameElement; if (!node.contentWindow) throw new Error('Frame pending'); return node; });
  const messages = vi.spyOn(frame.contentWindow!, 'postMessage');
  if (screen.getByTestId('manual-edit-mode-toggle').getAttribute('aria-pressed') !== 'true') {
    fireEvent.click(screen.getByTestId('manual-edit-mode-toggle'));
  }
  const capture = messages.mock.calls.map(([value]) => value).find((value) => value?.type === 'od:preview-runtime-state-capture') as { id: string } | undefined;
  if (capture) act(() => window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, data: { type: 'od:preview-runtime-state-captured', id: capture.id, state: { version: 1, hash: '', htmlAttrs: {}, bodyAttrs: {}, entries: [] } } })));
  await waitFor(() => expect(screen.getByTestId('manual-edit-mode-toggle').getAttribute('aria-pressed')).toBe('true'));
  const active = screen.getByTestId('artifact-preview-frame') as HTMLIFrameElement;
  act(() => window.dispatchEvent(new MessageEvent('message', { source: active.contentWindow, data: { type: 'od-edit-select', target } })));
  await waitFor(() => expect(screen.getByTestId('authority-save')).toBeTruthy());
}
async function draftAndSave(width: string) {
  act(() => panel.props?.onStyleChange?.('hero', { width }, 'Resize Hero'));
  fireEvent.click(screen.getByTestId('authority-save'));
}
function responseFor(url: string, actor: string) {
  if (url.includes('/preview-url')) return json({ url: `/api/projects/project-1/preview/scope-${actor}/preview.html`, expiresAt: Date.now() + 3_600_000 });
  if (url.includes('/text-preview/preview.html')) return json({ text: sourceFor(actor), truncated: false, poweredPreview: { required: false } });
  if (url.includes('/raw/preview.html')) return new Response(sourceFor(actor));
  if (url.includes('/versions')) return json({ versions: [] });
  if (url.endsWith('/files')) return json({ files: [file] });
  return json({ deployments: [] });
}
async function expectSource(id: string, excluded?: string) {
  await waitFor(() => { const frame = screen.getByTestId('artifact-preview-frame') as HTMLIFrameElement; expect(frame.srcdoc).toContain(`${id} only`); if (excluded) expect(frame.srcdoc).not.toContain(`${excluded} only`); });
}

describe('FileViewer personal session authority', () => {
  it.each(['raw', 'versions'])('does not POST an A layer toggle after subject B arrives during %s confirmation', async boundary => {
    let actor = 'A'; let armed = false; let blocked = false;
    const pending = deferred<Response>(); const writes: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST' && url.endsWith('/files')) { writes.push(actor); return json({ file }); }
      if (armed && !blocked && url.includes(boundary === 'raw' ? '/raw/preview.html' : '/versions')) { blocked = true; return pending.promise; }
      return responseFor(url, actor);
    }));
    await subject(actor);
    render(<FileViewer projectId="project-1" projectKind="prototype" file={file} liveHtml={sourceFor(actor)} />);
    await enterAndSelect();
    const frame = screen.getByTestId('artifact-preview-frame') as HTMLIFrameElement;
    act(() => window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, data: { type: 'od-edit-targets', targets: [target] } })));
    armed = true;
    fireEvent.click(within(screen.getByRole('treeitem', { name: 'Hero' })).getByRole('button', { name: 'Hide layer' }));
    await waitFor(() => expect(blocked).toBe(true));
    actor = 'B'; await subject(actor); await expectSource('B', 'A');
    await act(async () => { pending.resolve(boundary === 'raw' ? new Response(sourceFor('A')) : json({ versions: [] })); await pending.promise; });
    expect(writes).toEqual([]);
    await expectSource('B', 'A');
  });

  it.each(['cold', 'reset'])('the production LoginGate holds %s viewers until B is verified, without adopting a legacy local A cache', async (phase) => {
    let actor = 'A';
    const requests: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => { const url = String(input); requests.push(url); return responseFor(url, actor); }));
    if (phase === 'reset') {
      await subject(actor);
      render(<LoginGate><FileViewer projectId="project-1" projectKind="prototype" file={file} liveHtml={sourceFor('A')} /></LoginGate>);
      await expectSource('A');
      cleanup(); authSessionStore.reset();
    }
    setHtmlSourceSnapshot({ authorizationScopeKey: 'local', projectId: 'project-1', fileName: file.name, refreshKey: htmlSourceSnapshotRefreshKey(file, 0), source: sourceFor('A') });
    const auth = deferred<{ kind: 'ok'; me: AuthMeResponse }>();
    authSessionStore.setFetcher(() => auth.promise);
    actor = 'B'; requests.length = 0;
    render(<LoginGate><FileViewer projectId="project-1" projectKind="prototype" file={file} /></LoginGate>);
    expect(screen.queryByTestId('artifact-preview-frame')).toBeNull();
    expect(document.body.textContent).not.toContain('A only');
    expect(requests.some((url) => url.includes('/raw/'))).toBe(false);
    await act(async () => { auth.resolve({ kind: 'ok', me: userMe(actor) }); await auth.promise; });
    await expectSource('B', 'A');
    expect(requests.some((url) => url.includes('/raw/preview.html'))).toBe(true);
  });

  it.each(['raw', 'versions'])('does not POST an A Save after subject B arrives during %s confirmation', async (boundary) => {
    let actor = 'A'; let armed = false; let blocked = false;
    const pending = deferred<Response>(); const writes: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST' && url.endsWith('/files')) { writes.push(actor); return json({ file }); }
      if (armed && !blocked && url.includes(boundary === 'raw' ? '/raw/preview.html' : '/versions')) { blocked = true; return pending.promise; }
      return responseFor(url, actor);
    }));
    await subject(actor);
    render(<FileViewer projectId="project-1" projectKind="prototype" file={file} liveHtml={sourceFor('A')} />);
    await enterAndSelect();
    armed = true;
    await draftAndSave('140px');
    await waitFor(() => expect(blocked).toBe(true));
    actor = 'B'; await subject(actor);
    await expectSource('B', 'A');
    expect(screen.queryByTestId('authority-save')).toBeNull();
    await act(async () => { pending.resolve(boundary === 'raw' ? new Response(sourceFor('A')) : json({ versions: [] })); await pending.promise; });
    expect(writes).toEqual([]);
    await expectSource('B', 'A');
    await enterAndSelect();
    expect(panel.props?.canUndo).toBe(false);
    expect(panel.props?.canRedo).toBe(false);
  });

  it('drops late A write state and finally without unlocking an in-flight B Save', async () => {
    let actor = 'A'; const writes: string[] = [];
    const pendingA = deferred<Response>(); const pendingB = deferred<Response>();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST' && url.endsWith('/files')) { writes.push(actor); return actor === 'A' ? pendingA.promise : pendingB.promise; }
      return responseFor(url, actor);
    }));
    await subject(actor);
    render(<FileViewer projectId="project-1" projectKind="prototype" file={file} liveHtml={sourceFor('A')} />);
    await enterAndSelect(); await draftAndSave('140px');
    await waitFor(() => expect(writes).toEqual(['A']));
    actor = 'B'; await subject(actor); await expectSource('B', 'A');
    await enterAndSelect(); await draftAndSave('180px');
    await waitFor(() => expect(writes).toEqual(['A', 'B']));
    const bDraft = panel.props?.draft;
    await act(async () => { pendingA.resolve(json({ file })); await pendingA.promise; });
    expect((screen.getByTestId('authority-save') as HTMLButtonElement).disabled).toBe(true);
    expect(panel.props?.busy).toBe(true);
    expect(panel.props?.draft).toEqual(bDraft);
    await expectSource('B', 'A');
    await act(async () => { pendingB.resolve(json({ file })); await pendingB.promise; });
    await waitFor(() => expect(screen.queryByTestId('authority-save')).toBeNull());
  });

  it.each([
    ['undo', 'raw'], ['undo', 'versions'], ['redo', 'raw'], ['redo', 'versions'],
  ] as const)('does not POST an A %s after subject B arrives during %s confirmation', async (action, boundary) => {
    let actor = 'A'; let armed = false; let blocked = false;
    const persisted: Record<string, string> = { A: sourceFor('A'), B: sourceFor('B') };
    const pending = deferred<Response>(); const writes: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST' && url.endsWith('/files')) {
        writes.push(actor);
        persisted[actor] = (JSON.parse(String(init.body)) as { content: string }).content;
        return json({ file });
      }
      if (armed && !blocked && url.includes(boundary === 'raw' ? '/raw/preview.html' : '/versions')) { blocked = true; return pending.promise; }
      if (url.includes('/raw/preview.html')) return new Response(persisted[actor]);
      return responseFor(url, actor);
    }));
    await subject(actor);
    render(<FileViewer projectId="project-1" projectKind="prototype" file={file} liveHtml={sourceFor('A')} />);
    await enterAndSelect(); await draftAndSave('140px');
    await waitFor(() => expect(screen.queryByTestId('authority-save')).toBeNull());
    await enterAndSelect();
    expect(panel.props?.canUndo).toBe(true);
    if (action === 'redo') {
      act(() => panel.props?.onUndo());
      await waitFor(() => expect(panel.props?.canRedo).toBe(true));
    }
    const before = [...writes];
    armed = true;
    act(() => action === 'undo' ? panel.props?.onUndo() : panel.props?.onRedo());
    await waitFor(() => expect(blocked).toBe(true));
    actor = 'B'; await subject(actor); await expectSource('B', 'A');
    await act(async () => { pending.resolve(boundary === 'raw' ? new Response(persisted.A) : json({ versions: [] })); await pending.promise; });
    expect(writes).toEqual(before);
    await expectSource('B', 'A');
    await enterAndSelect();
    expect(panel.props?.canUndo).toBe(false);
    expect(panel.props?.canRedo).toBe(false);
  });

  it.each(['raw', 'preview-url'])('ignores an old A %s response after reading the same file as B', async (boundary) => {
    let actor = 'A'; let blocked = false;
    const pending = deferred<Response>();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (actor === 'A' && !blocked && url.includes(boundary === 'raw' ? '/raw/preview.html' : '/preview-url')) { blocked = true; return pending.promise; }
      return responseFor(url, actor);
    }));
    await subject(actor);
    render(<FileViewer projectId="project-1" projectKind="prototype" file={file} />);
    await waitFor(() => expect(blocked).toBe(true));
    actor = 'B'; await subject(actor); await expectSource('B', 'A');
    await act(async () => { pending.resolve(responseFor(boundary === 'raw' ? '/raw/preview.html' : '/preview-url', 'A')); await pending.promise; });
    await expectSource('B', 'A');
    const frame = screen.getByTestId('artifact-preview-frame') as HTMLIFrameElement;
    expect(frame.srcdoc).not.toContain('/preview/scope-A/');
  });
});
