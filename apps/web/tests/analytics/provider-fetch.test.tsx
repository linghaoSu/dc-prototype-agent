// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ANALYTICS_HEADER_DEVICE_ID,
  ANALYTICS_HEADER_LOCALE,
  ANALYTICS_HEADER_REQUEST_ID,
} from '@open-design/contracts/analytics';

const state = vi.hoisted(() => ({ enabled: true }));
vi.mock('../../src/i18n', () => ({ useI18n: () => ({ locale: 'en' }) }));
vi.mock('../../src/analytics/identity', () => ({
  getAnonymousId: () => 'anonymous-test', getSessionId: () => 'session-test',
  detectClientType: () => 'web', isFirstSession: () => false,
}));
vi.mock('../../src/analytics/client', () => ({
  getAnalyticsClient: async () => state.enabled ? { register: () => undefined } : null,
  getResolvedAnonymousId: () => state.enabled ? 'installation-test' : null,
  applyConsent: (enabled: boolean) => { state.enabled = enabled; },
  applyIdentity: () => undefined, bootstrapExceptionTracking: () => undefined,
  capture: () => undefined, setAnalyticsUserId: () => undefined,
  setConfigureGlobals: () => undefined,
}));
vi.mock('../../src/analytics/error-tracking', () => ({ patchExceptionTrackingAppVersion: () => undefined }));

import { AnalyticsProvider, useAnalytics } from '../../src/analytics/provider';

const path = '/api/projects/project/flow/sync';
const body = JSON.stringify({ ids: ['current-state'], expectedRevision: 'reviewed-revision' });
const supplied = { 'Content-Type': 'application/json', 'x-od-workspace-id': 'workspace-test', 'x-od-workspace-member-id': 'member-test' };
const urlOf = (input: RequestInfo | URL) => typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
const baseFetch = vi.fn<typeof fetch>(async input => new Response(JSON.stringify(
  urlOf(input).endsWith('/api/version') ? { version: { version: '1.2.3' } } : {},
), { status: 200, headers: { 'content-type': 'application/json' } }));

beforeEach(() => {
  state.enabled = true;
  baseFetch.mockClear();
  vi.stubGlobal('fetch', baseFetch);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function mount(enabled = true) {
  state.enabled = enabled;
  const hook = renderHook(() => useAnalytics(), { wrapper: ({ children }: { children: ReactNode }) => <AnalyticsProvider>{children}</AnalyticsProvider> });
  if (enabled) await waitFor(() => expect(window.fetch).not.toBe(baseFetch));
  else await act(async () => { await Promise.resolve(); });
  return hook;
}
function lastRequest() {
  const call = baseFetch.mock.calls.filter(([input]) => urlOf(input).endsWith(path)).at(-1);
  if (!call) throw Error('The actual wrapped fetch must reach the underlying transport');
  return { input: call[0], init: call[1], headers: new Headers(call[1]?.headers) };
}

describe('AnalyticsProvider fetch transport', () => {
  it.each([
    ['Headers', () => new Headers(supplied)],
    ['tuples', () => Object.entries(supplied)],
    ['object', () => ({ ...supplied })],
  ] as const)('preserves JSON and workspace headers supplied as %s', async (_name, makeHeaders) => {
    await mount();
    const signal = new AbortController().signal, headers = makeHeaders();
    await window.fetch(path, { method: 'POST', headers, body, signal, cache: 'no-store' });
    const sent = lastRequest();
    expect(sent.init).toMatchObject({ method: 'POST', body, signal, cache: 'no-store' });
    for (const [key, value] of Object.entries(supplied)) expect(sent.headers.get(key)).toBe(value);
    expect(sent.headers.get(ANALYTICS_HEADER_DEVICE_ID)).toBe('installation-test');
    expect(Array.from(new Headers(headers))).toEqual(Array.from(new Headers(supplied)));
  });

  it('preserves headers through both the identity and one-shot request-id wrappers', async () => {
    const { result } = await mount();
    result.current.track('sync-click', {}, { requestId: 'click-test' });
    await window.fetch(path, { method: 'POST', headers: new Headers(supplied), body });
    const sent = lastRequest();
    for (const [key, value] of Object.entries(supplied)) expect(sent.headers.get(key)).toBe(value);
    expect(sent.headers.get(ANALYTICS_HEADER_DEVICE_ID)).toBe('installation-test');
    expect(sent.headers.get(ANALYTICS_HEADER_REQUEST_ID)).toBe('click-test');
    await window.fetch(path, { headers: supplied });
    expect(lastRequest().headers.has(ANALYTICS_HEADER_REQUEST_ID)).toBe(false);
  });

  it('inherits a Request body and headers without consuming or mutating them', async () => {
    await mount();
    const request = new Request(new URL(path, window.location.origin), { method: 'POST', headers: supplied, body });
    await window.fetch(request);
    const sent = lastRequest();
    expect(sent.input).toBe(request);
    for (const [key, value] of Object.entries(supplied)) expect(sent.headers.get(key)).toBe(value);
    expect(request.bodyUsed).toBe(false);
    expect(await request.text()).toBe(body);
    expect(request.headers.has(ANALYTICS_HEADER_DEVICE_ID)).toBe(false);
  });

  it('uses explicit init.headers to replace Request headers, including an empty set', async () => {
    await mount();
    const request = new Request(new URL(path, window.location.origin), { headers: supplied });
    await window.fetch(request, { headers: new Headers() });
    expect(lastRequest().headers.has('content-type')).toBe(false);
    expect(lastRequest().headers.has('x-od-workspace-id')).toBe(false);
    await window.fetch(request, { headers: [['x-od-workspace-id', 'replacement']] });
    expect(lastRequest().headers.get('x-od-workspace-id')).toBe('replacement');
    expect(lastRequest().headers.has('x-od-workspace-member-id')).toBe(false);
    expect(request.headers.get('x-od-workspace-id')).toBe('workspace-test');
  });

  it('lets caller headers override analytics defaults without case-sensitive duplicates', async () => {
    await mount();
    await window.fetch(path, { headers: { [ANALYTICS_HEADER_LOCALE.toUpperCase()]: 'zh-CN' } });
    expect(lastRequest().headers.get(ANALYTICS_HEADER_LOCALE)).toBe('zh-CN');
  });

  it.each(['https://external.example/api/projects/project/flow/sync', '/assets/file'])('leaves a non-daemon request untouched: %s', async input => {
    const { result } = await mount();
    const init = { headers: new Headers(supplied), body, method: 'POST' };
    result.current.track('external-click', {}, { requestId: 'click-test' });
    await window.fetch(input, init);
    expect(baseFetch).toHaveBeenLastCalledWith(input, init);
  });

  it('does not inject identity headers when consent is off or withdrawn', async () => {
    const hook = await mount(false);
    await window.fetch(path, { headers: new Headers(supplied) });
    expect(lastRequest().headers.has(ANALYTICS_HEADER_DEVICE_ID)).toBe(false);
    await act(async () => { hook.result.current.setConsent(true); });
    await waitFor(() => expect(window.fetch).not.toBe(baseFetch));
    await window.fetch(path, { headers: new Headers(supplied) });
    expect(lastRequest().headers.get(ANALYTICS_HEADER_DEVICE_ID)).toBe('installation-test');
    act(() => hook.result.current.setConsent(false));
    await window.fetch(path, { headers: new Headers(supplied) });
    expect(lastRequest().headers.has(ANALYTICS_HEADER_DEVICE_ID)).toBe(false);
    expect(lastRequest().headers.get('x-od-workspace-member-id')).toBe('member-test');
  });
});
