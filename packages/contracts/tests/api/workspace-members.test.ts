import { describe, expect, it } from 'vitest';

import {
  isGitLabUsername,
  normalizeGitLabUsername,
  parseWorkspaceMembersGrantResponse,
  WORKSPACE_MEMBER_ACCESS_LEVELS,
} from '../../src/api/workspace-members.js';

describe('workspace members contract', () => {
  it('normalizes the optional display @ without rewriting username case', () => {
    expect(normalizeGitLabUsername('  @Alice.Dev  ')).toBe('Alice.Dev');
    expect(normalizeGitLabUsername('alice')).toBe('alice');
    expect(isGitLabUsername('@alice-dev')).toBe(true);
    expect(isGitLabUsername('@alice dev')).toBe(false);
    expect(isGitLabUsername('@')).toBe(false);
  });

  it('keeps GitLab access roles pinned to their API levels', () => {
    expect(WORKSPACE_MEMBER_ACCESS_LEVELS).toEqual({
      reporter: 20,
      developer: 30,
      maintainer: 40,
    });
  });

  it('parses mixed batch outcomes and strips a target display @', () => {
    expect(parseWorkspaceMembersGrantResponse({
      results: [
        {
          target: { kind: 'username', username: '@alice' },
          ok: true,
          member: {
            gitlabUserId: 12,
            gitlabUsername: 'alice',
            displayName: 'Alice',
            accessRole: 'developer',
            accessLevel: 30,
          },
          outcome: 'added',
        },
        {
          target: { kind: 'username', username: 'missing' },
          ok: false,
          error: 'gitlab_user_not_found',
        },
      ],
    })).toEqual({
      results: [
        {
          target: { kind: 'username', username: 'alice' },
          ok: true,
          member: {
            gitlabUserId: 12,
            gitlabUsername: 'alice',
            displayName: 'Alice',
            accessRole: 'developer',
            accessLevel: 30,
          },
          outcome: 'added',
        },
        {
          target: { kind: 'username', username: 'missing' },
          ok: false,
          error: 'gitlab_user_not_found',
        },
      ],
    });
  });

  it('rejects a result that did not apply the requested assignable role exactly', () => {
    expect(parseWorkspaceMembersGrantResponse({
      results: [{
        target: { kind: 'username', username: 'existing-owner' },
        ok: true,
        member: {
          gitlabUserId: 50,
          gitlabUsername: 'existing-owner',
          displayName: 'Existing Owner',
          accessRole: 'maintainer',
          accessLevel: 50,
        },
        outcome: 'unchanged',
      }],
    })).toBeNull();
  });

  it.each([
    null,
    {},
    { results: null },
    { results: [{ target: { kind: 'username', username: 'alice' }, ok: false, error: '' }] },
    {
      results: [{
        target: { kind: 'username', username: 'alice' },
        ok: true,
        outcome: 'added',
        member: {
          gitlabUserId: 12,
          gitlabUsername: 'alice',
          displayName: 'Alice',
          accessRole: 'developer',
          accessLevel: 40,
        },
      }],
    },
  ])('rejects malformed response %#', (value) => {
    expect(parseWorkspaceMembersGrantResponse(value)).toBeNull();
  });
});
