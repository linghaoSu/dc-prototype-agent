// @vitest-environment jsdom
// F13c follow-up · Settings → Account & keys → "Execution isolation" block.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthMeResponse, DaemonIsolationSubjectsResponse } from '@open-design/contracts';

import { I18nProvider } from '../../../src/i18n';
import { authSessionStore } from '../../../src/runtime/auth/use-auth-session';
import { isolationSubjectsStore } from '../../../src/runtime/account/use-isolation-subjects';
import { IsolationBlock } from '../../../src/components/settings/account/IsolationBlock';

const multiMe: AuthMeResponse = {
  principal: { kind: 'user', hubUserId: 'u_a', via: 'cookie', user: { id: 'u_a', email: 'ada@example.test', name: 'Ada' } },
  mode: 'multi-user',
  isolation: { kind: 'kubernetes', sharedProcessAcknowledged: false },
  hubOrigin: 'https://hub.example.test',
  loginPath: '/api/auth/login',
};

const mine: DaemonIsolationSubjectsResponse = {
  kind: 'kubernetes',
  admin: false,
  image: { ref: 'ghcr.io/example/od-agent:1.2.3', digest: 'sha256:' + 'ab'.repeat(32) },
  subjects: [{ subjectId: 'od-user-u_a', hubUserId: 'u_a', projectId: null, state: 'running', liveRuns: 0, lastActivityAt: Date.now() - 60_000 }],
};
const all: DaemonIsolationSubjectsResponse = {
  ...mine,
  admin: true,
  subjects: [
    ...mine.subjects,
    { subjectId: 'od-user-u_b', hubUserId: 'u_b', projectId: null, state: 'stopped', liveRuns: 0, lastActivityAt: Date.now() - 3_600_000 },
    { subjectId: 'od-user-u_c', hubUserId: 'u_c', projectId: null, state: 'running', liveRuns: 2, lastActivityAt: Date.now() },
  ],
};

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const apiError = (status: number, code: string) => json(status, { error: { code, message: code } });
type Route = (init?: RequestInit) => Response | Promise<Response>;
let calls: { url: string; method: string }[] = [];
function installFetch(routes: Record<string, Route>) {
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? 'GET';
    calls.push({ url, method });
    const route = routes[`${method} ${url}`];
    if (!route) throw new TypeError(`unrouted ${method} ${url}`);
    return route(init);
  }));
}

function mount() {
  return render(
    <I18nProvider initial="en">
      <IsolationBlock />
    </I18nProvider>,
  );
}

describe('IsolationBlock', () => {
  beforeEach(() => {
    authSessionStore.reset();
    isolationSubjectsStore.reset();
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    authSessionStore.reset();
    isolationSubjectsStore.reset();
  });

  it('a malformed subjects payload renders nothing instead of crashing the Account section', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    installFetch({ 'GET /api/daemon/isolation/subjects': () => json(200, { kind: 'kubernetes' }) });
    const { container } = mount();
    await act(async () => {});
    expect(screen.queryByTestId('isolation-block')).toBeNull();
    expect(container.textContent).toBe('');
  });

  it('non-admin: shows own subject (kind, state, image, last used) with Stop; no list of others', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    installFetch({ 'GET /api/daemon/isolation/subjects': () => json(200, mine) });
    mount();
    await act(async () => {});
    const block = screen.getByTestId('isolation-block');
    expect(within(block).getByTestId('isolation-kind-pill').textContent).toBe('Kubernetes');
    const own = within(block).getByTestId('isolation-own-subject');
    expect(own.textContent).toContain('od-user-u_a');
    expect(own.textContent).toContain('Running');
    expect(own.textContent).toContain('ghcr.io/example/od-agent:1.2.3');
    expect(within(own).getByTestId('isolation-stop')).toBeTruthy();
    expect(screen.queryByTestId('isolation-admin-table')).toBeNull();
  });

  it('Stop confirms, POSTs …/u_a/stop, then refetches', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    let gets = 0;
    installFetch({
      'GET /api/daemon/isolation/subjects': () => {
        gets += 1;
        return json(200, gets === 1 ? mine : { ...mine, subjects: [] });
      },
      'POST /api/daemon/isolation/subjects/u_a/stop': () => json(200, { ok: true, action: 'stop', hubUserId: 'u_a', removed: ['od-user-u_a'] }),
    });
    mount();
    await act(async () => {});
    fireEvent.click(screen.getByTestId('isolation-stop'));
    const dialog = await screen.findByTestId('isolation-confirm');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Stop sandbox' }));
    await act(async () => {});
    expect(calls.some((c) => c.method === 'POST' && c.url === '/api/daemon/isolation/subjects/u_a/stop')).toBe(true);
    expect(gets).toBe(2);
    expect(screen.getByTestId('isolation-own-subject').textContent).toContain('No sandbox');
  });

  it('admin: every subject listed with Stop + Purge; live runs disable both and a 409 shows the busy notice', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    installFetch({
      'GET /api/daemon/isolation/subjects': () => json(200, all),
      'POST /api/daemon/isolation/subjects/u_b/purge': () => apiError(409, 'ISOLATION_SUBJECT_BUSY'),
    });
    mount();
    await act(async () => {});
    const table = screen.getByTestId('isolation-admin-table');
    const rows = within(table).getAllByTestId('isolation-admin-row');
    expect(rows).toHaveLength(3);
    const c = rows.find((r) => r.textContent?.includes('u_c'))!;
    expect(c.textContent).toContain('2');
    expect((within(c).getByTestId('isolation-row-stop') as HTMLButtonElement).disabled).toBe(true);
    expect((within(c).getByTestId('isolation-row-purge') as HTMLButtonElement).disabled).toBe(true);
    const b = rows.find((r) => r.textContent?.includes('u_b'))!;
    fireEvent.click(within(b).getByTestId('isolation-row-purge'));
    const dialog = await screen.findByTestId('isolation-confirm');
    expect(dialog.textContent).toContain('u_b');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Purge sandbox' }));
    await act(async () => {});
    expect(screen.getByTestId('isolation-notice').textContent).toContain('still has a run going');
  });

  it('local mode 404 → renders nothing', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: { ...multiMe, mode: 'local', principal: { kind: 'local-implicit' } } }));
    installFetch({ 'GET /api/daemon/isolation/subjects': () => apiError(404, 'NOT_AVAILABLE_IN_LOCAL_MODE') });
    mount();
    await act(async () => {});
    expect(screen.queryByTestId('isolation-block')).toBeNull();
  });
});
