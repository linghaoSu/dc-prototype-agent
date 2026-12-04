// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { InviteDialog } from '../../src/components/InviteDialog';
import { workspaceContextFixture } from '../helpers/workspace-context';

const TEAM_CONTEXT = workspaceContextFixture({
  workspaceId: 'workspace-team',
  workspaceMemberId: 'member-inviter',
});

function success(username: string, accessRole: 'reporter' | 'developer' | 'maintainer') {
  const accessLevel = { reporter: 20, developer: 30, maintainer: 40 }[accessRole];
  return {
    target: { kind: 'username', username },
    ok: true,
    member: {
      gitlabUserId: 42,
      gitlabUsername: username,
      displayName: username,
      accessRole,
      accessLevel,
    },
    outcome: 'added',
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('InviteDialog GitLab Group members', () => {
  it('strips a display @ and grants Developer by default without email or invite links', async () => {
    const fetchSpy = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({
      results: [success('alice', 'developer')],
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchSpy);

    render(<InviteDialog open onClose={() => {}} workspaceContext={TEAM_CONTEXT} />);
    fireEvent.change(screen.getByLabelText(/GitLab 用户名|GitLab username/i), {
      target: { value: '  @alice  ' },
    });
    fireEvent.click(screen.getByRole('button', { name: /GitLab (?:Group|group)/ }));

    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe('/api/workspace/members');
    expect(JSON.parse(String(init?.body))).toEqual({
      members: [{
        target: { kind: 'username', username: 'alice' },
        accessRole: 'developer',
      }],
    });
    const headers = new Headers(init?.headers);
    expect(headers.get('x-od-workspace-id')).toBe(TEAM_CONTEXT.workspaceId);
    expect(headers.get('x-od-workspace-member-id')).toBe(TEAM_CONTEXT.workspaceMemberId);
    expect(String(init?.body)).not.toMatch(/email|inviteUrl|token/i);
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('offers exactly GitLab Reporter, Developer, and Maintainer and submits the selection', async () => {
    const fetchSpy = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({
      results: [success('alice', 'maintainer')],
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);

    render(<InviteDialog open onClose={() => {}} workspaceContext={TEAM_CONTEXT} />);
    const role = screen.getByRole('button', { name: /分配 GitLab 角色|Assign GitLab role/i });
    expect(role).toHaveTextContent(/Developer/);
    fireEvent.click(role);
    const options = within(screen.getByRole('listbox')).getAllByRole('option');
    expect(options.map((option) => option.textContent?.trim())).toEqual([
      'Reporter',
      'Developer',
      'Maintainer',
    ]);
    fireEvent.click(screen.getByRole('option', { name: 'Maintainer' }));

    fireEvent.change(screen.getByLabelText(/GitLab 用户名|GitLab username/i), {
      target: { value: 'alice' },
    });
    fireEvent.click(screen.getByRole('button', { name: /GitLab (?:Group|group)/ }));
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    expect(JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body))).toEqual({
      members: [{
        target: { kind: 'username', username: 'alice' },
        accessRole: 'maintainer',
      }],
    });
  });

  it('deduplicates usernames case-insensitively and retries only failed rows', async () => {
    const fetchSpy = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response())
      .mockResolvedValueOnce(new Response(JSON.stringify({
        results: [
          success('Alice', 'developer'),
          {
            target: { kind: 'username', username: 'missing' },
            ok: false,
            error: 'gitlab_user_not_found',
          },
        ],
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        results: [success('missing', 'reporter')],
      }), { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);

    render(<InviteDialog open onClose={() => {}} workspaceContext={TEAM_CONTEXT} />);
    const first = screen.getByLabelText(/GitLab 用户名|GitLab username/i);
    fireEvent.change(first, { target: { value: '@Alice' } });
    fireEvent.click(screen.getByRole('button', { name: /添加成员|Add member/i }));
    let inputs = screen.getAllByLabelText(/GitLab 用户名|GitLab username/i);
    fireEvent.change(inputs[1]!, { target: { value: 'alice' } });
    fireEvent.click(screen.getByRole('button', { name: /添加成员|Add member/i }));
    inputs = screen.getAllByLabelText(/GitLab 用户名|GitLab username/i);
    fireEvent.change(inputs[2]!, { target: { value: 'missing' } });
    const secondRole = screen.getAllByRole('button', {
      name: /分配 GitLab 角色|Assign GitLab role/i,
    })[2]!;
    fireEvent.click(secondRole);
    fireEvent.click(screen.getByRole('option', { name: 'Reporter' }));

    fireEvent.click(screen.getByRole('button', { name: /GitLab (?:Group|group)/ }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('@Alice');
    expect(alert).toHaveTextContent(/已加入 GitLab Group|Added to GitLab group/i);
    expect(alert).toHaveTextContent('@missing');
    expect(alert).toHaveTextContent(/未找到|No GitLab user/i);
    await vi.waitFor(() => {
      const remaining = screen.getAllByLabelText(/GitLab 用户名|GitLab username/i);
      expect(remaining).toHaveLength(1);
      expect(remaining[0]).toHaveValue('missing');
    });
    expect(JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body))).toEqual({
      members: [
        { target: { kind: 'username', username: 'Alice' }, accessRole: 'developer' },
        { target: { kind: 'username', username: 'missing' }, accessRole: 'reporter' },
      ],
    });

    fireEvent.click(screen.getByRole('button', { name: /GitLab (?:Group|group)/ }));
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2));
    expect(JSON.parse(String(fetchSpy.mock.calls[1]?.[1]?.body))).toEqual({
      members: [
        { target: { kind: 'username', username: 'missing' }, accessRole: 'reporter' },
      ],
    });
  });

  it('fails closed when a response does not match the submitted username', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      results: [success('someone-else', 'developer')],
    }), { status: 200 })));

    render(<InviteDialog open onClose={() => {}} workspaceContext={TEAM_CONTEXT} />);
    fireEvent.change(screen.getByLabelText(/GitLab 用户名|GitLab username/i), {
      target: { value: 'alice' },
    });
    fireEvent.click(screen.getByRole('button', { name: /GitLab (?:Group|group)/ }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /无法将成员加入|Could not add the member/i,
    );
  });
});
