// @vitest-environment jsdom
// Home hero "Save to" (2026-10-29): where a new project lives is chosen on the
// hero itself. It follows the current workspace — a team workspace lands on its
// GitLab group, a personal one on "Only me" (local) — and Run never needs a repo
// name: without one the create body carries no slug and the daemon derives it.

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GitLabGroupItem, GitLabGroupsResponse } from '@open-design/contracts';

vi.mock('../../../src/runtime/account/use-gitlab-access', () => ({
  useGitLabAccess: () => ({ status: 'ready', data: { url: 'https://gitlab.example.com', username: 'alice' } }),
  startGitLabReconsent: vi.fn(),
}));

import {
  blockedGroups,
  creatableGroups,
  defaultHomeDestination,
  homeDestinationGitLabBody,
  useHomeDestination,
} from '../../../src/components/new-project/home-destination';
import { HomeDestinationPicker } from '../../../src/components/new-project/HomeDestinationPicker';
import { I18nProvider } from '../../../src/i18n';

afterEach(cleanup);

function group(over: Partial<GitLabGroupItem> = {}): GitLabGroupItem {
  return {
    id: 1000, fullPath: 'platform-design', fullName: 'Platform Design', accessLevel: 40,
    workspaceId: 'g1000', workspaceMemberId: 'm1', lifecycleState: 'active',
    mergePolicy: 'requires_approval', requiredApprovals: 1, parentId: null, isWorkspace: true,
    projectCreationLevel: null,
    ...over,
  } as GitLabGroupItem;
}
const groups = (items: GitLabGroupItem[]) => vi.fn(async (): Promise<GitLabGroupsResponse> => ({ personal: { workspaceId: 'u1', fullPath: 'alice', mergePolicy: 'direct_merge' }, items, page: 1, perPage: 100, total: items.length }));
const teamCtx = { workspaceId: 'g1000', workspaceType: 'team' as const };
const personalCtx = { workspaceId: 'u1', workspaceType: 'personal' as const };

describe('defaultHomeDestination', () => {
  it('a team workspace defaults to its own GitLab group', () => {
    expect(defaultHomeDestination({ kind: 'ready', groups: [group({ id: 7, workspaceId: 'g7' }), group()] }, teamCtx))
      .toMatchObject({ kind: 'group', groupId: 1000, fullName: 'Platform Design', mergePolicy: 'requires_approval', requiredApprovals: 1 });
  });
  it('a personal workspace defaults to Only me (local)', () => {
    expect(defaultHomeDestination({ kind: 'ready', groups: [group()] }, personalCtx)).toEqual({ kind: 'managed' });
  });
  it('a team the user cannot create projects in, or no groups answer, falls back to Only me', () => {
    expect(defaultHomeDestination({ kind: 'ready', groups: [] }, teamCtx)).toEqual({ kind: 'managed' });
    expect(defaultHomeDestination({ kind: 'unavailable' }, teamCtx)).toEqual({ kind: 'managed' });
  });
});

describe('creatableGroups follows the group\'s project creation level', () => {
  const resp = (items: GitLabGroupItem[]): GitLabGroupsResponse => ({ personal: { workspaceId: 'u1', fullPath: 'alice', mergePolicy: 'direct_merge' }, items, page: 1, perPage: 100, total: items.length });
  it('a Developer can create in a team that lets Developers create projects', () => {
    const dev = group({ accessLevel: 30, projectCreationLevel: 'developer' });
    expect(creatableGroups(resp([dev])).map((g) => g.id)).toEqual([1000]);
  });
  it('a Developer cannot create in a Maintainer-level (or unknown-level) team; nobody can in a noone team', () => {
    expect(creatableGroups(resp([
      group({ id: 1, accessLevel: 30, projectCreationLevel: 'maintainer' }),
      group({ id: 2, accessLevel: 30, projectCreationLevel: null }),
      group({ id: 3, accessLevel: 50, projectCreationLevel: 'noone' }),
      group({ id: 4, accessLevel: 40, projectCreationLevel: 'owner' }),
    ]))).toEqual([]);
  });
  it('asks the daemon for every group the user is a Developer in, then filters by creation level', async () => {
    const fetchGroups = groups([group({ accessLevel: 30, projectCreationLevel: 'developer' })]);
    const { result } = renderHook(() => useHomeDestination({ enabled: true, workspace: teamCtx, fetchGroups }));
    await waitFor(() => expect(result.current.value).toMatchObject({ kind: 'group', groupId: 1000 }));
    expect(fetchGroups).toHaveBeenCalledWith({ minAccessLevel: 30, refresh: true });
  });
});

describe('blockedGroups — teams you are in but cannot create projects in (S3.1)', () => {
  const resp = (items: GitLabGroupItem[]): GitLabGroupsResponse => ({ personal: { workspaceId: 'u1', fullPath: 'alice', mergePolicy: 'direct_merge' }, items, page: 1, perPage: 100, total: items.length });
  it('keeps each refused team with the reason the group gives', () => {
    expect(blockedGroups(resp([
      group({ id: 1, accessLevel: 30, projectCreationLevel: 'developer' }),
      group({ id: 2, accessLevel: 30, projectCreationLevel: 'maintainer' }),
      group({ id: 3, accessLevel: 50, projectCreationLevel: 'noone' }),
      group({ id: 4, accessLevel: 30, projectCreationLevel: 'maintainer', isWorkspace: false }),
    ])).map((b) => [b.group.id, b.refusal])).toEqual([
      [2, { code: 'PROJECT_CREATION_ROLE_REQUIRED', requiredAccessLevel: 40 }],
      [3, { code: 'PROJECT_CREATION_DISABLED' }],
    ]);
  });
  it('the hook carries them next to the creatable teams', async () => {
    const fetchGroups = groups([group({ accessLevel: 30, projectCreationLevel: 'maintainer' })]);
    const { result } = renderHook(() => useHomeDestination({ enabled: true, workspace: teamCtx, fetchGroups }));
    await waitFor(() => expect(result.current.groups.kind).toBe('ready'));
    const ready = result.current.groups as Extract<typeof result.current.groups, { kind: 'ready' }>;
    expect(ready.groups).toEqual([]);
    expect(ready.blocked?.map((b) => b.group.id)).toEqual([1000]);
    expect(result.current.value).toEqual({ kind: 'managed' });
  });
});

describe('homeDestinationGitLabBody', () => {
  const choice = defaultHomeDestination({ kind: 'ready', groups: [group()] }, teamCtx);
  it('without a repo name sends no slug, so the daemon derives (and de-duplicates) it', () => {
    const body = homeDestinationGitLabBody(choice, null);
    expect(body).toEqual({ namespace: { groupId: 1000 }, teamName: 'Platform Design', mergePolicy: 'requires_approval', requiredApprovals: 1 });
    expect(body).not.toHaveProperty('slug');
  });
  it('an edited repo name is sent normalized', () => {
    expect(homeDestinationGitLabBody(choice, 'My Landing!')).toMatchObject({ slug: 'my-landing' });
  });
  it('Only me creates no GitLab repository', () => {
    expect(homeDestinationGitLabBody({ kind: 'managed' }, 'x')).toBeUndefined();
  });
});

describe('useHomeDestination', () => {
  it('follows the current workspace until the user picks, and re-follows after reset', async () => {
    const fetchGroups = groups([group()]);
    const { result } = renderHook(() => useHomeDestination({ enabled: true, workspace: teamCtx, fetchGroups }));
    expect(result.current.pending).toBe(true);
    await waitFor(() => expect(result.current.value).toMatchObject({ kind: 'group', groupId: 1000 }));
    expect(result.current.pending).toBe(false);
    act(() => result.current.choose({ kind: 'managed' }));
    expect(result.current.value).toEqual({ kind: 'managed' });
    act(() => result.current.reset());
    expect(result.current.value).toMatchObject({ kind: 'group', groupId: 1000 });
  });
  it('is inert (Only me, never pending) when disabled', () => {
    const fetchGroups = groups([group()]);
    const { result } = renderHook(() => useHomeDestination({ enabled: false, workspace: teamCtx, fetchGroups }));
    expect(result.current.value).toEqual({ kind: 'managed' });
    expect(result.current.pending).toBe(false);
    expect(fetchGroups).not.toHaveBeenCalled();
  });
});

describe('HomeDestinationPicker', () => {
  function renderPicker(props: Partial<Parameters<typeof HomeDestinationPicker>[0]> = {}) {
    const onChange = vi.fn();
    const onRepoNameChange = vi.fn();
    const onChooseFolder = vi.fn();
    const team = defaultHomeDestination({ kind: 'ready', groups: [group()] }, teamCtx);
    render(
      <I18nProvider initial="en">
        <HomeDestinationPicker
          value={team}
          groups={{ kind: 'ready', groups: [group()] }}
          onChange={onChange}
          repoName={null}
          onRepoNameChange={onRepoNameChange}
          derivedSlug="landing-page"
          onChooseFolder={onChooseFolder}
          {...props}
        />
      </I18nProvider>,
    );
    return { onChange, onRepoNameChange, onChooseFolder };
  }

  it('says where the project will live, with the team approval rule', () => {
    renderPicker();
    const trigger = screen.getByTestId('home-destination-trigger');
    expect(trigger).toHaveTextContent('Save to');
    expect(trigger).toHaveTextContent('Platform Design');
    expect(trigger).toHaveTextContent('needs 1 approval');
  });

  it('a personal destination reads Only me', () => {
    renderPicker({ value: { kind: 'managed' } });
    expect(screen.getByTestId('home-destination-trigger')).toHaveTextContent('Only me');
  });

  it('lists Only me, each team and Choose folder; picking updates the choice', () => {
    const { onChange, onChooseFolder } = renderPicker();
    fireEvent.click(screen.getByTestId('home-destination-trigger'));
    expect(screen.getByTestId('home-destination-option-managed')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('home-destination-option-managed'));
    expect(onChange).toHaveBeenCalledWith({ kind: 'managed' });
    fireEvent.click(screen.getByTestId('home-destination-trigger'));
    fireEvent.click(screen.getByTestId('home-destination-choose-folder'));
    expect(onChooseFolder).toHaveBeenCalledOnce();
  });

  it('shows a team you cannot create in, disabled, with what the team requires', () => {
    const { onChange } = renderPicker({
      value: { kind: 'managed' },
      groups: {
        kind: 'ready',
        groups: [],
        blocked: [
          { group: group({ id: 2, fullName: 'Core Platform', accessLevel: 30, projectCreationLevel: 'maintainer' }), refusal: { code: 'PROJECT_CREATION_ROLE_REQUIRED', requiredAccessLevel: 40 } },
          { group: group({ id: 3, fullName: 'Archive', accessLevel: 50, projectCreationLevel: 'noone' }), refusal: { code: 'PROJECT_CREATION_DISABLED' } },
        ],
      },
    });
    fireEvent.click(screen.getByTestId('home-destination-trigger'));
    const core = screen.getByTestId('home-destination-option-blocked-2');
    expect(core).toBeDisabled();
    expect(core).toHaveTextContent('Core Platform');
    expect(core).toHaveTextContent('Maintainers and above can create projects here');
    expect(screen.getByTestId('home-destination-option-blocked-3')).toHaveTextContent('Nobody can create projects here');
    fireEvent.click(core);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('shows the derived repo name and only offers the field after Edit', () => {
    const { onRepoNameChange } = renderPicker();
    fireEvent.click(screen.getByTestId('home-destination-trigger'));
    expect(screen.getByTestId('home-destination-repo')).toHaveTextContent('platform-design/landing-page');
    expect(screen.queryByTestId('gitlab-repo-name')).toBeNull();
    fireEvent.click(screen.getByTestId('home-destination-repo-edit'));
    fireEvent.change(screen.getByTestId('gitlab-repo-name'), { target: { value: 'my-landing' } });
    expect(onRepoNameChange).toHaveBeenLastCalledWith('my-landing');
  });
});
