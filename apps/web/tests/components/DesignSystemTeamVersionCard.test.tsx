// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DesignSystemGitLabMetadata, DesignSystemGitLabMutationResponse, WorkspaceCollabContext } from '@open-design/contracts';

import { DesignSystemTeamVersionCard } from '../../src/components/DesignSystemTeamVersionCard';
import { announceDesignSystemEditFailure } from '../../src/providers/design-system-edit-failure';
import { I18nProvider } from '../../src/i18n';

const mocks = vi.hoisted(() => ({
  catalogueRefresh: vi.fn(),
  checkRepair: vi.fn(),
  repair: vi.fn(),
  copy: vi.fn(),
  fetchGroups: vi.fn(),
  refresh: vi.fn(),
  versions: vi.fn(async () => ({ designSystemId: 'acme', latest: null, versions: [] })),
  retry: vi.fn(),
  transfer: vi.fn(),
  updateVisibility: vi.fn(),
  writeText: vi.fn(),
}));

vi.mock('../../src/providers/design-system-gitlab', () => ({
  checkDesignSystemRepair: (...args: unknown[]) => mocks.checkRepair(...args),
  repairDesignSystem: (...args: unknown[]) => mocks.repair(...args),
  copyDesignSystemGitLab: (...args: unknown[]) => mocks.copy(...args),
  fetchDesignSystemGitLab: (...args: unknown[]) => mocks.refresh(...args),
  fetchDesignSystemVersions: (...args: unknown[]) => mocks.versions(...(args as [])),
  refreshDesignSystemCatalogue: (...args: unknown[]) => mocks.catalogueRefresh(...args),
  retryDesignSystemGitLabScaffold: (...args: unknown[]) => mocks.retry(...args),
  transferDesignSystemGitLab: (...args: unknown[]) => mocks.transfer(...args),
  updateDesignSystemGitLabVisibility: (...args: unknown[]) => mocks.updateVisibility(...args),
}));

vi.mock('../../src/providers/user-account', () => ({
  fetchGitLabGroups: (...args: unknown[]) => mocks.fetchGroups(...args),
  GitLabScopeRequiredError: class GitLabScopeRequiredError extends Error {},
}));

vi.mock('../../src/runtime/account/use-gitlab-access', () => ({
  startGitLabReconsent: vi.fn(),
}));

vi.mock('../../src/runtime/account/use-workspace-settings', () => ({
  useWorkspaceSettings: () => ({ data: { mergePolicy: 'direct_merge', requiredApprovals: 0 } }),
}));

vi.mock('../../src/components/settings/DesignSystemUpgradesSection', () => ({
  DesignSystemUpgradesSection: () => <div data-testid="upgrades" />,
}));

const sheetProps = vi.hoisted(() => ({ current: null as null | Record<string, unknown> }));
vi.mock('../../src/components/DesignSystemProposeVersionSheet', () => ({
  DesignSystemProposeVersionSheet: (props: Record<string, unknown>) => { sheetProps.current = props; return null; },
}));

const workspaceContext = {
  workspaceId: 'ws-100',
  workspaceMemberId: 'member-100',
  workspaceType: 'team',
} as WorkspaceCollabContext;

function metadata(state: 'pending' | 'failed' | 'ready', visibility: DesignSystemGitLabMetadata['visibility'] = 'public'): DesignSystemGitLabMetadata {
  return {
    provider: 'gitlab',
    kind: 'design-system',
    backingProjectId: 'ds-acme',
    projectId: 42,
    pathWithNamespace: 'platform-design/acme',
    webUrl: 'https://gitlab.example.test/platform-design/acme',
    defaultBranch: 'main',
    visibility,
    groupId: 100,
    workspaceId: workspaceContext.workspaceId,
    scaffold: {
      state,
      step: state === 'failed' ? 'protect_tags' : 'probe_pages',
      code: state === 'failed' ? 'GITLAB_UNAVAILABLE' : null,
      attempt: 1,
      updatedAt: 1,
    },
    latest: null,
  };
}

const movedResult: DesignSystemGitLabMutationResponse = {
  designSystemId: 'acme',
  backingProjectId: 'ds-acme',
  gitlab: {
    ...metadata('ready'),
    pathWithNamespace: 'marketing/web/acme',
    webUrl: 'https://gitlab.example.test/marketing/web/acme',
    groupId: 200,
    workspaceId: 'ws-200',
  },
};

const copiedResult: DesignSystemGitLabMutationResponse = {
  designSystemId: 'acme-copy',
  backingProjectId: 'ds-acme-copy',
  gitlab: {
    ...metadata('pending'),
    backingProjectId: 'ds-acme-copy',
    projectId: 0,
    pathWithNamespace: '',
    webUrl: '',
    groupId: 200,
    workspaceId: 'ws-200',
  },
};

function renderCard(gitlab: DesignSystemGitLabMetadata, onLifecycleChanged = vi.fn(), canMutate = true) {
  render(
    <I18nProvider>
      <DesignSystemTeamVersionCard
        designSystemId="user:acme"
        title="Acme"
        gitlab={gitlab}
        canMutate={canMutate}
        workspaceContext={workspaceContext}
        onLifecycleChanged={onLifecycleChanged}
      />
    </I18nProvider>,
  );
  return { onLifecycleChanged };
}

describe('DesignSystemTeamVersionCard GitLab lifecycle', () => {
  beforeEach(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: mocks.writeText },
    });
    mocks.writeText.mockResolvedValue(undefined);
    mocks.retry.mockResolvedValue({});
    mocks.checkRepair.mockResolvedValue({ designSystemId: 'acme', base: 'a'.repeat(40), damaged: [], repairable: [], manual: [], canRepair: false });
    mocks.transfer.mockResolvedValue(movedResult);
    mocks.copy.mockResolvedValue(copiedResult);
    mocks.refresh.mockImplementation(async () => ({
      designSystemId: 'acme',
      backingProjectId: 'ds-acme',
      gitlab: metadata('ready'),
    }));
    mocks.fetchGroups.mockResolvedValue({
      personal: { fullPath: 'user-u' },
      items: [
        { id: 100, fullPath: 'platform-design', fullName: 'Platform design', accessLevel: 50, workspaceId: 'ws-100', workspaceMemberId: 'member-100', lifecycleState: 'active', mergePolicy: 'direct_merge', requiredApprovals: 0, parentId: null, isWorkspace: true },
        { id: 200, fullPath: 'marketing/web', fullName: 'Marketing web', accessLevel: 40, workspaceId: 'ws-200', workspaceMemberId: 'member-200', lifecycleState: 'active', mergePolicy: 'direct_merge', requiredApprovals: 0, parentId: 100, isWorkspace: true },
      ],
    });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  // #65: damaged fonts/images from the first team version.
  const damagedReport = (canRepair: boolean) => ({
    designSystemId: 'acme', base: 'a'.repeat(40),
    damaged: [
      { path: 'assets/fonts/Icons.woff2', size: 900, reason: 'decodes-as-utf8', source: { kind: 'design-system', designSystemId: 'acme-source', size: 512 } },
      { path: 'assets/logo.png', size: 400, reason: 'decodes-as-utf8', source: null },
    ],
    repairable: ['assets/fonts/Icons.woff2'], manual: ['assets/logo.png'], canRepair,
  });

  it('offers Repair to someone who can repair damaged files, and reports the published repair', async () => {
    mocks.checkRepair.mockResolvedValue(damagedReport(true));
    mocks.repair.mockResolvedValue({ ...damagedReport(false), repaired: ['assets/fonts/Icons.woff2'], publish: { kind: 'merged', iid: 3, mergeCommit: 'b'.repeat(40), webUrl: 'x', pagesUrl: null }, catalogueRefreshed: true });
    const { onLifecycleChanged } = renderCard(metadata('ready'));
    const entry = await screen.findByTestId('ds-repair');
    expect(entry.textContent).toContain('assets/logo.png');
    expect(mocks.checkRepair).toHaveBeenCalledWith('acme', workspaceContext);
    fireEvent.click(screen.getByTestId('ds-repair-run'));
    await waitFor(() => expect(mocks.repair).toHaveBeenCalledWith('acme', workspaceContext));
    const result = await screen.findByTestId('ds-repair-result');
    expect(result.textContent).toMatch(/1/);
    expect(result.textContent).toContain('assets/logo.png');
    expect(screen.queryByTestId('ds-repair')).toBeNull();
    expect(onLifecycleChanged).toHaveBeenCalledWith(null, 'refresh');
  });

  it('shows no Repair entry to someone who cannot repair, and does not check for a reader', async () => {
    mocks.checkRepair.mockResolvedValue(damagedReport(false));
    renderCard(metadata('ready'));
    await waitFor(() => expect(mocks.checkRepair).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByTestId('ds-repair')).toBeNull();
    cleanup();
    mocks.checkRepair.mockClear();
    renderCard(metadata('ready'), vi.fn(), false);
    await screen.findByTestId('ds-team-version-card');
    expect(mocks.checkRepair).not.toHaveBeenCalled();
  });

  it('Propose version → View review opens the design system\'s in-app review page (ds-<id>)', async () => {
    renderCard(metadata('ready'));
    fireEvent.click(await screen.findByTestId('ds-propose-open'));
    await waitFor(() => expect(sheetProps.current).not.toBeNull());
    expect(sheetProps.current).not.toHaveProperty('dependents');
    (sheetProps.current!.onViewReview as (iid: number) => void)(4);
    expect(window.location.pathname).toBe('/projects/ds-acme/review/4');
  });

  it('explains a refused stale edit and offers Refresh from team', async () => {
    mocks.catalogueRefresh.mockResolvedValue({ designSystemId: 'acme', outcome: 'refreshed', base: 'a'.repeat(40) });
    const { onLifecycleChanged } = renderCard(metadata('ready'));
    await announceDesignSystemEditFailure('user:acme', new Response(JSON.stringify({ error: { code: 'DS_CATALOGUE_STALE', message: 'stale' } }), { status: 409 }));

    const notice = await screen.findByTestId('ds-edit-failed');
    expect(notice.textContent).toMatch(/Refresh from the team/);
    fireEvent.click(screen.getByTestId('ds-refresh-from-team'));

    await waitFor(() => expect(mocks.catalogueRefresh).toHaveBeenCalledWith('acme', workspaceContext));
    await waitFor(() => expect(onLifecycleChanged).toHaveBeenCalledWith(null, 'refresh'));
    await waitFor(() => expect(screen.queryByTestId('ds-edit-failed')).toBeNull());
  });

  it('ignores edit failures of another design system and unrelated codes', async () => {
    renderCard(metadata('ready'));
    await announceDesignSystemEditFailure('user:other', new Response(JSON.stringify({ error: { code: 'DS_CATALOGUE_STALE' } }), { status: 409 }));
    await announceDesignSystemEditFailure('user:acme', new Response(JSON.stringify({ error: { code: 'BAD_REQUEST' } }), { status: 400 }));
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalled());
    expect(screen.queryByTestId('ds-edit-failed')).toBeNull();
  });

  it('copies the anonymous route of the one canonical ds-<id> backing project', async () => {
    renderCard(metadata('ready'));
    fireEvent.click(await screen.findByTestId('ds-share'));

    await waitFor(() => expect(mocks.writeText).toHaveBeenCalledTimes(1));
    expect(new URL(String(mocks.writeText.mock.calls[0]?.[0])).pathname).toBe('/projects/ds-acme');
  });

  it.each(['internal', 'private'] as const)('does not offer anonymous Share for a freshly observed %s design system', async (visibility) => {
    mocks.refresh.mockResolvedValue({
      designSystemId: 'acme',
      backingProjectId: 'ds-acme',
      gitlab: metadata('ready', visibility),
    });
    renderCard(metadata('ready', visibility));
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledWith('acme', workspaceContext));
    expect(screen.queryByTestId('ds-share')).toBeNull();
  });

  it('reveals Share after GitLab changed cached private visibility to public', async () => {
    renderCard(metadata('ready', 'private'));
    expect(await screen.findByTestId('ds-share')).toBeTruthy();
  });

  it('hides Share when fresh GitLab state revoked a cached public repository', async () => {
    mocks.refresh.mockResolvedValue({
      designSystemId: 'acme',
      backingProjectId: 'ds-acme',
      gitlab: metadata('ready', 'private'),
    });
    renderCard(metadata('ready', 'public'));
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('ds-share')).toBeNull();
  });

  it('fails closed when fresh provider authority cannot be proven', async () => {
    mocks.refresh.mockRejectedValue(new Error('namespace changed'));
    renderCard(metadata('ready', 'public'));
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('ds-share')).toBeNull();
  });

  it('F16b: a writer changes visibility through GitLab; Public needs a confirm; Share follows GitLab\'s answer', async () => {
    mocks.refresh.mockResolvedValue({ designSystemId: 'acme', backingProjectId: 'ds-acme', gitlab: metadata('ready', 'private') });
    mocks.updateVisibility.mockImplementation(async (_id: string, visibility: 'private' | 'internal' | 'public') => ({
      designSystemId: 'acme', backingProjectId: 'ds-acme', gitlab: metadata('ready', visibility),
    }));
    renderCard(metadata('ready', 'private'));
    const trigger = await screen.findByTestId('ds-visibility');
    expect(trigger.getAttribute('data-visibility')).toBe('private');
    expect(screen.queryByTestId('ds-share')).toBeNull();

    fireEvent.click(trigger);
    fireEvent.click(screen.getByTestId('ds-visibility-option-public'));
    expect(screen.getByTestId('ds-visibility-confirm')).toBeTruthy();
    expect(mocks.updateVisibility).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('ds-visibility-confirm-accept'));
    await waitFor(() => expect(mocks.updateVisibility).toHaveBeenCalledWith('acme', 'public', workspaceContext));
    await waitFor(() => expect(screen.getByTestId('ds-visibility').getAttribute('data-visibility')).toBe('public'));
    expect(await screen.findByTestId('ds-share')).toBeTruthy();

    fireEvent.click(screen.getByTestId('ds-visibility'));
    fireEvent.click(screen.getByTestId('ds-visibility-option-internal'));
    fireEvent.click(screen.getByTestId('ds-visibility-confirm-accept'));
    await waitFor(() => expect(mocks.updateVisibility).toHaveBeenLastCalledWith('acme', 'internal', workspaceContext));
    await waitFor(() => expect(screen.queryByTestId('ds-share')).toBeNull());
  });

  it('F16b: GitLab\'s refusal is shown and the value stays; a reader only sees the badge', async () => {
    mocks.refresh.mockResolvedValue({ designSystemId: 'acme', backingProjectId: 'ds-acme', gitlab: metadata('ready', 'internal') });
    mocks.updateVisibility.mockRejectedValue(Object.assign(new Error('GitLab: public is not allowed in a internal group.'), { status: 409, code: 'GITLAB_VISIBILITY_REJECTED' }));
    renderCard(metadata('ready', 'internal'));
    fireEvent.click(await screen.findByTestId('ds-visibility'));
    fireEvent.click(screen.getByTestId('ds-visibility-option-public'));
    fireEvent.click(screen.getByTestId('ds-visibility-confirm-accept'));
    const alert = await screen.findByTestId('ds-visibility-error');
    expect(alert.textContent).toContain('public is not allowed in a internal group.');
    expect(screen.getByTestId('ds-visibility').getAttribute('data-visibility')).toBe('internal');
    cleanup();

    renderCard(metadata('ready', 'internal'), vi.fn(), false);
    const badge = await screen.findByTestId('ds-visibility');
    expect(badge.tagName).toBe('SPAN');
    expect(badge.textContent).toContain('Internal');
  });

  it('a member who cannot change the design system sees it read-only', async () => {
    mocks.refresh.mockResolvedValue({ designSystemId: 'acme', backingProjectId: 'ds-acme', gitlab: metadata('ready', 'private') });
    renderCard(metadata('ready', 'private'), vi.fn(), false);
    const badge = await screen.findByTestId('ds-visibility');
    expect(badge.tagName).toBe('SPAN');
    expect(badge.textContent).toContain('Private');
    expect(screen.queryByTestId('ds-move')).toBeNull();
    expect(screen.queryByTestId('ds-copy')).toBeNull();
    expect(screen.queryByTestId('ds-propose-open')).toBeNull();
    // Refresh from team is a read-side catalogue refresh the daemon allows any reader.
    expect(screen.getByTestId('ds-refresh-catalogue')).toBeTruthy();
    expect(screen.getByTestId('upgrades')).toBeTruthy();
    cleanup();

    renderCard(metadata('failed'), vi.fn(), false);
    expect(screen.queryByTestId('ds-scaffold-retry')).toBeNull();
  });

  it('explains a workspace permission refusal instead of a bare HTTP status', async () => {
    mocks.refresh.mockResolvedValue({ designSystemId: 'acme', backingProjectId: 'ds-acme', gitlab: metadata('ready', 'private') });
    mocks.updateVisibility.mockRejectedValue(Object.assign(new Error('workspace design_system mutation is not allowed'), { status: 403, code: 'WORKSPACE_DESIGN_SYSTEM_PERMISSION_DENIED' }));
    renderCard(metadata('ready', 'private'));
    fireEvent.click(await screen.findByTestId('ds-visibility'));
    fireEvent.click(screen.getByTestId('ds-visibility-option-internal'));
    fireEvent.click(screen.getByTestId('ds-visibility-confirm-accept'));
    const alert = await screen.findByTestId('ds-visibility-error');
    expect(alert.textContent).toContain("You don't have permission to change this repository's visibility");
    expect(alert.textContent).not.toContain('HTTP 403');
  });

  it('offers Retry for a failed scaffold and refreshes after the retry starts', async () => {
    const { onLifecycleChanged } = renderCard(metadata('failed'));
    fireEvent.click(screen.getByTestId('ds-scaffold-retry'));

    await waitFor(() => expect(mocks.retry).toHaveBeenCalledWith('acme', workspaceContext));
    expect(onLifecycleChanged).toHaveBeenCalledExactlyOnceWith(null, 'retry');
  });

  it.each([
    ['move', 'ds-move', mocks.transfer],
    ['copy', 'ds-copy', mocks.copy],
  ] as const)('sends %s through the selected destination Group and retains an openable target', async (kind, buttonId, mutation) => {
    const { onLifecycleChanged } = renderCard(metadata('ready'));
    fireEvent.click(screen.getByTestId(buttonId));
    await waitFor(() => expect(mocks.fetchGroups).toHaveBeenCalledWith({ minAccessLevel: 30, refresh: true }));
    fireEvent.change(screen.getByTestId('repository-namespace-select'), {
      target: { value: 'group:200' },
    });
    fireEvent.click(screen.getByTestId('ds-lifecycle-submit'));

    await waitFor(() => expect(mutation).toHaveBeenCalledWith(
      'acme',
      { groupId: 200 },
      workspaceContext,
    ));
    const expected = kind === 'move' ? movedResult : copiedResult;
    expect(onLifecycleChanged).toHaveBeenCalledExactlyOnceWith(expected, kind);
    const target = screen.getByTestId('ds-lifecycle-target') as HTMLAnchorElement;
    expect(target.textContent).toBe(kind === 'move' ? 'marketing/web/acme' : 'acme-copy');
    expect(target.getAttribute('href')).toBe(kind === 'move'
      ? movedResult.gitlab.webUrl
      : '/design-systems/acme-copy');
  });
});
