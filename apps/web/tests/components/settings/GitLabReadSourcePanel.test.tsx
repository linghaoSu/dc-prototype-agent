// @vitest-environment jsdom
// #27 G3 · Settings → Integrations → GitLab (single-user): choose where agent
// GitLab reads get their token — glab or the git credential helper — for one
// instance. Same `/api/gitlab/read-config` route as `od gitlab config`; the
// form never has a token field.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { I18nProvider } from '../../../src/i18n';
import { GitLabReadSourcePanel } from '../../../src/components/settings/GitLabReadSourcePanel';
import { resetGitLabReadStatusForTests } from '../../../src/runtime/gitlab-read/use-gitlab-read-status';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

let checkOk = true;

function daemon() {
  let config: { url: string; source: string } | null = null;
  const puts: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/gitlab/read-status') return json(200, config ? { available: true, code: null, multiUser: false, host: new URL(config.url).host } : { available: false, code: 'GITLAB_READ_NOT_CONFIGURED', multiUser: false, host: null });
    if (url === '/api/gitlab/read-config/check') return json(200, config ? (checkOk ? { ok: true, host: 'gitlab.example.test', code: null, message: null } : { ok: false, host: 'gitlab.example.test', code: 'GITLAB_READ_NOT_CONFIGURED', message: 'glab has no login for gitlab.example.test' }) : { ok: false, host: null, code: 'GITLAB_READ_NOT_CONFIGURED', message: 'x' });
    if (url === '/api/gitlab/read-config' && (init?.method ?? 'GET') === 'GET') return json(200, { config });
    if (url === '/api/gitlab/read-config' && init?.method === 'PUT') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      puts.push(body);
      if (body.clear) { config = null; return json(200, { config: null }); }
      if (String(body.url).startsWith('http://')) return json(400, { error: { code: 'BAD_REQUEST', message: 'url' } });
      config = { url: String(body.url).replace(/\/$/u, ''), source: String(body.source) };
      return json(200, { config });
    }
    return json(404, {});
  }));
  return { puts };
}

const mount = () => render(<I18nProvider initial="en"><GitLabReadSourcePanel /></I18nProvider>);

describe('GitLabReadSourcePanel (#27 G3)', () => {
  it('says it is a convenience, not a permission boundary (review S2)', async () => {
    daemon();
    mount();
    await screen.findByTestId('gitlab-read-source-status');
    expect(screen.getByTestId('gitlab-read-source').textContent).toMatch(/not a permission boundary/iu);
  });

  it('Check sign-in asks the daemon to try the login and shows the answer (review S5)', async () => {
    daemon();
    mount();
    await screen.findByTestId('gitlab-read-source-status');
    fireEvent.change(screen.getByTestId('gitlab-read-source-url'), { target: { value: 'https://gitlab.example.test' } });
    fireEvent.click(screen.getByTestId('gitlab-read-source-save'));
    fireEvent.click(await screen.findByTestId('gitlab-read-source-check'));
    expect((await screen.findByTestId('gitlab-read-source-check-result')).textContent).toContain('GitLab accepted the login for gitlab.example.test');
    checkOk = false;
    fireEvent.click(screen.getByTestId('gitlab-read-source-check'));
    await waitFor(() => expect(screen.getByTestId('gitlab-read-source-check-result').textContent).toContain('glab has no login for gitlab.example.test'));
    checkOk = true;
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    resetGitLabReadStatusForTests();
  });

  it('not set up → save glab for an instance → status says agents can read it; no token field anywhere', async () => {
    const d = daemon();
    mount();
    expect((await screen.findByTestId('gitlab-read-source-status')).textContent).toContain('Not set up');
    expect(document.querySelector('input[type="password"]')).toBeNull();
    fireEvent.change(screen.getByTestId('gitlab-read-source-url'), { target: { value: 'https://gitlab.example.test/' } });
    fireEvent.change(screen.getByTestId('gitlab-read-source-kind'), { target: { value: 'glab' } });
    fireEvent.click(screen.getByTestId('gitlab-read-source-save'));
    await waitFor(() => expect(screen.getByTestId('gitlab-read-source-status').textContent).toContain('Agents can read gitlab.example.test'));
    expect(d.puts).toEqual([{ url: 'https://gitlab.example.test/', source: 'glab' }]);
  });

  it('a refused URL shows the hint; Turn off clears the source', async () => {
    const d = daemon();
    mount();
    await screen.findByTestId('gitlab-read-source-status');
    fireEvent.change(screen.getByTestId('gitlab-read-source-url'), { target: { value: 'http://gitlab.example.test' } });
    fireEvent.click(screen.getByTestId('gitlab-read-source-save'));
    expect((await screen.findByTestId('gitlab-read-source-error')).textContent).toContain('https address');
    fireEvent.change(screen.getByTestId('gitlab-read-source-url'), { target: { value: 'https://gitlab.example.test' } });
    fireEvent.change(screen.getByTestId('gitlab-read-source-kind'), { target: { value: 'git-credential' } });
    fireEvent.click(screen.getByTestId('gitlab-read-source-save'));
    await waitFor(() => expect(screen.getByTestId('gitlab-read-source-status').textContent).toContain('Agents can read'));
    fireEvent.click(screen.getByTestId('gitlab-read-source-clear'));
    await waitFor(() => expect(screen.getByTestId('gitlab-read-source-status').textContent).toContain('Not set up'));
    expect(d.puts.at(-1)).toEqual({ clear: true });
  });
});
