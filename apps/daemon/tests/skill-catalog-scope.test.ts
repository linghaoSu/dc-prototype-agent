import { describe, expect, it, vi } from 'vitest';

import {
  resolveSkillCatalogScope,
  verifyStagedCatalogScopeForRun,
} from '../src/skill-catalog-scope.js';
import { NativeWorkspaceAuthorityError } from '../src/services/native-workspace-authority.js';

const TEAM = 'workspace-team';
const CREATOR = 'member-creator';
const ACTOR = 'member-actor';
const binding = { workspaceId: TEAM, createdByWorkspaceMemberId: CREATOR };

function member(workspaceId: string, workspaceMemberId: string, overrides: Record<string, string> = {}) {
  return { workspaceId, workspaceMemberId, memberStatus: 'active', lifecycleState: 'active', ...overrides };
}

describe('verifyStagedCatalogScopeForRun', () => {
  it('returns null without a directory read when nothing was staged', async () => {
    const readActorMemberships = vi.fn(async () => []);
    await expect(verifyStagedCatalogScopeForRun({
      staged: undefined,
      workspaceBinding: binding,
      readActorMemberships,
    })).resolves.toBeNull();
    expect(readActorMemberships).not.toHaveBeenCalled();
  });

  it('keeps a staged scope equal to the binding creator pair without a directory read', async () => {
    const readActorMemberships = vi.fn(async () => []);
    await expect(verifyStagedCatalogScopeForRun({
      staged: { workspaceId: TEAM, workspaceMemberId: CREATOR },
      workspaceBinding: binding,
      readActorMemberships,
    })).resolves.toEqual({ workspaceId: TEAM, workspaceMemberId: CREATOR });
    expect(readActorMemberships).not.toHaveBeenCalled();
  });

  it('keeps a staged scope the run actor holds as an active membership', async () => {
    await expect(verifyStagedCatalogScopeForRun({
      staged: { workspaceId: 'workspace-other', workspaceMemberId: 'member-actor-other' },
      workspaceBinding: binding,
      readActorMemberships: async () => [
        member(TEAM, ACTOR),
        member('workspace-other', 'member-actor-other'),
      ],
    })).resolves.toEqual({ workspaceId: 'workspace-other', workspaceMemberId: 'member-actor-other' });
  });

  it('ignores a forged scope and falls back to the actor pair in the bound workspace', async () => {
    await expect(verifyStagedCatalogScopeForRun({
      staged: { workspaceId: 'foreign-workspace', workspaceMemberId: 'm_derived-foreign-member' },
      workspaceBinding: binding,
      readActorMemberships: async () => [member(TEAM, ACTOR)],
    })).resolves.toEqual({ workspaceId: TEAM, workspaceMemberId: ACTOR });
  });

  it('does not honour a staged pair whose membership is no longer active', async () => {
    await expect(verifyStagedCatalogScopeForRun({
      staged: { workspaceId: 'workspace-left', workspaceMemberId: 'member-left' },
      workspaceBinding: binding,
      readActorMemberships: async () => [
        member(TEAM, ACTOR),
        member('workspace-left', 'member-left', { memberStatus: 'removed' }),
      ],
    })).resolves.toEqual({ workspaceId: TEAM, workspaceMemberId: ACTOR });
  });

  it('falls back to team-only visibility when the actor holds no pair in the bound workspace', async () => {
    await expect(verifyStagedCatalogScopeForRun({
      staged: { workspaceId: 'foreign-workspace', workspaceMemberId: 'm_derived-foreign-member' },
      workspaceBinding: binding,
      readActorMemberships: async () => [member('workspace-elsewhere', 'member-elsewhere')],
    })).resolves.toEqual({ workspaceId: TEAM, workspaceMemberId: null });
  });

  it('fails closed to team-only visibility when the directory is unavailable', async () => {
    await expect(verifyStagedCatalogScopeForRun({
      staged: { workspaceId: 'foreign-workspace', workspaceMemberId: 'm_derived-foreign-member' },
      workspaceBinding: binding,
      readActorMemberships: async () => {
        throw new NativeWorkspaceAuthorityError('HUB_UNAVAILABLE', 503);
      },
    })).resolves.toEqual({ workspaceId: TEAM, workspaceMemberId: null });
  });

  it('refuses an unverifiable scope on an unbound project instead of reading unscoped', async () => {
    await expect(verifyStagedCatalogScopeForRun({
      staged: { workspaceId: 'foreign-workspace', workspaceMemberId: 'm_derived-foreign-member' },
      workspaceBinding: null,
      readActorMemberships: async () => [member(TEAM, ACTOR)],
    })).rejects.toBeInstanceOf(NativeWorkspaceAuthorityError);
  });
});

describe('resolveSkillCatalogScope', () => {
  const metadata = {
    localCatalogScopes: {
      skill: { workspaceId: 'foreign-workspace', workspaceMemberId: 'm_derived-foreign-member' },
    },
  } as never;

  it('reads the staged metadata scope when no verified scope is supplied', () => {
    expect(resolveSkillCatalogScope({ metadata, workspaceBinding: binding })).toEqual({
      workspaceId: 'foreign-workspace',
      workspaceMemberId: 'm_derived-foreign-member',
    });
  });

  it('uses a verified staged scope in place of the persisted one', () => {
    expect(resolveSkillCatalogScope({
      metadata,
      workspaceBinding: binding,
      verifiedStagedScope: { workspaceId: TEAM, workspaceMemberId: ACTOR },
    })).toEqual({ workspaceId: TEAM, workspaceMemberId: ACTOR });
    expect(resolveSkillCatalogScope({
      metadata,
      workspaceBinding: binding,
      verifiedStagedScope: null,
    })).toEqual({ workspaceId: TEAM, workspaceMemberId: CREATOR });
  });
});
