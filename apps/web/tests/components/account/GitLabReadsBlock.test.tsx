// @vitest-environment jsdom
// #27 G3 · Settings → Account & keys → "Agents' GitLab reads": the signed-in
// user's own read history (`GET /api/gitlab/agent-reads`, proxied from the hub)
// with cursor paging and an empty state; nothing on a single-user daemon.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthMeResponse, GitLabAgentReadRow } from '@open-design/contracts';

import { I18nProvider } from '../../../src/i18n';
import { authSessionStore } from '../../../src/runtime/auth/use-auth-session';
import { GitLabReadsBlock } from '../../../src/components/settings/account/GitLabReadsBlock';

const localMe: AuthMeResponse = { principal: { kind: 'local-implicit' }, mode: 'local', isolation: { kind: 'process', sharedProcessAcknowledged: true }, hubOrigin: null, loginPath: '/api/auth/login' };
const multiMe: AuthMeResponse = {
  principal: { kind: 'user', hubUserId: '4821', via: 'cookie', user: { id: '4821', email: 'ada@example.test', name: 'Ada' } },
  mode: 'multi-user', isolation: { kind: 'kubernetes', sharedProcessAcknowledged: false }, hubOrigin: 'https://hub.acme.internal', loginPath: '/api/auth/login',
};
const row = (over: Partial<GitLabAgentReadRow>): GitLabAgentReadRow => ({ at: '2026-11-03T08:00:00.000Z', verb: 'read', repository: { id: 4217, pathWithNamespace: 'ai-engineering/infery-ui' }, ref: 'main', odProjectId: 'p-1', runId: 'r-1', ...over });

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
let calls: string[] = [];
function installFetch(respond: (url: string) => Response) {
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push(url);
    return respond(url);
  }));
}
const mount = () => render(<I18nProvider initial="en"><GitLabReadsBlock /></I18nProvider>);

describe('GitLabReadsBlock (#27 G3)', () => {
  beforeEach(() => authSessionStore.reset());
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    authSessionStore.reset();
  });

  it('local mode: renders nothing and never asks for the history', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: localMe }));
    installFetch(() => json(404, {}));
    mount();
    await act(async () => {});
    expect(screen.queryByTestId('gitlab-reads-block')).toBeNull();
    expect(calls.filter((u) => u.startsWith('/api/gitlab'))).toEqual([]);
  });

  it('lists rows (repository, version, action, project) and pages with the cursor', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    installFetch((url) => {
      if (url === '/api/gitlab/agent-reads?limit=20') return json(200, { items: [row({}), row({ verb: 'resolve', repository: { id: null, pathWithNamespace: null }, ref: null, odProjectId: null, runId: null })], nextCursor: '17' });
      if (url === '/api/gitlab/agent-reads?limit=20&cursor=17') return json(200, { items: [row({ verb: 'tree', repository: { id: 9001, pathWithNamespace: null }, ref: 'v1.0.0' })], nextCursor: null });
      return json(404, {});
    });
    mount();
    const rows = await screen.findAllByTestId('gitlab-reads-row');
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain('ai-engineering/infery-ui');
    expect(rows[0]!.textContent).toContain('main');
    expect(rows[0]!.textContent).toContain('Read files');
    expect(rows[0]!.querySelector('a')?.getAttribute('href')).toContain('p-1');
    expect(rows[1]!.textContent).toContain('(repository search)');
    fireEvent.click(screen.getByTestId('gitlab-reads-more'));
    await waitFor(() => expect(screen.getAllByTestId('gitlab-reads-row')).toHaveLength(3));
    expect(screen.getAllByTestId('gitlab-reads-row')[2]!.textContent).toContain('#9001');
    expect(screen.queryByTestId('gitlab-reads-more')).toBeNull();
  });

  it('empty state, and a failure that does not pretend to be empty', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    installFetch(() => json(200, { items: [], nextCursor: null }));
    mount();
    expect((await screen.findByTestId('gitlab-reads-empty')).textContent).toContain('No agent has read GitLab');
    cleanup();
    installFetch(() => json(503, { error: { code: 'GITLAB_UNAVAILABLE', message: 'x' } }));
    mount();
    expect((await screen.findByTestId('gitlab-reads-error')).textContent).toContain('could not be loaded');
    expect(screen.queryByTestId('gitlab-reads-empty')).toBeNull();
  });
});
