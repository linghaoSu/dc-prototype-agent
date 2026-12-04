// @vitest-environment jsdom
// F14a §5 · Settings → Account & keys → GitLab access block.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthGitLabResponse, AuthMeResponse } from '@open-design/contracts';

import { I18nProvider } from '../../../src/i18n';
import { gitlabAccessStore } from '../../../src/runtime/account/use-gitlab-access';
import { authSessionStore } from '../../../src/runtime/auth/use-auth-session';
import { GitLabAccessBlock } from '../../../src/components/settings/account/GitLabAccessBlock';

const localMe: AuthMeResponse = { principal: { kind: 'local-implicit' }, mode: 'local', isolation: { kind: 'process', sharedProcessAcknowledged: true }, hubOrigin: null, loginPath: '/api/auth/login' };
const multiMe: AuthMeResponse = {
  principal: { kind: 'user', hubUserId: '4821', via: 'cookie', user: { id: '4821', email: 'ada@example.test', name: 'Ada' } },
  mode: 'multi-user', isolation: { kind: 'kubernetes', sharedProcessAcknowledged: false }, hubOrigin: 'https://hub.acme.internal', loginPath: '/api/auth/login',
};
const insufficient: AuthGitLabResponse = { url: 'https://gitlab.acme.internal', pagesUrl: null, id: 4821, username: 'ada', scope: ['read_user'], scopeSufficient: false, reconsentPath: '/api/auth/gitlab/reconsent' };
const granted: AuthGitLabResponse = { ...insufficient, scope: ['api', 'read_user', 'write_repository'], scopeSufficient: true };

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
let calls: { url: string; method: string }[] = [];
function installFetch(routes: Record<string, () => Response>) {
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? 'GET';
    calls.push({ url, method });
    const route = routes[`${method} ${url}`];
    if (!route) throw new TypeError(`unrouted ${method} ${url}`);
    return route();
  }));
}

const mount = () => render(<I18nProvider initial="en"><GitLabAccessBlock /></I18nProvider>);

describe('GitLabAccessBlock (F14a)', () => {
  beforeEach(() => {
    authSessionStore.reset();
    gitlabAccessStore.reset();
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    authSessionStore.reset();
    gitlabAccessStore.reset();
  });

  it('local mode: renders nothing and never fetches', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: localMe }));
    installFetch({});
    mount();
    await act(async () => {});
    expect(screen.queryByTestId('gitlab-access-block')).toBeNull();
    expect(calls.filter((c) => c.url.startsWith('/api/auth/gitlab'))).toEqual([]);
  });

  it('insufficient grant: consent banner with product copy; Continue posts reconsent and opens the hub URL', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    let status = insufficient;
    installFetch({
      'GET /api/auth/gitlab': () => json(200, status),
      'POST /api/auth/gitlab/reconsent': () => json(200, { authorizationUrl: 'https://hub.acme.internal/console/oauth/reconsent?rc=x', scope: ['read_user', 'api', 'write_repository'] }),
    });
    const opened: string[] = [];
    gitlabAccessStore.setOpener((url) => {
      opened.push(url);
      return true;
    });
    mount();
    await act(async () => {});
    const block = screen.getByTestId('gitlab-access-block');
    expect(block.getAttribute('data-sufficient')).toBe('false');
    const banner = screen.getByTestId('gitlab-access-banner');
    expect(banner.textContent).toContain('Connect Design Loom to your projects on gitlab.acme.internal');
    expect(block.textContent).toContain('create and update projects on gitlab.acme.internal on your behalf');
    // F14 §5.0 vocabulary: no git nouns in the copy.
    expect(block.textContent).not.toMatch(/\b(repo|repository|branch|commit|push|clone)\b/i);
    expect(screen.queryByTestId('gitlab-access-pill')).toBeNull();
    expect(screen.getByTestId('gitlab-access-scopes').textContent).toBe('read_user');

    fireEvent.click(screen.getByRole('button', { name: 'Continue to GitLab' }));
    await act(async () => {});
    expect(calls.some((c) => c.method === 'POST' && c.url === '/api/auth/gitlab/reconsent')).toBe(true);
    expect(opened).toEqual(['https://hub.acme.internal/console/oauth/reconsent?rc=x']);
    expect(screen.getByTestId('gitlab-access-opened')).toBeTruthy();

    // Coming back to the tab after consent refetches and the block flips.
    status = granted;
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {});
    expect(screen.getByTestId('gitlab-access-block').getAttribute('data-sufficient')).toBe('true');
    expect(screen.getByTestId('gitlab-access-pill').textContent).toBe('Project access granted');
    expect(screen.queryByTestId('gitlab-access-banner')).toBeNull();
  });

  it('sufficient grant: pill, scopes and a Re-connect action; reconsent failure shows an inline alert', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    installFetch({
      'GET /api/auth/gitlab': () => json(200, granted),
      'POST /api/auth/gitlab/reconsent': () => json(503, { error: { code: 'HUB_UNAVAILABLE', message: 'x' } }),
    });
    mount();
    await act(async () => {});
    expect(screen.getByTestId('gitlab-access-pill').textContent).toBe('Project access granted');
    expect(screen.getByText('GitLab account @ada')).toBeTruthy();
    fireEvent.click(screen.getByTestId('gitlab-access-reconnect'));
    await act(async () => {});
    expect(screen.getByRole('alert').textContent).toContain('Could not start the GitLab confirmation');
  });

  it('hub without GitLab (404): renders nothing', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    installFetch({ 'GET /api/auth/gitlab': () => json(404, { error: { code: 'GITLAB_NOT_CONFIGURED', message: 'x' } }) });
    mount();
    await act(async () => {});
    expect(screen.queryByTestId('gitlab-access-block')).toBeNull();
  });
});
