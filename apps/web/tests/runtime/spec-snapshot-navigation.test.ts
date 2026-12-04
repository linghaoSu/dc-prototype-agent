// @vitest-environment jsdom
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildSpecSnapshotLiveBridge, normalizePrototypeStateReference, type ProjectFlowResponse } from '@open-design/contracts';
import * as provider from '../../src/providers/project-flow';
import { checkSpecSnapshotNavigation } from '../../src/runtime/spec-snapshot-navigation';

const reference = normalizePrototypeStateReference({ file: 'orders.html', state: 'drawer-open', viewport: { width: 960, height: 640 } });
const body = (): ProjectFlowResponse => ({ version: 1, revision: 'a'.repeat(64), sourceDigest: 'b'.repeat(64), nodes: [{ ...reference, title: 'Orders', sourceDigest: 'c'.repeat(64), capture: { status: 'fresh', imageUrl: null, capturedDigest: 'c'.repeat(64), capturedAt: 1, error: null } }], edges: [], layout: { revision: 0, positions: {} }, captureAvailable: false, entry: null, observation: { status: 'none' as const, observedAt: null, pages: [] } });
const options = () => ({ workspaceContext: null, signal: new AbortController().signal, isCurrent: () => true });
const doms: JSDOM[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const dom of doms.splice(0)) dom.window.close(); });

describe('one existing Flow read under the original navigation lifetime', () => {
  it('allows a current exact tuple even when capture is unavailable, without another operation', async () => {
    const read = vi.spyOn(provider, 'fetchProjectFlow').mockResolvedValue(body());
    expect(await checkSpecSnapshotNavigation('project-A', reference, options())).toEqual({ kind: 'ready', reference });
    expect(read).toHaveBeenCalledTimes(1); expect(read.mock.calls[0]![0]).toBe('project-A');
  });
  it('does not dispatch for an inactive or aborted caller', async () => {
    const read = vi.spyOn(provider, 'fetchProjectFlow').mockResolvedValue(body());
    const controller = new AbortController(); controller.abort();
    expect(await checkSpecSnapshotNavigation('A', reference, { ...options(), isCurrent: () => false })).toEqual({ kind: 'inactive' });
    expect(await checkSpecSnapshotNavigation('A', reference, { ...options(), signal: controller.signal })).toEqual({ kind: 'inactive' });
    expect(read).not.toHaveBeenCalled();
  });
  it.each(['identity', 'abort'])('drops a late success after %s changes', async change => {
    let finish!: (value: ProjectFlowResponse) => void;
    const read = vi.spyOn(provider, 'fetchProjectFlow').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    let current = true; const controller = new AbortController();
    const result = checkSpecSnapshotNavigation('A', reference, { ...options(), signal: controller.signal, isCurrent: () => current });
    if (change === 'identity') current = false; else controller.abort();
    finish(body());
    expect(await result).toEqual({ kind: 'inactive' }); expect(read).toHaveBeenCalledTimes(1);
  });
  it('does not substitute a default state for a missing named state', async () => {
    const response = body(); response.nodes[0] = { ...response.nodes[0]!, ...normalizePrototypeStateReference({ ...reference, state: null }) };
    vi.spyOn(provider, 'fetchProjectFlow').mockResolvedValue(response);
    expect(await checkSpecSnapshotNavigation('A', reference, options())).toEqual({ kind: 'broken' });
  });
  it('rejects a broken node and an inconsistent tuple returned under the expected id', async () => {
    const response = body(); response.nodes[0]!.capture.status = 'broken';
    const read = vi.spyOn(provider, 'fetchProjectFlow').mockResolvedValue(response);
    expect(await checkSpecSnapshotNavigation('A', reference, options())).toEqual({ kind: 'broken' });
    const inconsistent = body(); inconsistent.nodes[0]!.viewport = { width: 1280, height: 960 };
    read.mockResolvedValue(inconsistent);
    expect(await checkSpecSnapshotNavigation('A', reference, options())).toEqual({ kind: 'unavailable' });
  });
  it.each([[403, 'forbidden'], [503, 'unavailable']] as const)('keeps HTTP %s distinct from a missing state', async (status, kind) => {
    vi.spyOn(provider, 'fetchProjectFlow').mockRejectedValue(new provider.ProjectFlowRequestError(status, 'DENIED', 'safe fixture'));
    expect(await checkSpecSnapshotNavigation('A', reference, options())).toEqual({ kind });
  });
});

describe('the real optional bridge author navigation boundary', () => {
  function bridge(configured: boolean) {
    const nonce = 'a'.repeat(32), origin = 'https://author.example.test';
    const script = buildSpecSnapshotLiveBridge(configured ? { nonce, parentOrigin: origin, label: 'Open current prototype' } : undefined);
    const dom = new JSDOM(`<figure data-od-snapshot="drawer" data-src="orders.html" data-state="drawer-open" data-viewport="960x640"><img data-od-snapshot-img src="saved.png"></figure>${script}`, { runScripts: 'outside-only', url: 'about:blank' });
    doms.push(dom);
    const messages: Array<{ data: unknown; target: string }> = [];
    const parent = { postMessage: (data: unknown, target: string) => { messages.push({ data, target }); } };
    Object.defineProperty(dom.window, 'parent', { value: parent });
    dom.window.eval(dom.window.document.querySelector('script')!.textContent!);
    dom.window.document.dispatchEvent(new dom.window.Event('DOMContentLoaded'));
    const mode = (sender = parent, senderOrigin = origin) => dom.window.dispatchEvent(new dom.window.MessageEvent('message', { source: sender as unknown as Window, origin: senderOrigin, data: { type: 'od:spec-snapshot-mode', mode: 'frozen', root: 'https://author.example.test/api/projects/A/preview/fixture/', doc: 'spec.html' } }));
    const click = () => dom.window.document.querySelector('figure')!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    const opened = () => messages.filter(message => (message.data as { type?: string }).type === 'od:spec-snapshot-open');
    return { dom, mode, click, opened, nonce, origin };
  }
  it('requires the concrete parent origin and Window before bounded Frozen navigation', () => {
    const b = bridge(true);
    b.mode(undefined, 'https://wrong.example.test'); b.click(); expect(b.opened()).toEqual([]);
    b.mode({ postMessage: () => {} }); b.click(); expect(b.opened()).toEqual([]);
    b.mode(); b.click();
    expect(b.opened()).toEqual([{ data: { type: 'od:spec-snapshot-open', id: 'drawer', nonce: b.nonce }, target: b.origin }]);
    expect(b.dom.window.document.querySelector('iframe')).toBeNull();
    expect(b.dom.window.document.querySelector('img')!.getAttribute('src')).toBe('saved.png');
    expect(b.dom.window.document.querySelector('button')!.type).toBe('button');
    expect(b.dom.window.document.querySelector('button')!.textContent).toBe('Open current prototype');
  });
  it('does not add an author control or message to anonymous/offline callers without navigation config', () => {
    const b = bridge(false); b.mode(); b.click();
    expect(b.dom.window.document.querySelector('[data-od-spec-open]')).toBeNull(); expect(b.opened()).toEqual([]);
  });
});
