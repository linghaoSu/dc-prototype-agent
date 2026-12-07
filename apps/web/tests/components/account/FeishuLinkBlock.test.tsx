// @vitest-environment jsdom
// docs/next/feishu.md §5 — Settings → Account & keys → Feishu card and its QR code.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { I18nProvider } from '../../../src/i18n';
import { FeishuLinkBlock } from '../../../src/components/settings/account/FeishuLinkBlock';
import { FeishuQrCode } from '../../../src/components/settings/account/FeishuQrCode';
import { parseWorkbenchRoute } from '../../../src/workbench/workbench-router';

const UNLINKED = {
  configured: true, methods: ['qr'], method: null, tenantBrand: null, appId: null, canConfigure: false, setupIssue: null, linked: false, status: null,
  name: null, avatarUrl: null, email: null, gitlabEmail: 'alice@example.test', emailMismatch: false, scopes: [], linkedAt: null, reauthReason: null,
};
const LINKED = { ...UNLINKED, linked: true, status: 'linked', method: 'qr_app', tenantBrand: 'feishu', appId: 'cli_personal_1', linkedAt: '2026-11-19T00:00:00.000Z' };
const OAUTH_METHODS = ['qr', 'oauth'];
const OAUTH_LINKED = { ...LINKED, methods: OAUTH_METHODS, method: 'oauth', appId: null, scopes: ['offline_access'] };
const OAUTH_CONSENT = { authorizeUrl: 'https://accounts.feishu.cn/open-apis/authen/v1/authorize?state=fixture', expiresAt: '2026-11-19T00:10:00.000Z' };
const ID = 'a'.repeat(32);
const QR = 'https://open.feishu.cn/page/launcher?user_code=X&from=onboard';
const pending = { id: ID, status: 'pending', qrUrl: QR, expiresAt: '2026-11-19T00:10:00.000Z', intervalSec: 5, error: null };
const AUTH_ID = 'b'.repeat(32);
const AUTH_QR = 'https://accounts.feishu.cn/oauth/v1/device/verify?flow_id=1';
const authPending = { id: AUTH_ID, status: 'pending', qrUrl: AUTH_QR, expiresAt: '2026-11-19T00:10:00.000Z', intervalSec: 5, error: null };

type Handler = (method: string, url: string, body: unknown) => { status?: number; body: unknown };
let handler: Handler;
let calls: Array<{ method: string; url: string; body: unknown }>;

beforeEach(() => {
  calls = [];
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, body });
    const answer = handler(method, url, body);
    return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200, headers: { 'content-type': 'application/json' } });
  }));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const renderBlock = () => render(<I18nProvider initial="en"><FeishuLinkBlock navigate={vi.fn()} /></I18nProvider>);

describe('FeishuQrCode', () => {
  it('draws the code as SVG modules with an accessible label', () => {
    render(<FeishuQrCode text={QR} label="Scan with Feishu" />);
    const svg = screen.getByTestId('feishu-qr-code');
    expect(svg.getAttribute('aria-label')).toBe('Scan with Feishu');
    expect(svg.querySelector('rect')).toHaveAttribute('fill', 'var(--qr-ground)');
    expect(svg.querySelector('path')).toHaveAttribute('fill', 'var(--qr-ink)');
    expect(svg.querySelector('path')!.getAttribute('d')!.length).toBeGreaterThan(100);
  });
});

describe('FeishuLinkBlock', () => {
  it('is hidden when the server offers no method', async () => {
    handler = () => ({ body: { ...UNLINKED, configured: false, methods: [] } });
    renderBlock();
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(screen.queryByTestId('feishu-link-block')).toBeNull();
  });

  it('explains a missing egress credential instead of offering a link', async () => {
    handler = () => ({ body: { ...UNLINKED, configured: false, methods: [], setupIssue: 'egress_credential_missing' } });
    renderBlock();
    expect((await screen.findByTestId('feishu-link-unconfigured')).textContent).toContain('egress credential');
    expect(screen.queryByTestId('feishu-link-start')).toBeNull();
  });

  it('links by QR: shows the code, polls the session, then shows the link and chains the document-access scan', async () => {
    let reads = 0;
    handler = (method, url) => {
      if (url.endsWith('/api/user/feishu') && method === 'GET') return { body: reads >= 2 ? LINKED : UNLINKED };
      if (url.endsWith('/onboard') && method === 'POST') return { body: pending };
      if (url.endsWith('/authorize') && method === 'POST') return { body: authPending };
      if (url.includes('/authorize/')) return { body: authPending };
      reads += 1;
      return { body: reads >= 2 ? { ...pending, status: 'completed', qrUrl: null } : pending };
    };
    renderBlock();
    fireEvent.click(await screen.findByTestId('feishu-link-start'));
    expect(await screen.findByTestId('feishu-qr-code')).toBeTruthy();
    expect(calls.find((c) => c.method === 'POST')!.body).toEqual({});
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(await screen.findByTestId('feishu-link-name')).toBeTruthy();
    expect(screen.getByTestId('feishu-link-name').textContent).toContain('Linked by QR');
    expect(screen.getByTestId('feishu-link-result').textContent).toBe('Feishu account linked.');
    // The link QR is gone; the second scan (document access) starts on its own.
    await waitFor(() => expect(screen.getByTestId('feishu-doc-access').getAttribute('data-status')).toBe('session-pending'));
    expect(calls.filter((c) => c.method === 'POST' && c.url.endsWith('/api/user/feishu/authorize'))).toHaveLength(1);
    expect(screen.getAllByTestId('feishu-qr-code')).toHaveLength(1);
  });

  it('document access: a linked person authorizes by the second scan, then sees their name and the authorized state', async () => {
    let authorized = false;
    handler = (method, url) => {
      if (url.endsWith('/api/user/feishu') && method === 'GET') {
        const linked = { ...LINKED, methods: OAUTH_METHODS };
        return { body: authorized
          ? { ...linked, name: 'Alice Feishu', userAuth: { status: 'authorized', reason: null, scopes: ['docx:document:readonly'], missingScopes: [], authorizedAt: '2026-11-19T00:01:00.000Z' } }
          : linked };
      }
      if (url.endsWith('/authorize') && method === 'POST') return { body: authPending };
      authorized = true;
      return { body: { ...authPending, status: 'completed', qrUrl: null } };
    };
    renderBlock();
    expect((await screen.findByTestId('feishu-doc-access')).getAttribute('data-status')).toBe('none');
    expect(screen.queryByRole('button', { name: 'Authorize group notifications' })).toBeNull();
    fireEvent.click(screen.getByTestId('feishu-doc-access-start'));
    expect(await screen.findByTestId('feishu-qr-code')).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    await waitFor(() => expect(screen.getByTestId('feishu-doc-access').getAttribute('data-status')).toBe('authorized'));
    expect(screen.getByTestId('feishu-link-name').textContent).toBe('Alice Feishu · Feishu');
    expect(screen.queryByTestId('feishu-doc-access-start')).toBeNull();
  });

  it('requests task scopes when the linked user chooses task access', async () => {
    handler = (method, url) => {
      if (url.endsWith('/api/user/feishu') && method === 'GET') return { body: LINKED };
      return { body: authPending };
    };
    renderBlock();
    fireEvent.click(await screen.findByRole('button', { name: 'Authorize Feishu task access' }));
    expect(await screen.findByText('Scan with Feishu to let the Workbench create, read, and sync Feishu tasks.')).toBeTruthy();
    expect(calls.filter((call) => call.method === 'POST')).toEqual([
      { method: 'POST', url: '/api/user/feishu/authorize', body: { extension: 'tickets' } },
    ]);
  });

  it('a failed session read cancels the hub session and offers a new code', async () => {
    handler = (method, url) => {
      if (url.endsWith('/api/user/feishu')) return { body: UNLINKED };
      if (url.endsWith('/onboard') && method === 'POST') return { body: pending };
      if (method === 'DELETE') return { body: { ...pending, status: 'cancelled', qrUrl: null } };
      return { status: 503, body: { error: { code: 'HUB_UNAVAILABLE', message: 'down' } } };
    };
    renderBlock();
    fireEvent.click(await screen.findByTestId('feishu-link-start'));
    await screen.findByTestId('feishu-qr-code');
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(await screen.findByTestId('feishu-qr-regenerate')).toBeTruthy();
    await waitFor(() => expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith(`/onboard/${ID}`))).toBe(true));
  });

  it('re-authorizing a linked account asks the server to re-link explicitly; unlink confirms first', async () => {
    handler = (method, url) => {
      if (url.endsWith('/api/user/feishu') && method === 'GET') return { body: { ...LINKED, status: 'needs_reauth', reauthReason: 'key_unavailable' } };
      if (url.endsWith('/api/user/feishu') && method === 'DELETE') return { body: UNLINKED };
      return { body: pending };
    };
    renderBlock();
    const banner = await screen.findByTestId('feishu-link-reauth');
    fireEvent.click(banner.querySelector('button')!);
    await screen.findByTestId('feishu-qr-code');
    expect(calls.find((c) => c.method === 'POST')!.body).toEqual({ relink: true });
    fireEvent.click(screen.getByTestId('feishu-qr-cancel'));
    fireEvent.click(await screen.findByTestId('feishu-link-unlink'));
    fireEvent.click(await screen.findByTestId('confirm-danger-accept'));
    await waitFor(() => expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/api/user/feishu'))).toBe(true));
  });

  it.each([
    { locale: 'en', button: 'Authorize group notifications' },
    { locale: 'zh-CN', button: '授权群聊通知' },
  ] as const)('offers explicit group-notification consent to an existing OAuth link in $locale', async ({ locale, button }) => {
    handler = (method) => ({ body: method === 'GET' ? OAUTH_LINKED : OAUTH_CONSENT });
    const navigate = vi.fn();
    render(<I18nProvider initial={locale}><FeishuLinkBlock navigate={navigate} /></I18nProvider>);
    const action = await screen.findByRole('button', { name: button });
    expect(calls.filter((call) => call.method === 'POST')).toEqual([]);
    fireEvent.click(action);
    await waitFor(() => expect(navigate).toHaveBeenCalledWith(OAUTH_CONSENT.authorizeUrl));
    expect(calls.filter((call) => call.method === 'POST')).toEqual([
      { method: 'POST', url: '/api/user/feishu/link', body: { scopeGroups: ['im'] } },
    ]);
  });

  it('uses default scopes for ordinary browser linking', async () => {
    handler = (method) => ({ body: method === 'GET' ? { ...UNLINKED, methods: OAUTH_METHODS } : OAUTH_CONSENT });
    const navigate = vi.fn();
    render(<I18nProvider initial="en"><FeishuLinkBlock navigate={navigate} /></I18nProvider>);
    fireEvent.click(await screen.findByTestId('feishu-link-oauth'));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith(OAUTH_CONSENT.authorizeUrl));
    expect(calls.filter((call) => call.method === 'POST')).toEqual([
      { method: 'POST', url: '/api/user/feishu/link', body: {} },
    ]);
  });

  it('keeps the project-scoped Settings route after consuming the OAuth result', async () => {
    const before = window.location.href;
    handler = (method) => ({ body: method === 'GET' ? { ...UNLINKED, methods: OAUTH_METHODS } : OAUTH_CONSENT });
    const navigate = vi.fn();
    const { unmount } = render(<I18nProvider initial="en"><FeishuLinkBlock navigate={navigate} returnProjectId="team-project" /></I18nProvider>);
    fireEvent.click(await screen.findByTestId('feishu-link-oauth'));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith(OAUTH_CONSENT.authorizeUrl));
    expect(calls.find((call) => call.method === 'POST')?.body).toEqual({ returnProjectId: 'team-project' });
    unmount();

    try {
      handler = () => ({ body: OAUTH_LINKED });
      window.history.replaceState(null, '', '/settings?feishu=linked&section=feishu&projectId=team-project');
      renderBlock();
      expect((await screen.findByTestId('feishu-link-result')).textContent).toBe('Feishu account linked.');
      expect(window.location.search).toBe('?section=feishu&projectId=team-project');
      expect(parseWorkbenchRoute(window.location.pathname, window.location.search)).toEqual({
        page: 'settings', section: 'feishu', projectId: 'team-project',
      });
    } finally {
      window.history.replaceState(null, '', before);
    }
  });

  it('shows the group information grant after shared OAuth consent', async () => {
    handler = () => ({ body: { ...OAUTH_LINKED, scopes: ['offline_access', 'im:chat:readonly'] } });
    renderBlock();
    expect(await screen.findByText('View group information')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Authorize group notifications' })).toBeNull();
  });

  it('warns, without blocking, when the OAuth link email differs from GitLab', async () => {
    handler = () => ({ body: { ...LINKED, method: 'oauth', appId: null, name: 'Alice F', email: 'alice@corp.test', emailMismatch: true } });
    renderBlock();
    expect((await screen.findByTestId('feishu-link-email-mismatch')).textContent).toContain('alice@corp.test');
    expect(screen.getByTestId('feishu-link-unlink')).toBeTruthy();
  });
});
