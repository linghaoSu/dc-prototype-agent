// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthMeResponse, UsageAmount, UsagePriceQuoteInput, UsageResponse } from '@open-design/contracts';
import { useUsage } from '../../src/runtime/usage/use-usage';
import { authSessionAuthorityGeneration, authSessionStore, refreshAuthSession } from '../../src/runtime/auth/use-auth-session';

const me = (id: string): AuthMeResponse => ({ mode: 'multi-user', principal: { kind: 'user', hubUserId: id, via: 'cookie', user: { id, email: `${id}@example.test` } }, hubOrigin: 'https://hub.example.test', isolation: { kind: 'process', sharedProcessAcknowledged: true }, loginPath: '/api/auth/login' });
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const unknown: UsageAmount = { value: null, unit: 'tokens', availability: 'unknown', source: 'unknown', confidence: 'unknown' };
const price: UsagePriceQuoteInput = { agentId: 'byok-opencode', model: 'custom-model', sourceLabel: 'Operator', inputUsdPerMillion: 1, outputUsdPerMillion: 2, cacheReadUsdPerMillion: null, cacheWriteUsdPerMillion: null };
const ledger = (start: number): UsageResponse => ({ scope: 'personal', periodStart: start, periodEnd: start + 100, attempts: [], prices: [], budget: null, totals: { tokens: { input: unknown, output: unknown, total: unknown, cacheRead: unknown, cacheWrite: unknown, reasoning: unknown }, cost: { ...unknown, unit: 'USD' }, estimatedCost: { ...unknown, unit: 'USD' } } });
const deferred = <T,>() => { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done; }); return { resolve, promise }; };
async function subject(id: string) { authSessionStore.setFetcher(async () => ({ kind: 'ok', me: me(id) })); await act(async () => { await refreshAuthSession(); }); }
beforeEach(() => authSessionStore.reset());
afterEach(() => { cleanup(); authSessionStore.reset(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('useUsage request authority', () => {
  it('fences captured A budget and quote callbacks before dispatch when B is current', async () => {
    const puts: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => { if (init?.method === 'PUT') puts.push(JSON.parse(String(init.body))); return json(ledger(1)); }));
    await subject('A'); const epoch = authSessionAuthorityGeneration();
    const hook = renderHook(() => useUsage(epoch, null)); await waitFor(() => expect(hook.result.current.loading).toBe(false));
    const old = hook.result.current;
    await subject('B');
    await act(async () => { await old.saveBudget(100); await old.savePrice(price); });
    expect(puts).toEqual([]);
  });

  it('does not allow an older read to replace the latest refresh in the same session', async () => {
    const pending = deferred<Response>(); let reads = 0;
    vi.stubGlobal('fetch', vi.fn(async () => ++reads === 1 ? pending.promise : json(ledger(2))));
    await subject('A'); const hook = renderHook(() => useUsage(authSessionAuthorityGeneration(), null));
    await act(async () => { await hook.result.current.reload(); });
    expect(hook.result.current.data?.periodStart).toBe(2);
    await act(async () => { pending.resolve(json(ledger(1))); await pending.promise; });
    expect(hook.result.current.data?.periodStart).toBe(2);
  });

  it('drops callbacks and late source results after unmount', async () => {
    const pending = deferred<Response>(); let puts = 0;
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => { if (init?.method === 'PUT') puts += 1; return pending.promise; }));
    await subject('A'); const hook = renderHook(() => useUsage(authSessionAuthorityGeneration(), null));
    const old = hook.result.current; hook.unmount();
    await act(async () => { pending.resolve(json(ledger(1))); await pending.promise; await old.saveBudget(10); });
    expect(puts).toBe(0); expect(hook.result.current.data).toBeNull();
  });

  it('never permits a project-scope callback to change personal budget or prices', async () => {
    let puts = 0;
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => { if (init?.method === 'PUT') puts += 1; return json({ ...ledger(1), scope: 'project' }); }));
    await subject('A'); const hook = renderHook(() => useUsage(authSessionAuthorityGeneration(), 'gitlab-project'));
    await waitFor(() => expect(hook.result.current.data?.scope).toBe('project'));
    await act(async () => { await hook.result.current.saveBudget(10); await hook.result.current.savePrice(price); });
    expect(puts).toBe(0);
  });
});
