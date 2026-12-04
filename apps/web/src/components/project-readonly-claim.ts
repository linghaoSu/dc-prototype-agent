import type { CollabReadOnlyReason } from '@open-design/contracts';

/**
 * The copy a surface uses to EXPLAIN why a project is read-only.
 *
 * `undefined` means "read-only for a reason we cannot name yet". Surfaces must
 * still DISABLE in that window — callers keep deriving that from the
 * fail-closed flag — but they must not assert WHY, because the same flag is
 * true while ownership is merely unknown. Copy derived from it tells a
 * personal project's owner that their own project is someone else's share.
 *
 * Measured entering an owned personal project (OPEND-2283): the claim showed
 * for ~4.1s. Gating the file-workspace banner alone cut it to ~1.0s but did
 * not remove it, because the chat composer placeholder and the project title
 * tooltip each re-derived the claim from the flag. One named value for all
 * three is the point: a surface that wants the reason has to ask for the
 * reason, and there is exactly one answer.
 */
export function projectReadOnlyClaim(input: {
  /** Positive evidence of a different owner — never mere `!isOwner`. */
  isSharedNonOwner: boolean;
  ownerDisplayName?: string | null;
  /** The daemon's reason (`/collab/status` `readOnlyReason`), when it names one. */
  readOnlyReason?: CollabReadOnlyReason | null;
  /** GitLab access level reported with `gitlab_role_below_developer`. */
  gitlabAccessLevel?: number | null;
  /**
   * The viewer's authority on this project has not resolved yet (no
   * `/collab/status` answer). Any reason stated now is a guess — the
   * not-member line used to flash for 1-2 s on open — so nothing is claimed
   * until it resolves.
   */
  authorityPending?: boolean;
  t: (key: any, vars?: Record<string, string>) => string;
}): string | undefined {
  if (!input.isSharedNonOwner || input.authorityPending) return undefined;
  switch (input.readOnlyReason) {
    case 'gitlab_role_below_developer':
      return input.t('workspace.readonlyReasonGitLabRole', {
        role: gitLabRoleName(input.gitlabAccessLevel),
      });
    case 'not_member':
      return input.t('workspace.readonlyReasonNotMember');
    case 'repository_not_ready':
    case 'repository_preparing':
      return input.t('workspace.readonlyReasonRepositoryNotReady');
    default:
      break;
  }
  return input.ownerDisplayName
    ? input.t('workspace.readonlyNoticeBy', { owner: input.ownerDisplayName })
    : input.t('workspace.readonlyNotice');
}

/**
 * GitLab's own role names for its `access_level` values. They stay in English
 * in every locale because they are the labels GitLab itself shows.
 */
export function gitLabRoleName(level: number | null | undefined): string {
  if (typeof level !== 'number') return 'Guest';
  if (level >= 50) return 'Owner';
  if (level >= 40) return 'Maintainer';
  if (level >= 30) return 'Developer';
  if (level >= 20) return 'Reporter';
  if (level >= 15) return 'Planner';
  if (level >= 10) return 'Guest';
  return 'Minimal Access';
}
