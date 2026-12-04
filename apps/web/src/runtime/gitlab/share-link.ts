// The Share menu's "Copy share link" (分享链接) for a project file.
//
// Design Loom shares only through GitLab (F16): there is no link of our own to
// mint and no visibility of our own to set. The link is the ordinary project
// page URL (`/projects/:id/files/<path>`), which the shell opens as
//   - the full workspace for anyone Design Loom lets into the project (the
//     project's GitLab Group / namespace members), and
//   - the read-only public view (`PublicGitLabProjectView`, with comments for
//     signed-in colleagues) for everyone else — but only while GitLab reports
//     the repository as `public`. The daemon rechecks that on every read.
// GitLab's `internal` opens the *repository* to every signed-in GitLab user,
// not this page: Design Loom has no non-member read path for it. The state
// line therefore says who can open the link today and, when that is narrower
// than "anyone", points at GitLab's own visibility setting.

import type { GitLabVisibility } from '@open-design/contracts';
import { buildPath } from '../../router';
import { pinnedViewingFromSearch } from '../team-work/viewing-url';

export interface ShareLinkGitLabFacts {
  visibility: GitLabVisibility | null;
  /** GitLab project page; '' until the repository exists. */
  webUrl: string;
  namespaceKind?: 'personal' | 'group' | null;
}

export type ShareLinkAudience = 'anyone' | 'group' | 'project-members';

export type ShareLinkModel =
  | {
      kind: 'link';
      url: string;
      visibility: GitLabVisibility;
      audience: ShareLinkAudience;
      /** GitLab's internal visibility: the repo is readable in GitLab, the page is not. */
      internalRepoNote: boolean;
      /** True when the link carries a pinned team version / teammate line. */
      pinnedVersion: boolean;
      /** GitLab settings page where visibility is changed; null when audience is already "anyone". */
      changeVisibilityUrl: string | null;
    }
  /** GitLab-backed, but the repository (and so its visibility) does not exist yet. */
  | { kind: 'pending' }
  /** Personal / local project: sharing needs the project connected to GitLab. */
  | { kind: 'needs-gitlab' };

/**
 * GitLab's project settings section for "Visibility, project features,
 * permissions". The anchor is GitLab's own section id.
 */
export function gitLabVisibilitySettingsUrl(webUrl: string): string | null {
  const base = webUrl.trim().replace(/\/+$/u, '');
  if (!/^https?:\/\//u.test(base)) return null;
  return `${base}/edit#js-shared-permissions`;
}

/**
 * The pinned viewing params worth carrying to someone else. Only the team line
 * and a named teammate line (`@user/slug`) mean the same thing to the person
 * who opens the link; the sharer's own slug or an own-history version would
 * resolve against the *opener's* lines, so they are dropped.
 */
export function shareableViewing(search: string): { version?: string; line?: string } | undefined {
  const { version, line } = pinnedViewingFromSearch(search);
  if (!line || !(line === 'team' || line.startsWith('@'))) return undefined;
  return version ? { version, line } : { line };
}

export function shareLinkModel(input: {
  gitlab: ShareLinkGitLabFacts | null;
  projectId: string;
  fileName: string;
  origin: string;
  search?: string;
}): ShareLinkModel {
  const { gitlab } = input;
  if (!gitlab) return { kind: 'needs-gitlab' };
  if (!gitlab.visibility) return { kind: 'pending' };
  const viewing = shareableViewing(input.search ?? '');
  const path = buildPath({
    kind: 'project',
    projectId: input.projectId,
    conversationId: null,
    fileName: input.fileName || null,
    ...(viewing ? { viewing } : {}),
  });
  const url = new URL(path, input.origin).toString();
  const audience: ShareLinkAudience = gitlab.visibility === 'public'
    ? 'anyone'
    : gitlab.namespaceKind === 'personal'
      ? 'project-members'
      : 'group';
  return {
    kind: 'link',
    url,
    visibility: gitlab.visibility,
    audience,
    internalRepoNote: gitlab.visibility === 'internal',
    pinnedVersion: Boolean(viewing),
    changeVisibilityUrl: audience === 'anyone' ? null : gitLabVisibilitySettingsUrl(gitlab.webUrl),
  };
}
