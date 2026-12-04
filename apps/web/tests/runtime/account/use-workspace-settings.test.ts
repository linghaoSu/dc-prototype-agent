// @vitest-environment jsdom
// F14b §7 · workspace publishing-policy store: transient failures stay retryable,
// a single-user 404 is terminal, and `forbidden` re-fetches on an identity change.
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceSettingsResponse } from '@open-design/contracts';

import {
  WORKSPACE_SETTINGS_STALE_MS,
  useWorkspaceSettings,
  workspaceSettingsStore,
} from '../../../src/runtime/account/use-workspace-settings';

const settings: WorkspaceSettingsResponse = { mergePolicy: 'requires_approval', requiredApprovals: 1, revision: 3, updatedAt: 'u', updatedBy: '4821', source: 'stored', canEdit: true };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const apiError = (status: number, code: string) => json(status, { error: { code, message: code, details: {} } });

let responses: Array<() => Response | Promise<Response>> = [];
let calls = 0;
function installFetch(queue: Array<() => Response | Promise<Response>>) {
  responses = queue;
  calls = 0;
  vi.stubGlobal('fetch', vi.fn(async () => {
    calls += 1;
    const next = responses.shift() ?? responses.at(-1);
    if (!next) throw new TypeError('fetch failed');
    return next();
  }));
}

describe('useWorkspaceSettings store', () => {
  beforeEach(() => {
    workspaceSettingsStore.reset();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    workspaceSettingsStore.reset();
  });

  it('a 503 is `unreachable` and re-fetches once stale; a later 200 lands as ready', async () => {
    installFetch([() => apiError(503, 'HUB_UNAVAILABLE'), () => json(200, settings)]);
    const hook = renderHook(({ id, key }: { id: string; key: string }) => useWorkspaceSettings(id, true, key), { initialProps: { id: 'g1000', key: 'a' } });
    await act(async () => {});
    expect(hook.result.current.status).toBe('unreachable');
    expect(calls).toBe(1);
    // Remount within the stale window: no new request (no hammering).
    hook.unmount();
    const again = renderHook(({ id, key }: { id: string; key: string }) => useWorkspaceSettings(id, true, key), { initialProps: { id: 'g1000', key: 'a' } });
    await act(async () => {});
    expect(calls).toBe(1);
    again.unmount();
    // Past the stale window: retried and ready.
    vi.setSystemTime(Date.now() + WORKSPACE_SETTINGS_STALE_MS + 1);
    const later = renderHook(({ id, key }: { id: string; key: string }) => useWorkspaceSettings(id, true, key), { initialProps: { id: 'g1000', key: 'a' } });
    await act(async () => {});
    expect(calls).toBe(2);
    expect(later.result.current.status).toBe('ready');
    expect(later.result.current.data).toEqual(settings);
  });

  it('a network failure (status 0) is `unreachable`, not `unavailable`', async () => {
    installFetch([() => { throw new TypeError('fetch failed'); }]);
    const hook = renderHook(() => useWorkspaceSettings('g1000', true, 'a'));
    await act(async () => {});
    expect(hook.result.current.status).toBe('unreachable');
    expect(hook.result.current.lastError).toBe('NETWORK');
  });

  it('a 404 (single-user daemon) is terminal `unavailable`: never re-fetched, even when stale', async () => {
    installFetch([() => apiError(404, 'NOT_FOUND')]);
    const hook = renderHook(() => useWorkspaceSettings('g1000', true, 'a'));
    await act(async () => {});
    expect(hook.result.current.status).toBe('unavailable');
    hook.unmount();
    vi.setSystemTime(Date.now() + WORKSPACE_SETTINGS_STALE_MS * 10);
    renderHook(() => useWorkspaceSettings('g1000', true, 'b'));
    await act(async () => {});
    expect(calls).toBe(1);
  });

  it('`forbidden` re-fetches when the auth session key changes, and not otherwise', async () => {
    installFetch([() => apiError(403, 'WORKSPACE_ACCESS_DENIED'), () => json(200, settings)]);
    const hook = renderHook(({ key }: { key: string }) => useWorkspaceSettings('g1000', true, key), { initialProps: { key: 'session-1' } });
    await act(async () => {});
    expect(hook.result.current.status).toBe('forbidden');
    hook.rerender({ key: 'session-1' });
    await act(async () => {});
    expect(calls).toBe(1);
    hook.rerender({ key: 'session-2' });
    await act(async () => {});
    expect(calls).toBe(2);
    expect(hook.result.current.status).toBe('ready');
  });
});
