// @vitest-environment jsdom
// F14b §7 (T5-w) · Settings → Workspace → publishing policy.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthGitLabResponse, AuthMeResponse, WorkspaceCollabContext, WorkspaceSettingsResponse } from '@open-design/contracts';

import { I18nProvider } from '../../../src/i18n';
import { gitlabAccessStore } from '../../../src/runtime/account/use-gitlab-access';
import { workspaceSettingsStore } from '../../../src/runtime/account/use-workspace-settings';
import { authSessionStore } from '../../../src/runtime/auth/use-auth-session';
import { WorkspaceSection } from '../../../src/components/settings/workspace/WorkspaceSection';

const localMe: AuthMeResponse = { principal: { kind: 'local-implicit' }, mode: 'local', isolation: { kind: 'process', sharedProcessAcknowledged: true }, hubOrigin: null, loginPath: '/api/auth/login' };
const multiMe: AuthMeResponse = {
  principal: { kind: 'user', hubUserId: '4821', via: 'cookie', user: { id: '4821', email: 'ada@example.test', name: 'Ada' } },
  mode: 'multi-user', isolation: { kind: 'kubernetes', sharedProcessAcknowledged: false }, hubOrigin: 'https://hub.acme.internal', loginPath: '/api/auth/login',
};
const granted: AuthGitLabResponse = { url: 'https://gitlab.acme.internal', pagesUrl: null, id: 4821, username: 'ada', scope: ['api', 'read_user', 'write_repository'], scopeSufficient: true, reconsentPath: '/api/auth/gitlab/reconsent' };
const insufficient: AuthGitLabResponse = { ...granted, scope: ['read_user'], scopeSufficient: false };

const team: WorkspaceCollabContext = {
  workspaceId: 'g1000', workspaceType: 'team', workspaceMemberId: 'm1', role: 'owner', gitlabAccessLevel: 50, memberStatus: 'active', lifecycleState: 'active',
  permissions: { canManageMembers: true, canInviteMembers: true, canShareProjects: true, canWriteSyncedFiles: true, canViewWorkspaceSettings: true, canManageSharedResources: true },
  workspaceName: 'Platform Design',
} as unknown as WorkspaceCollabContext;
const personal: WorkspaceCollabContext = { ...team, workspaceId: 'u4821', workspaceType: 'personal', workspaceName: 'Ada' } as WorkspaceCollabContext;

const ownerSettings: WorkspaceSettingsResponse = { mergePolicy: 'requires_approval', requiredApprovals: 1, revision: 3, updatedAt: 'u', updatedBy: '4821', source: 'stored', canEdit: true };
const memberSettings: WorkspaceSettingsResponse = { ...ownerSettings, canEdit: false };

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const apiError = (status: number, code: string, details: Record<string, unknown> = {}) => json(status, { error: { code, message: code, details } });
let calls: { url: string; method: string; body: unknown }[] = [];
function installFetch(routes: Record<string, (body: unknown) => Response>) {
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, body });
    const route = routes[`${method} ${url}`];
    if (!route) throw new TypeError(`unrouted ${method} ${url}`);
    return route(body);
  }));
}

const mount = (context: WorkspaceCollabContext) => render(<I18nProvider initial="en"><WorkspaceSection context={context} /></I18nProvider>);

describe('WorkspaceSection (F14b)', () => {
  beforeEach(() => {
    authSessionStore.reset();
    gitlabAccessStore.reset();
    workspaceSettingsStore.reset();
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    authSessionStore.reset();
    gitlabAccessStore.reset();
    workspaceSettingsStore.reset();
  });

  it('local mode renders nothing and never fetches', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: localMe }));
    installFetch({});
    mount(team);
    await act(async () => {});
    expect(screen.queryByTestId('workspace-merge-policy')).toBeNull();
    expect(calls.filter((c) => c.url.includes('/api/workspaces/'))).toEqual([]);
  });

  it('owner: radios enabled, save PUTs the loaded revision, then shows Saved and the refreshed value', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    let stored = ownerSettings;
    installFetch({
      'GET /api/auth/gitlab': () => json(200, granted),
      'GET /api/workspaces/g1000/settings': () => json(200, stored),
      'PUT /api/workspaces/g1000/settings': (body) => {
        const b = body as { mergePolicy: string; requiredApprovals?: number; revision: number };
        stored = { ...stored, mergePolicy: b.mergePolicy as 'direct_merge', requiredApprovals: b.requiredApprovals ?? 0, revision: b.revision + 1 };
        return json(200, { revision: stored.revision, updatedAt: 'u2' });
      },
    });
    mount(team);
    await waitFor(() => expect(screen.getByTestId('workspace-merge-policy')).toBeTruthy());
    expect(screen.getByTestId('workspace-merge-policy').textContent).toContain('Publishing in Platform Design');
    expect(screen.getByTestId('workspace-merge-policy').textContent).toContain('gitlab.acme.internal');
    const direct = screen.getByTestId('merge-policy-direct') as HTMLInputElement;
    const approval = screen.getByTestId('merge-policy-approval') as HTMLInputElement;
    expect(direct.disabled).toBe(false);
    expect(approval.checked).toBe(true);
    const save = screen.getByTestId('workspace-merge-policy-save') as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(direct);
    expect(save.disabled).toBe(false);
    await act(async () => { fireEvent.click(save); });
    await waitFor(() => expect(screen.getByTestId('workspace-merge-policy-saved')).toBeTruthy());
    const put = calls.find((c) => c.method === 'PUT');
    expect(put?.body).toEqual({ mergePolicy: 'direct_merge', revision: 3 });
    expect((screen.getByTestId('merge-policy-direct') as HTMLInputElement).checked).toBe(true);
    // Vocabulary: the GitLab noun only in the hint; no git nouns anywhere.
    expect(screen.getByTestId('workspace-merge-policy').textContent).not.toMatch(/\b(sha|commit|branch|HEAD|revert|checkout|merge|rebase|push|pull|clone|MR|repo)\b/);
  });

  it('member: control disabled with the read-only hint and no save button', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    installFetch({
      'GET /api/auth/gitlab': () => json(200, granted),
      'GET /api/workspaces/g1000/settings': () => json(200, memberSettings),
    });
    mount({ ...team, role: 'member' } as WorkspaceCollabContext);
    await waitFor(() => expect(screen.getByTestId('workspace-merge-policy-readonly')).toBeTruthy());
    expect((screen.getByTestId('merge-policy-direct') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByTestId('merge-policy-approvals') as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByTestId('workspace-merge-policy-save')).toBeNull();
  });

  it('409 on save shows the review banner and refetches; nothing is silently overwritten', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    let gets = 0;
    installFetch({
      'GET /api/auth/gitlab': () => json(200, granted),
      'GET /api/workspaces/g1000/settings': () => {
        gets += 1;
        return json(200, gets === 1 ? ownerSettings : { ...ownerSettings, mergePolicy: 'direct_merge', requiredApprovals: 0, revision: 4 });
      },
      'PUT /api/workspaces/g1000/settings': () => apiError(409, 'WORKSPACE_SETTINGS_CONFLICT', { revision: 4 }),
    });
    mount(team);
    await waitFor(() => expect(screen.getByTestId('workspace-merge-policy-save')).toBeTruthy());
    fireEvent.click(screen.getByTestId('merge-policy-direct'));
    await act(async () => { fireEvent.click(screen.getByTestId('workspace-merge-policy-save')); });
    await waitFor(() => expect(screen.getByTestId('workspace-merge-policy-conflict')).toBeTruthy());
    expect(screen.getByTestId('workspace-merge-policy-conflict').textContent).toContain('Someone else changed this');
    expect(gets).toBe(2);
    expect(workspaceSettingsStore.getSnapshot('g1000').data?.revision).toBe(4);
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(1);
  });

  it('428 on load hands the section to the consent block', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    installFetch({
      'GET /api/auth/gitlab': () => json(200, insufficient),
      'GET /api/workspaces/g1000/settings': () => apiError(428, 'GITLAB_SCOPE_UPGRADE_REQUIRED', { reconsentPath: '/api/auth/gitlab/reconsent' }),
    });
    mount(team);
    await waitFor(() => expect(screen.getByTestId('workspace-merge-policy-consent')).toBeTruthy());
    expect(screen.getByTestId('gitlab-access-banner')).toBeTruthy();
  });

  it('personal workspace shows the fixed copy and no control', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    installFetch({
      'GET /api/auth/gitlab': () => json(200, granted),
      'GET /api/workspaces/u4821/settings': () => json(200, { mergePolicy: 'direct_merge', requiredApprovals: 0, revision: 0, updatedAt: null, updatedBy: null, source: 'personal', canEdit: false }),
    });
    mount(personal);
    await waitFor(() => expect(screen.getByTestId('workspace-merge-policy-personal')).toBeTruthy());
    expect(screen.queryByTestId('merge-policy-control')).toBeNull();
  });

  it('every F14b key exists in every locale', async () => {
    const dir = join(__dirname, '../../../src/i18n/locales');
    const files = readdirSync(dir).filter((f) => f.endsWith('.ts'));
    expect(files).toHaveLength(2); // en + zh-CN
    const keys = ['settings.mergePolicyTitle', 'settings.mergePolicyHint', 'settings.mergePolicyDirect', 'settings.mergePolicyApproval', 'settings.mergePolicyApprovalsLabel', 'settings.mergePolicyReadOnly', 'settings.mergePolicyPersonal', 'settings.mergePolicyConflict', 'settings.mergePolicySaved', 'settings.mergePolicySave', 'settings.mergePolicyUnavailable'];
    for (const file of files) {
      const mod = (await import(join(dir, file))) as Record<string, Record<string, string>>;
      const dict = Object.values(mod).find((v) => v && typeof v === 'object' && 'settings.mergePolicyTitle' in v);
      expect(dict, file).toBeDefined();
      for (const key of keys) expect(typeof dict![key], `${file} ${key}`).toBe('string');
    }
  });
});
