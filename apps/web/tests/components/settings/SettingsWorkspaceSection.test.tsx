// @vitest-environment jsdom
// F14b §7 · ONE native Workspace section with publishing policy and upgrades.
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthGitLabResponse, AuthMeResponse, WorkspaceCollabContext, WorkspaceSettingsResponse } from '@open-design/contracts';

import { I18nProvider } from '../../../src/i18n';
import { gitlabAccessStore } from '../../../src/runtime/account/use-gitlab-access';
import { workspaceSettingsStore } from '../../../src/runtime/account/use-workspace-settings';
import { authSessionStore } from '../../../src/runtime/auth/use-auth-session';
import { SettingsWorkspaceSection } from '../../../src/components/SettingsWorkspaceSection';

const localMe: AuthMeResponse = { principal: { kind: 'local-implicit' }, mode: 'local', isolation: { kind: 'process', sharedProcessAcknowledged: true }, hubOrigin: null, loginPath: '/api/auth/login' };
const multiMe: AuthMeResponse = {
  principal: { kind: 'user', hubUserId: '4821', via: 'cookie', user: { id: '4821', email: 'ada@example.test', name: 'Ada' } },
  mode: 'multi-user', isolation: { kind: 'kubernetes', sharedProcessAcknowledged: false }, hubOrigin: 'https://hub.acme.internal', loginPath: '/api/auth/login',
};
const granted: AuthGitLabResponse = { url: 'https://gitlab.acme.internal', pagesUrl: null, id: 4821, username: 'ada', scope: ['api', 'read_user', 'write_repository'], scopeSufficient: true, reconsentPath: '/api/auth/gitlab/reconsent' };
const owner: WorkspaceCollabContext = {
  workspaceId: 'g1000', workspaceType: 'team', workspaceMemberId: 'm1', role: 'owner', gitlabAccessLevel: 50, memberStatus: 'active', lifecycleState: 'active',
  permissions: { canManageMembers: true, canInviteMembers: true, canShareProjects: true, canWriteSyncedFiles: true, canViewWorkspaceSettings: true, canManageSharedResources: true },
  workspaceName: 'Platform Design',
} as unknown as WorkspaceCollabContext;
const member: WorkspaceCollabContext = {
  ...owner,
  role: 'member',
  gitlabAccessLevel: 30,
  permissions: {
    ...owner.permissions,
    canViewWorkspaceSettings: false,
    canManageMembers: false,
    canInviteMembers: false,
    canManageSharedResources: false,
  },
} as WorkspaceCollabContext;
const settings: WorkspaceSettingsResponse = { mergePolicy: 'requires_approval', requiredApprovals: 1, revision: 3, updatedAt: 'u', updatedBy: '4821', source: 'stored', canEdit: true };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function installFetch() {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === '/api/auth/gitlab') return json(200, granted);
    if (url === '/api/workspaces/g1000/settings') return json(200, { ...settings, canEdit: false });
    throw new TypeError(`unrouted ${url}`);
  }));
}
const mount = (context: WorkspaceCollabContext, multiUser: boolean) =>
  render(<I18nProvider initial="en"><SettingsWorkspaceSection context={context} multiUser={multiUser} /></I18nProvider>);

describe('SettingsWorkspaceSection (F14b)', () => {
  beforeEach(() => {
    authSessionStore.reset();
    gitlabAccessStore.reset();
    workspaceSettingsStore.reset();
    installFetch();
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('single-user mode has no workspace policy section', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: localMe }));
    mount(owner, false);
    expect(screen.queryByTestId('settings-workspace-section')).toBeNull();
    expect(screen.queryByTestId('workspace-merge-policy')).toBeNull();
  });

  it('multi-user owner: ONE section holding the native policy block', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    mount(owner, true);
    await waitFor(() => expect(screen.getByTestId('workspace-merge-policy')).toBeTruthy());
    const sections = screen.getAllByTestId('settings-workspace-section');
    expect(sections).toHaveLength(1);
    expect(sections[0]!.contains(screen.getByTestId('workspace-merge-policy'))).toBe(true);
  });

  it('multi-user member without the edit permission still sees the read-only policy block', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: multiMe }));
    mount(member, true);
    await waitFor(() => expect(screen.getByTestId('workspace-merge-policy')).toBeTruthy());
    expect(screen.getAllByTestId('settings-workspace-section')).toHaveLength(1);
  });
});
