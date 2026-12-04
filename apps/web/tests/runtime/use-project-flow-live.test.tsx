// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizePrototypeStateReference, type ProjectFlowNode, type ProjectFlowResponse } from '@open-design/contracts';
import { useProjectFlowLive, type FlowCaptureOutcome } from '../../src/runtime/use-project-flow-live';

const held = () => { let resolve!: () => void; return { promise: new Promise<void>(done => { resolve = done; }), resolve: () => resolve() }; };
function documentFlow(status: ProjectFlowNode['capture']['status'] = 'stale', source = 'source-1', revision = 'r1'): ProjectFlowResponse {
  const nodes = ['fresh', status].map((captureStatus, index) => ({ ...normalizePrototypeStateReference({ file: `page-${index}.html`, state: null, viewport: { width: 1280, height: 800 } }), title: `Page ${index}`, sourceDigest: index ? source : 'unchanged',
    capture: { status: captureStatus as ProjectFlowNode['capture']['status'], imageUrl: null, capturedDigest: null, capturedAt: null, error: null } }));
  return { version: 1, revision, sourceDigest: source, nodes, edges: [], layout: { revision: 0, positions: {} }, captureAvailable: true, entry: null, observation: { status: 'none' as const, observedAt: null, pages: [] } };
}
const reload = vi.fn(async () => {});
const capture = vi.fn(async (_ids: string[]): Promise<FlowCaptureOutcome> => 'completed');
const isCurrent = vi.fn(() => true);
function options(data = documentFlow()) { return { data, preferenceKey: 'actor-1:scope-1:project-1', enabled: true, readonly: false, interactionActive: false, pending: false, isCurrent, reload, capture }; }
async function advance(ms: number) { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); }
beforeEach(() => { vi.useFakeTimers(); window.localStorage.clear(); reload.mockReset().mockResolvedValue(undefined); capture.mockReset().mockResolvedValue('completed'); isCurrent.mockReset().mockReturnValue(true); vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible'); });
afterEach(() => { cleanup(); window.localStorage.clear(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('visible live Flow scheduler', () => {
  it('debounces selective capture and waits for the metadata polling boundary', async () => {
    const data = documentFlow(); renderHook(() => useProjectFlowLive(options(data)));
    await advance(349); expect(capture).not.toHaveBeenCalled();
    await advance(1); expect(capture).toHaveBeenCalledExactlyOnceWith([data.nodes[1]!.id]);
    await advance(29_649); expect(reload).not.toHaveBeenCalled();
    await advance(1); expect(reload).toHaveBeenCalledTimes(1);
  });

  it('keeps read-only metadata current without issuing a capture', async () => {
    renderHook(() => useProjectFlowLive({ ...options(), readonly: true }));
    await advance(29_999); expect(reload).not.toHaveBeenCalled();
    await advance(1); expect(reload).toHaveBeenCalledTimes(1); expect(capture).not.toHaveBeenCalled();
    await advance(30_000); expect(reload).toHaveBeenCalledTimes(2);
  });

  it('pauses polling and capture while a node gesture or request owns the canvas', async () => {
    const props = options(); const view = renderHook(input => useProjectFlowLive(input), { initialProps: { ...props, interactionActive: true } });
    await advance(5_000); expect(reload).not.toHaveBeenCalled(); expect(capture).not.toHaveBeenCalled();
    view.rerender({ ...props, interactionActive: false, pending: true });
    await advance(5_000); expect(reload).not.toHaveBeenCalled(); expect(capture).not.toHaveBeenCalled();
    view.rerender({ ...props, interactionActive: false });
    await advance(350); expect(capture).toHaveBeenCalledTimes(1);
  });

  it('clears hidden timers and refuses retained work after its actor is no longer current', async () => {
    renderHook(() => useProjectFlowLive(options()));
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await advance(4_000); expect(capture).not.toHaveBeenCalled(); expect(reload).not.toHaveBeenCalled();
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    isCurrent.mockReturnValue(false);
    await advance(4_000); expect(capture).not.toHaveBeenCalled(); expect(reload).not.toHaveBeenCalled();
  });

  it('limits changed and failed content to one automatic attempt per 24 hours', async () => {
    capture.mockResolvedValue('failed'); const props = options(documentFlow('failed'));
    const view = renderHook(input => useProjectFlowLive(input), { initialProps: props });
    await advance(350); expect(capture).toHaveBeenCalledTimes(1);
    view.rerender({ ...props, data: documentFlow('failed', 'source-1', 'r2') });
    await advance(2_000); expect(capture).toHaveBeenCalledTimes(1);
    view.rerender({ ...props, data: documentFlow('stale', 'source-2', 'r3') });
    await advance(350); expect(capture).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1_000);
    view.rerender({ ...props, data: documentFlow('stale', 'source-2', 'r4') });
    await advance(350); expect(capture).toHaveBeenCalledTimes(2);
  });

  it('reads after a conflict without treating a new revision as a new daily budget', async () => {
    capture.mockResolvedValue('conflict'); const props = options();
    const view = renderHook(input => useProjectFlowLive(input), { initialProps: props });
    await advance(350); expect(capture).toHaveBeenCalledTimes(1); expect(reload).toHaveBeenCalledTimes(1);
    view.rerender({ ...props, data: documentFlow() }); await advance(350); expect(capture).toHaveBeenCalledTimes(1);
    view.rerender({ ...props, data: documentFlow('stale', 'source-1', 'r2') }); await advance(350); expect(capture).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1_000);
    view.rerender({ ...props, data: documentFlow('stale', 'source-1', 'r3') }); await advance(350); expect(capture).toHaveBeenCalledTimes(2);
  });

  it('retains the attempt budget across remounts while isolating actors, scopes and projects', async () => {
    const first = renderHook(() => useProjectFlowLive(options()));
    await advance(350); first.unmount();
    const second = renderHook(() => useProjectFlowLive(options(documentFlow('stale', 'changed', 'r2'))));
    await advance(350); expect(capture).toHaveBeenCalledTimes(1); second.unmount();
    for (const preferenceKey of ['actor-2:scope-1:project-1', 'actor-1:scope-2:project-1', 'actor-1:scope-1:project-2']) {
      const next = renderHook(() => useProjectFlowLive({ ...options(), preferenceKey }));
      await advance(350); next.unmount();
    }
    expect(capture).toHaveBeenCalledTimes(4);
  });

  it('uses authenticated capture times and rechecks the budget when the debounce fires', async () => {
    const data = documentFlow(); data.nodes[0]!.capture.capturedAt = Date.now() - 1_000;
    const recent = renderHook(() => useProjectFlowLive(options(data)));
    await advance(350); expect(capture).not.toHaveBeenCalled(); recent.unmount();
    const first = renderHook(() => useProjectFlowLive(options()));
    const second = renderHook(() => useProjectFlowLive(options()));
    await advance(350); expect(capture).toHaveBeenCalledTimes(1);
    first.unmount(); second.unmount();
  });

  it('does not reserve a budget without current writable authority and survives disabled storage', async () => {
    const view = renderHook(() => useProjectFlowLive({ ...options(), readonly: true }));
    await advance(350); expect(window.localStorage.length).toBe(0); view.unmount();
    isCurrent.mockReturnValue(false);
    const expired = renderHook(() => useProjectFlowLive(options()));
    await advance(350); expect(window.localStorage.length).toBe(0); expired.unmount();
    isCurrent.mockReturnValue(true);
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('disabled'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('disabled'); });
    const fallback = renderHook(input => useProjectFlowLive(input), { initialProps: options() });
    await advance(350); expect(capture).toHaveBeenCalledTimes(1);
    fallback.rerender(options(documentFlow('stale', 'changed', 'r2')));
    await advance(350); expect(capture).toHaveBeenCalledTimes(1);
  });

  it('coalesces reconnect events with an in-flight metadata scan and cleans up on unmount', async () => {
    const delayed = held(); reload.mockReturnValue(delayed.promise);
    const view = renderHook(() => useProjectFlowLive(options(documentFlow('fresh'))));
    act(() => { window.dispatchEvent(new Event('online')); window.dispatchEvent(new Event('online')); });
    expect(reload).toHaveBeenCalledTimes(1); await advance(2_000); expect(reload).toHaveBeenCalledTimes(1);
    view.unmount(); await act(async () => { delayed.resolve(); }); await advance(2_000); expect(reload).toHaveBeenCalledTimes(1);
  });
});
