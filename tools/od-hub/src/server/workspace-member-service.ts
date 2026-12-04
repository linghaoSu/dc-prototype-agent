import { GitLabHttpError, type GitLabClient, type GitLabGroupMemberGrantOutcome } from './gitlab.js';
import { digestFacesForEvent } from './digest.js';
import { deriveMemberId } from './ids.js';
import type { HubStore, OutboxEventInput, UserRow, WorkspaceMemberRow, WorkspaceRole, WorkspaceRow } from './store.js';

export const WORKSPACE_MEMBER_ACCESS_LEVELS = {
  reporter: 20,
  developer: 30,
  maintainer: 40,
} as const;

export type WorkspaceMemberAccessRole = keyof typeof WORKSPACE_MEMBER_ACCESS_LEVELS;

export interface WorkspaceMemberGrantResult {
  member: {
    gitlabUserId: number;
    gitlabUsername: string;
    displayName: string;
    accessRole: WorkspaceMemberAccessRole;
    accessLevel: number;
  };
  outcome: GitLabGroupMemberGrantOutcome;
}

export class WorkspaceMemberServiceError extends Error {
  constructor(readonly code: string, readonly status: number) {
    super(code);
  }
}

const USERNAME_PATTERN = /^[A-Za-z0-9_.][A-Za-z0-9_.-]*$/;

export function normalizeGitLabUsername(value: unknown): string {
  if (typeof value !== 'string') throw new WorkspaceMemberServiceError('invalid_member_target', 400);
  const username = value.trim().replace(/^@/, '');
  if (!username || username.length > 255 || !USERNAME_PATTERN.test(username)) {
    throw new WorkspaceMemberServiceError('invalid_member_target', 400);
  }
  return username;
}

export function parseWorkspaceMemberAccessRole(value: unknown): WorkspaceMemberAccessRole {
  if (value === 'reporter' || value === 'developer' || value === 'maintainer') return value;
  throw new WorkspaceMemberServiceError('invalid_access_role', 400);
}

function accessRoleForLevel(accessLevel: number): WorkspaceMemberAccessRole {
  if (accessLevel >= WORKSPACE_MEMBER_ACCESS_LEVELS.maintainer) return 'maintainer';
  if (accessLevel >= WORKSPACE_MEMBER_ACCESS_LEVELS.developer) return 'developer';
  return 'reporter';
}

function workspaceRoleForLevel(accessLevel: 20 | 30 | 40): WorkspaceRole {
  return accessLevel === 40 ? 'admin' : 'member';
}

function mapGitLabError(error: unknown, operation: 'user_lookup' | 'member_grant'): never {
  if (!(error instanceof GitLabHttpError)) {
    throw new WorkspaceMemberServiceError('gitlab_unavailable', 503);
  }
  if (error.status === 401) throw new WorkspaceMemberServiceError('gitlab_session_revoked', 401);
  if (error.status === 403) throw new WorkspaceMemberServiceError('gitlab_forbidden', 403);
  if (error.status === 404) {
    throw new WorkspaceMemberServiceError(
      operation === 'user_lookup' ? 'gitlab_user_not_found' : 'gitlab_group_not_found',
      404,
    );
  }
  if (error.status === 400) {
    throw new WorkspaceMemberServiceError(
      operation === 'user_lookup' ? 'gitlab_user_lookup_invalid' : 'gitlab_member_update_rejected',
      400,
    );
  }
  if (error.status === 409) throw new WorkspaceMemberServiceError('gitlab_conflict', 409);
  if (error.status === 429 || error.status >= 500) {
    throw new WorkspaceMemberServiceError('gitlab_unavailable', 503);
  }
  throw error;
}

export class WorkspaceMemberService {
  constructor(
    private readonly input: {
      gitlab: GitLabClient;
      store: HubStore;
      invalidateUser?: (userId: string) => void;
      onOutbox?: () => Promise<void> | void;
    },
  ) {}

  async grant(input: {
    accessToken: string;
    workspace: WorkspaceRow;
    actor: UserRow;
    actorMembership: WorkspaceMemberRow;
    username: unknown;
    accessRole: unknown;
    ip?: string | null;
    userAgent?: string | null;
  }): Promise<WorkspaceMemberGrantResult> {
    if (input.workspace.gitlabKind !== 'team' || input.workspace.gitlabId === null) {
      throw new WorkspaceMemberServiceError('team_workspace_required', 409);
    }
    // GitLab permits Group membership administration only to Group Owners.
    // Hub operators and Maintainers do not bypass that authority boundary.
    if (input.actorMembership.gitlabAccessLevel !== 50) {
      throw new WorkspaceMemberServiceError('workspace_forbidden', 403);
    }

    const username = normalizeGitLabUsername(input.username);
    const accessRole = parseWorkspaceMemberAccessRole(input.accessRole);
    const accessLevel = WORKSPACE_MEMBER_ACCESS_LEVELS[accessRole];

    let target;
    try {
      target = await this.input.gitlab.findUserByUsername(input.accessToken, username);
    } catch (error) {
      mapGitLabError(error, 'user_lookup');
    }
    if (!target) throw new WorkspaceMemberServiceError('gitlab_user_not_found', 404);
    if (target.state && target.state !== 'active') {
      throw new WorkspaceMemberServiceError('gitlab_user_inactive', 409);
    }

    let granted;
    try {
      granted = await this.input.gitlab.grantGroupMember(
        input.accessToken,
        input.workspace.gitlabId,
        target.id,
        accessLevel,
      );
    } catch (error) {
      mapGitLabError(error, 'member_grant');
    }

    const actualLevel = granted.member.access_level;
    if (actualLevel !== accessLevel) {
      throw new WorkspaceMemberServiceError('gitlab_access_level_mismatch', 409);
    }

    const targetUserId = String(target.id);
    const displayName = target.name?.trim() || target.username;
    const previous = await this.input.store.getMembership(targetUserId, input.workspace.id);
    await this.input.store.upsertUser({
      id: targetUserId,
      gitlabId: target.id,
      gitlabUsername: target.username,
      email: target.email?.trim() || target.public_email?.trim() || '',
      name: displayName,
      avatarUrl: target.avatar_url ?? null,
    });

    const memberId = deriveMemberId(targetUserId, input.workspace.id);
    const memberChanged = previous === null
      || previous.gitlabAccessLevel !== accessLevel
      || previous.displayName !== displayName
      || previous.avatarUrl !== (target.avatar_url ?? null);
    const memberChange = previous === null ? 'added' : 'updated';
    const at = new Date().toISOString();
    const outbox: OutboxEventInput[] = memberChanged
      ? [
          {
            workspaceId: input.workspace.id,
            userId: targetUserId,
            topic: 'directory',
            eventName: 'workspace-directory-changed',
            payload: {
              type: 'workspace-directory-changed',
              workspaceId: input.workspace.id,
              change: previous === null ? 'membership-added' : 'membership-updated',
              at,
            },
          },
          {
            workspaceId: input.workspace.id,
            userId: null,
            topic: 'workspace',
            eventName: 'workspace-event',
            payload: { type: 'workspace-context-changed', workspaceId: input.workspace.id, at },
          },
          {
            workspaceId: input.workspace.id,
            userId: null,
            topic: 'workspace',
            eventName: 'workspace-event',
            payload: {
              type: 'workspace-members-changed',
              workspaceId: input.workspace.id,
              memberId,
              memberChange,
              at,
            },
          },
        ]
      : [];
    const digestBumps = outbox.flatMap((event) =>
      digestFacesForEvent(String(event.payload.type)).map((face) => ({
        workspaceId: input.workspace.id,
        face,
      })),
    );
    const applied = await this.input.store.applyBatch({
      members: [{
        workspaceId: input.workspace.id,
        userId: targetUserId,
        role: workspaceRoleForLevel(accessLevel),
        gitlabAccessLevel: accessLevel,
        displayName,
        avatarUrl: target.avatar_url ?? null,
      }],
      outbox,
      digestBumps,
      audit: [{
        actorUserId: input.actor.id,
        actorMemberId: input.actorMembership.memberId,
        workspaceId: input.workspace.id,
        action: 'gitlab_group_member_grant',
        target: targetUserId,
        ip: input.ip ?? null,
        userAgent: input.userAgent ?? null,
        details: {
          gitlabUsername: target.username,
          requestedAccessRole: accessRole,
          requestedAccessLevel: accessLevel,
          actualAccessLevel: actualLevel,
          outcome: granted.outcome,
        },
      }],
    });
    this.input.invalidateUser?.(targetUserId);
    if (applied.outbox.length > 0) await this.input.onOutbox?.();
    return {
      member: {
        gitlabUserId: target.id,
        gitlabUsername: target.username,
        displayName,
        accessRole: accessRoleForLevel(actualLevel),
        accessLevel: actualLevel,
      },
      outcome: granted.outcome,
    };
  }
}
