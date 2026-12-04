// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizePrototypeStateReference } from '@open-design/contracts';
import { useObservedFlowNavigation } from '../../src/runtime/use-observed-flow-navigation';
import { authSessionAuthorityGeneration, authSessionStore } from '../../src/runtime/auth/use-auth-session';
import { setMemorySubject } from '../helpers/memory-auth-session';

const from = normalizePrototypeStateReference({ file: 'orders.html', state: 'drawer', viewport: { width: 960, height: 640 } });
const to = normalizePrototypeStateReference({ file: 'status.html', state: null, viewport: from.viewport });
const edge = { from, to, provenance: 'observed' as const };
const options = (readonly = false) => ({ projectId: 'p', workspaceContext: null, scope: 'local', epoch: authSessionAuthorityGeneration(), readonly });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; }
beforeEach(async () => { authSessionStore.reset(); await setMemorySubject('A'); vi.stubGlobal('fetch', vi.fn(async () => Response.json({ nodes: [], edges: [] }))); });
afterEach(() => { cleanup(); authSessionStore.reset(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('observed Flow writer ownership', () => {
  it('records canonical navigation once and never transports authority in the body', async () => {
    const { result } = renderHook(() => useObservedFlowNavigation(options()));
    await act(() => result.current.record(edge)); await act(() => result.current.record(edge));
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, request] = vi.mocked(fetch).mock.calls[0]!;
    expect(url).toBe('/api/projects/p/flow/edges');
    expect(JSON.parse(String(request?.body))).toEqual(edge);
    expect(request?.method).toBe('POST');
  });
  it('denies a retained writable callback after a readonly flip and cancels its pending request', async () => {
    const pending = deferred<Response>(); vi.mocked(fetch).mockReturnValue(pending.promise);
    const { result, rerender } = renderHook(({ readonly }) => useObservedFlowNavigation(options(readonly)), { initialProps: { readonly: false } });
    const oldRecord = result.current.record; let first!: Promise<void>;
    act(() => { first = oldRecord(edge); });
    const signal = vi.mocked(fetch).mock.calls[0]![1]!.signal!;
    rerender({ readonly: true }); expect(signal.aborted).toBe(true);
    await act(() => oldRecord({ ...edge, to: from })); expect(fetch).toHaveBeenCalledTimes(1);
    pending.resolve(Response.json({ error: { message: 'old failure' } }, { status: 403 })); await act(() => first);
    expect(result.current.error).toBeNull();
  });
  it('old A denial and finally cannot clear or deny B work with the same node ids', async () => {
    const a = deferred<Response>(); const b = deferred<Response>(); vi.mocked(fetch).mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    const { result, rerender } = renderHook(({ epoch }) => useObservedFlowNavigation({ ...options(), epoch }), { initialProps: { epoch: authSessionAuthorityGeneration() } });
    const oldRecord = result.current.record; let aWork!: Promise<void>;
    act(() => { aWork = oldRecord(edge); });
    const aSignal = vi.mocked(fetch).mock.calls[0]![1]!.signal!;
    await setMemorySubject('B'); rerender({ epoch: authSessionAuthorityGeneration() }); expect(aSignal.aborted).toBe(true);
    await act(() => oldRecord({ ...edge, to: from })); expect(fetch).toHaveBeenCalledTimes(1);
    let bWork!: Promise<void>; act(() => { bWork = result.current.record(edge); });
    a.resolve(Response.json({ error: { code: 'FORBIDDEN', message: 'old A' } }, { status: 403 })); await act(() => aWork);
    await act(() => result.current.record(edge)); expect(fetch).toHaveBeenCalledTimes(2);
    b.resolve(Response.json({ nodes: [], edges: [] })); await act(() => bWork);
    expect(result.current.error).toBeNull();
  });
  it('stops writes after its own verified denial and aborts on unmount', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: { code: 'FORBIDDEN', message: 'access removed' } }, { status: 403 }));
    const { result, unmount } = renderHook(() => useObservedFlowNavigation(options()));
    await act(() => result.current.record(edge)); expect(result.current.error?.message).toBe('access removed');
    await act(() => result.current.record({ ...edge, to: from })); expect(fetch).toHaveBeenCalledTimes(1);
    const stale = result.current.record; unmount(); await stale(edge); expect(fetch).toHaveBeenCalledTimes(1);
  });
});
