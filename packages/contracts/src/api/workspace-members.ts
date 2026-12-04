/**
 * Direct GitLab Group membership management shared by web, daemon, and Hub.
 *
 * This flow mirrors GitLab Group membership management: identify an existing
 * GitLab account by username, choose an assignable role, and apply membership
 * immediately.
 */

export const WORKSPACE_MEMBER_ACCESS_ROLES = [
  'reporter',
  'developer',
  'maintainer',
] as const;

export type WorkspaceMemberAccessRole =
  (typeof WORKSPACE_MEMBER_ACCESS_ROLES)[number];

export const WORKSPACE_MEMBER_ACCESS_LEVELS = {
  reporter: 20,
  developer: 30,
  maintainer: 40,
} as const satisfies Record<WorkspaceMemberAccessRole, 20 | 30 | 40>;

/** Exact assignable GitLab access returned after the mutation. */
export type WorkspaceMemberAccessLevel = 20 | 30 | 40;

export interface WorkspaceMemberTarget {
  kind: 'username';
  username: string;
}

export interface WorkspaceMemberGrantItem {
  target: WorkspaceMemberTarget;
  accessRole: WorkspaceMemberAccessRole;
}

/** POST /api/workspace/members request body. */
export interface WorkspaceMembersGrantRequest {
  members: WorkspaceMemberGrantItem[];
}

export interface WorkspaceMemberGranted {
  gitlabUserId: number;
  gitlabUsername: string;
  displayName: string;
  accessRole: WorkspaceMemberAccessRole;
  accessLevel: WorkspaceMemberAccessLevel;
}

export type WorkspaceMemberGrantOutcome = 'added' | 'updated' | 'unchanged';

export interface WorkspaceMemberGrantSuccess {
  target: WorkspaceMemberTarget;
  ok: true;
  member: WorkspaceMemberGranted;
  outcome: WorkspaceMemberGrantOutcome;
}

export interface WorkspaceMemberGrantFailure {
  target: WorkspaceMemberTarget;
  ok: false;
  error: string;
}

export type WorkspaceMemberGrantResult =
  | WorkspaceMemberGrantSuccess
  | WorkspaceMemberGrantFailure;

/** POST /api/workspace/members response body. */
export interface WorkspaceMembersGrantResponse {
  results: WorkspaceMemberGrantResult[];
}

/**
 * Normalize user input without changing the GitLab username's case. GitLab
 * commonly displays usernames with a leading `@`, while its API expects the
 * bare username.
 */
export function normalizeGitLabUsername(value: string): string {
  const trimmed = value.trim();
  return trimmed.startsWith('@') ? trimmed.slice(1) : trimmed;
}

export function isGitLabUsername(value: string): boolean {
  const username = normalizeGitLabUsername(value);
  return username.length > 0
    && username.length <= 255
    && /^[A-Za-z0-9_.][A-Za-z0-9_.-]*$/.test(username);
}

export function isWorkspaceMemberAccessRole(
  value: unknown,
): value is WorkspaceMemberAccessRole {
  return typeof value === 'string'
    && (WORKSPACE_MEMBER_ACCESS_ROLES as readonly string[]).includes(value);
}

function isWorkspaceMemberAccessLevel(
  value: unknown,
): value is WorkspaceMemberAccessLevel {
  return value === 20 || value === 30 || value === 40;
}

function parseTarget(value: unknown): WorkspaceMemberTarget | null {
  if (!value || typeof value !== 'object') return null;
  const target = value as Record<string, unknown>;
  if (target.kind !== 'username' || typeof target.username !== 'string') return null;
  const username = normalizeGitLabUsername(target.username);
  return isGitLabUsername(username) ? { kind: 'username', username } : null;
}

/**
 * Parse an untrusted daemon response before the UI associates results with
 * submitted rows. Invalid or partially-shaped responses fail closed.
 */
export function parseWorkspaceMembersGrantResponse(
  value: unknown,
): WorkspaceMembersGrantResponse | null {
  if (!value || typeof value !== 'object') return null;
  const results = (value as Record<string, unknown>).results;
  if (!Array.isArray(results)) return null;

  const parsed: WorkspaceMemberGrantResult[] = [];
  for (const item of results) {
    if (!item || typeof item !== 'object') return null;
    const candidate = item as Record<string, unknown>;
    const target = parseTarget(candidate.target);
    if (!target) return null;

    if (candidate.ok === false) {
      if (typeof candidate.error !== 'string' || candidate.error.length === 0) return null;
      parsed.push({ target, ok: false, error: candidate.error });
      continue;
    }
    if (candidate.ok !== true) return null;
    if (
      candidate.outcome !== 'added'
      && candidate.outcome !== 'updated'
      && candidate.outcome !== 'unchanged'
    ) return null;
    if (!candidate.member || typeof candidate.member !== 'object') return null;
    const member = candidate.member as Record<string, unknown>;
    if (
      typeof member.gitlabUserId !== 'number'
      || !Number.isSafeInteger(member.gitlabUserId)
      || member.gitlabUserId <= 0
      || typeof member.gitlabUsername !== 'string'
      || !isGitLabUsername(member.gitlabUsername)
      || typeof member.displayName !== 'string'
      || !isWorkspaceMemberAccessRole(member.accessRole)
    ) return null;
    const accessRole = member.accessRole;
    const accessLevel = member.accessLevel;
    if (!isWorkspaceMemberAccessLevel(accessLevel)) return null;
    if (accessLevel !== WORKSPACE_MEMBER_ACCESS_LEVELS[accessRole]) return null;
    parsed.push({
      target,
      ok: true,
      outcome: candidate.outcome,
      member: {
        gitlabUserId: member.gitlabUserId,
        gitlabUsername: normalizeGitLabUsername(member.gitlabUsername),
        displayName: member.displayName,
        accessRole,
        accessLevel,
      },
    });
  }

  return { results: parsed };
}
