import { describe, expect, it } from 'vitest';

import { projectReadOnlyClaim } from '../../src/components/project-readonly-claim';

const t = (key: string, vars?: Record<string, string>) =>
  vars ? `${key}:${JSON.stringify(vars)}` : key;

describe('projectReadOnlyClaim', () => {
  it('names the owner once the share is confirmed', () => {
    expect(projectReadOnlyClaim({
      isSharedNonOwner: true,
      ownerDisplayName: '麻薯',
      t,
    })).toBe('workspace.readonlyNoticeBy:{"owner":"麻薯"}');
  });

  it('falls back to the name-less notice when the share is confirmed but the owner is not', () => {
    expect(projectReadOnlyClaim({
      isSharedNonOwner: true,
      ownerDisplayName: null,
      t,
    })).toBe('workspace.readonlyNotice');
  });

  // The whole point. A read-only surface may be read-only for reasons that are
  // not "someone shared this with you" — most commonly, ownership has simply
  // not resolved yet. Saying nothing is correct there; saying the shared-project
  // copy is a false claim about the viewer's own project.
  it('claims nothing while the share is unproven', () => {
    expect(projectReadOnlyClaim({
      isSharedNonOwner: false,
      ownerDisplayName: '麻薯',
      t,
    })).toBeUndefined();
  });

  // The not-member line flashed for 1-2 s on open: a reason (or the generic
  // notice) is only stated once the viewer's authority has resolved.
  it('states no reason while authority is still pending', () => {
    for (const readOnlyReason of ['not_member', 'gitlab_role_below_developer', 'repository_not_ready', null] as const) {
      expect(projectReadOnlyClaim({
        isSharedNonOwner: true, ownerDisplayName: '麻薯', readOnlyReason, gitlabAccessLevel: 20, authorityPending: true, t,
      })).toBeUndefined();
    }
  });

  it('states the daemon-reported reason instead of the generic notice', () => {
    expect(projectReadOnlyClaim({
      isSharedNonOwner: true, ownerDisplayName: '麻薯', readOnlyReason: 'gitlab_role_below_developer', gitlabAccessLevel: 10, t,
    })).toBe('workspace.readonlyReasonGitLabRole:{"role":"Guest"}');
    expect(projectReadOnlyClaim({
      isSharedNonOwner: true, ownerDisplayName: '麻薯', readOnlyReason: 'not_member', t,
    })).toBe('workspace.readonlyReasonNotMember');
    expect(projectReadOnlyClaim({
      isSharedNonOwner: true, ownerDisplayName: null, readOnlyReason: 'repository_not_ready', t,
    })).toBe('workspace.readonlyReasonRepositoryNotReady');
  });
});
