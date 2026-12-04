/**
 * F14c/F14d — GitLab-backed projects: the privileged `metadata.gitlab` record,
 * the per-user clone status DTO, the fetch response, and the scaffold state
 * machine's read model. The daemon's `routes/project/gitlab.ts` /
 * `routes/project/gitlab-publish.ts` and `od project …` share these shapes.
 *
 * Nothing here ever carries a token, a host filesystem path, or another
 * user's state: `ProjectGitLabStatus.clone`/`sync` describe the requester's
 * own clone only.
 */

import type { Project } from './projects.js';
import type {
  PreviewCommentAttachment,
  PreviewCommentKind,
  PreviewCommentTarget,
} from './comments.js';

/**
 * F14d §3.2 — steps of the scaffold state machine, in order. Existing
 * managed projects use the same GitLab-only state machine as newly created
 * projects; prelaunch collaboration stores are not migrated.
 */
export const GITLAB_SCAFFOLD_STEPS = ['verify_access', 'create_repo', 'bootstrap', 'protect', 'protect_tags', 'own_line', 'probe_pages', 'inspect_repo', 'import_history', 'prepare_work_line'] as const;
export type GitLabScaffoldStep = (typeof GITLAB_SCAFFOLD_STEPS)[number];
export type GitLabScaffoldState = 'pending' | 'ready' | 'failed';

/** F14d §6.1 — how GitLab Pages lays out per-line previews on this instance; recorded once at scaffold. */
export type GitLabPagesMode = 'path-prefix' | 'subfolder' | 'none' | 'unknown';
export type GitLabVisibility = 'private' | 'internal' | 'public';

export interface GitLabScaffoldStatus {
  state: GitLabScaffoldState;
  /** The step in progress (`pending`), the step that failed (`failed`), or `probe_pages` when `ready`. */
  step: GitLabScaffoldStep;
  /** API error code of the failure; null otherwise. */
  code: string | null;
  attempt: number;
  updatedAt: number;
  /** Non-fatal notes, e.g. `pages_probe_failed`. */
  warnings?: string[];
}

/**
 * Privileged key on `ProjectMetadata` (like `fromTrustedPicker`): written only
 * by the daemon's scaffold flow (F14d), rejected on `POST/PATCH /api/projects`
 * bodies. `projectId:0` / empty `pathWithNamespace` mean "not created yet"
 * (scaffold pending or failed before `create_repo`).
 */
export interface GitLabProjectMetadata {
  provider: 'gitlab';
  /** Numeric GitLab project id; 0 until `create_repo` completes. */
  projectId: number;
  /** `<namespace>/<repo>` — the seed of `gitlabUrls().cloneHttps()`; '' until created. */
  pathWithNamespace: string;
  webUrl: string;
  /** Usually `main`; the ref the daemon materializes into the work tree. */
  defaultBranch: string;
  /**
   * GitLab's authoritative repository visibility. `null` is valid only while
   * the scaffold has not created a repository (`projectId === 0`). Once a
   * repository exists this field is always one of GitLab's three exact
   * visibility values; readers must never infer a value when it is absent.
   */
  visibility: GitLabVisibility | null;
  /** F14d: where the project was created. */
  namespaceKind?: 'personal' | 'group';
  /** Current numeric GitLab namespace id; required for transfer-safe public reads. */
  namespaceId: number;
  groupId?: number | null;
  /** Hub workspace the namespace maps to (merge policy lookup). */
  workspaceId?: string | null;
  pagesMode?: GitLabPagesMode;
  /** Project Pages origin URL (no per-ref suffix); null when unknown/disabled. */
  pagesUrl?: string | null;
  scaffold?: GitLabScaffoldStatus;
  /** hubUserId of the creator (retry authority). */
  scaffoldedBy?: string;
  /** R3a: daemon-verified association; never a client-supplied permission grant. */
  association?: GitLabRepositoryAssociation;
}

export interface GitLabRepositoryAssociation {
  kind: 'existing';
  namespaceId: number;
  /** Current repository owner for a personal namespace; null for a Group. */
  ownerId: number | null;
  ciPolicy: 'managed-only';
}

export type GitLabRepositoryBlocker = 'empty_repository' | 'archived' | 'unsupported_namespace'
  | 'unsupported_default_branch' | 'unsupported_ci' | 'unsupported_ci_path'
  | 'unsupported_merge_method' | 'unsupported_squash' | 'unsupported_files'
  | 'limit_exceeded' | 'uncommitted_changes' | 'history_unavailable';

/** A current-user repository hint. Submit repeats all provider and workspace checks. */
export interface GitLabRepositoryCandidate {
  repositoryId: number;
  pathWithNamespace: string;
  webUrl: string;
  namespace: { kind: 'personal' | 'group'; id: number; fullPath: string };
  defaultBranch: string | null;
  empty: boolean;
  visibility: GitLabVisibility;
  blockers: GitLabRepositoryBlocker[];
}

/** A bounded, provider-backed entry exposed by the anonymous public reader. */
export interface PublicGitLabRepositoryEntry {
  name: string;
  path: string;
  type: 'blob' | 'tree';
  mode: string;
}

/**
 * Anonymous read projection for a currently-public GitLab repository. It is
 * intentionally separate from the normal Project/Workspace data plane: no
 * conversations, runs, local clone paths, memberships, or tokens are present.
 */
export interface PublicGitLabProjectResponse {
  project: Project & { publicReadOnly: true; workspaceId: null };
  gitlab: GitLabProjectMetadata & { visibility: 'public' };
  entries: PublicGitLabRepositoryEntry[];
}

/**
 * Signed-in comment projection for a public GitLab project. This is separate
 * from the internal preview-comment row: it never exposes a conversation,
 * Workspace member identity, Hub user id, internal ref, or processing state.
 */
export interface PublicGitLabComment {
  id: string;
  projectId: string;
  target: PreviewCommentTarget;
  note: string;
  kind?: PreviewCommentKind;
  suggestion?: string;
  attachments?: PreviewCommentAttachment[];
  createdAt: number;
  updatedAt: number;
  canEdit: boolean;
  /**
   * The requester may delete this comment: its author, or an owner/admin of
   * the Workspace the repository is bound to (moderation is delete-only).
   * Absent from older daemons; readers fall back to `canEdit`.
   */
  canDelete?: boolean;
  author: {
    /**
     * Who wrote it, relative to the requester. A code, not display text: the
     * web localizes it (`publicProject.commentAuthor*`).
     */
    role: PublicGitLabCommentAuthorRole;
    isCurrentUser: boolean;
  };
}

export type PublicGitLabCommentAuthorRole = 'current-user' | 'signed-in-user';

/** Fields a signed-in public reader may supply; authorship is server-owned. */
export interface PublicGitLabCommentWriteRequest {
  target: PreviewCommentTarget;
  note: string;
  kind?: PreviewCommentKind;
  suggestion?: string;
  attachments?: PreviewCommentAttachment[];
}

export interface PublicGitLabCommentsResponse {
  comments: PublicGitLabComment[];
}

export interface PublicGitLabCommentResponse {
  comment: PublicGitLabComment;
}

export interface GitLabRepositoriesResponse {
  items: GitLabRepositoryCandidate[];
  /** Opaque provider pagination cursor, or null when exhausted. */
  nextCursor: string | null;
}

export interface GitLabRepositoryPreviewRequest { repositoryId: number }

export interface GitLabRepositoryPreview {
  repository: GitLabRepositoryCandidate;
  source: { projectId: string; priorVersionId: string | null };
  remoteVersionId: string | null;
  destination: { workspaceId: string; workspaceMemberId: string };
  ownBranch: string | null;
  counts: { localOnly: number; remoteOnly: number; unchanged: number; conflicts: number };
  conflicts: Array<{ path: string; reason: 'content' | 'mode' | 'prefix' }>;
  conflictsTruncated: boolean;
  blockers: GitLabRepositoryBlocker[];
  canAssociate: boolean;
}

export type ProjectGitLabCloneState = 'absent' | 'ready' | 'invalid';

export type ProjectGitLabSyncState = 'pushed' | 'pending' | 'failed';

export interface ProjectGitLabReview {
  iid: number;
  state: 'opened' | 'merged' | 'closed';
  approvals: number;
  required: number;
  webUrl: string;
  updatedAt: number;
  canMerge: boolean;
}

export interface ProjectGitLabStatus {
  projectId: string;
  gitlab: GitLabProjectMetadata;
  clone: {
    state: ProjectGitLabCloneState;
    bytes: number | null;
    lastFetchAt: number | null;
    lastPushAt: number | null;
    pushFailures: number;
    lastErrorCode: string | null;
  };
  /** `refs/remotes/origin/<defaultBranch>` as of the last fetch; null when unfetched. */
  defaultBranchHead: string | null;
  /** The requester's own work line (`refs/heads/od/<id>-<user>/<slug>`); null until an own line exists. */
  ownBranch: string | null;
  /** Whether the requester's GitLab grant is wide enough for fetch/push (hub verdict, F14a). */
  scopeSufficient: boolean;
  /** F14d: scaffold read model (absent on projects created before F14d). */
  scaffold?: GitLabScaffoldStatus;
  /** F14d: own-line push state for the requester. */
  sync?: {
    state: ProjectGitLabSyncState;
    /** The line head at the last successful push (a later run / combine / branch create moves it). */
    lastPushVersionId: string | null;
    /** Local head of the requester's current line; `=== lastPushVersionId` means everything is saved. */
    ownHead: string | null;
    pushFailures: number;
    lastErrorCode: string | null;
  };
  /** F14d: the requester's open review of their line, if the daemon knows one (no network). */
  review?: { iid: number } | null;
  pagesUrl?: string | null;
  mergePolicy?: { mergePolicy: 'direct_merge' | 'requires_approval'; requiredApprovals: number } | null;
}

/** A managed project mid-connect has no privileged GitLab metadata yet.
 * Setup reads only its scaffold row under the original project authority;
 * clone/sync facts appear with ProjectGitLabStatus after READY. */
export interface ProjectGitLabPendingConnectStatus {
  projectId: string;
  scaffold: GitLabScaffoldStatus;
  gitlab?: never;
}

/** GET /api/projects/:id/gitlab/status for setup progress, including connect. */
export type ProjectGitLabSetupStatus = ProjectGitLabStatus | ProjectGitLabPendingConnectStatus;

export interface ProjectGitLabFetchRequest {
  force?: boolean;
}

export interface ProjectGitLabFetchResponse {
  fetched: boolean;
  throttled: boolean;
  head: string | null;
  updatedRefs: string[];
  materializedFiles: number;
  fetchedAt: number;
}

/** Move an existing GitLab-backed project to another verified Team group. */
export interface ProjectGitLabTransferRequest {
  groupId: number;
}

export interface ProjectGitLabTransferResponse {
  projectId: string;
  gitlab: GitLabProjectMetadata;
  destination: {
    workspaceId: string;
    workspaceMemberId: string;
    workspaceType: 'team';
    groupId: number;
  };
}

/** F16b — every GitLab repository visibility, most private first. */
export const GITLAB_VISIBILITIES = ['private', 'internal', 'public'] as const satisfies readonly GitLabVisibility[];

export function isGitLabVisibility(value: unknown): value is GitLabVisibility {
  return typeof value === 'string' && (GITLAB_VISIBILITIES as readonly string[]).includes(value);
}

/**
 * F16b — body of `PUT /api/projects/:id/gitlab/visibility` and
 * `PUT /api/design-systems/:id/gitlab/visibility`. GitLab owns the value: the
 * daemon writes it with the requester's own token and only caches what GitLab
 * reports back; namespace caps, instance policy and the Maintainer role are
 * GitLab's decisions.
 */
export interface GitLabVisibilityUpdateRequest {
  visibility: GitLabVisibility;
}

/**
 * F16b — answer of `GET|PUT /api/projects/:id/gitlab/visibility`: the value
 * GitLab reported through an authenticated immutable-id read (GET) or the
 * visibility write itself (PUT), already persisted into `metadata.gitlab`.
 */
/** F16b — `GET` (current, refreshed from GitLab) and `PUT { visibility }`. */
export const PROJECT_GITLAB_VISIBILITY_PATH = (projectId: string): string => `/api/projects/${encodeURIComponent(projectId)}/gitlab/visibility`;

export interface ProjectGitLabVisibilityResponse {
  projectId: string;
  visibility: GitLabVisibility;
  gitlab: GitLabProjectMetadata;
}

/** F14d §3.1 — `POST /api/projects` gitlab mode body member. */
export interface CreateProjectGitLabInput {
  namespace: 'personal' | { groupId: number };
  /**
   * `/^[a-z0-9][a-z0-9._-]{0,62}$/`, kept exact (a taken path fails the setup).
   * Omitted → `slugify(name)`, suffixed `-2`, `-3`, … past paths the namespace
   * already has.
   */
  slug?: string;
}

/**
 * F14i §3.1 — `POST /api/projects/:id/gitlab/connect`: move an existing
 * managed local project into a GitLab namespace. Same body grammar as
 * `CreateProjectGitLabInput`; `slug` defaults to `slugify(metadata.name)`.
 */
export interface CreateRepositoryConnectRequest {
  namespace: 'personal' | { groupId: number };
  slug?: string;
  repositoryId?: never;
}

/** Expected versions are concurrency preconditions, never authority. Empty repositories are refused. */
export interface ExistingRepositoryConnectRequest {
  repositoryId: number;
  expectedLocalVersionId: string;
  expectedRemoteVersionId: string;
  namespace?: never;
  slug?: never;
}

export type ConnectProjectRequest = CreateRepositoryConnectRequest | ExistingRepositoryConnectRequest;

/**
 * 202: the scaffold machine started at `verify_access`. `project` is the row
 * as it is NOW (no `metadata.gitlab` yet — M4: the privileged key appears only
 * at READY). `source.priorVersionId` is the existing history head the new
 * repository preserves (`OD-Connect-From`).
 */
export interface ConnectProjectResponse {
  project: Project;
  scaffold: GitLabScaffoldStatus;
  source: { kind: 'managed'; priorVersionId: string };
  /** Server-resolved navigation hint; every destination request is independently authorized. */
  destination: { workspaceId: string; workspaceMemberId: string };
  /** Absent for the compatible create-repository operation. */
  target?: { kind: 'existing'; repository: GitLabRepositoryCandidate; ownBranch: string };
}

export const PROJECT_GITLAB_CONNECT_PATH = (id: string): string => `/api/projects/${id}/gitlab/connect`;
export const PROJECT_GITLAB_REPOSITORIES_PATH = (id: string): string => `/api/projects/${id}/gitlab/repositories`;
export const PROJECT_GITLAB_CONNECT_PREVIEW_PATH = (id: string): string => `/api/projects/${id}/gitlab/connect/preview`;
export const PROJECT_GITLAB_STATUS_PATH = (id: string): string => `/api/projects/${id}/gitlab/status`;
export const PROJECT_GITLAB_FETCH_PATH = (id: string): string => `/api/projects/${id}/gitlab/fetch`;
export const PROJECT_GITLAB_SCAFFOLD_RETRY_PATH = (id: string): string => `/api/projects/${id}/gitlab/scaffold/retry`;
export const PROJECT_GITLAB_PUSH_PATH = (id: string): string => `/api/projects/${id}/gitlab/push`;
export const PROJECT_GITLAB_BRANCHES_PATH = (id: string): string => `/api/projects/${id}/gitlab/branches`;

/**
 * F14c: the requester's clone of a GitLab-backed project changed (a fetch
 * completed, the first open warmed the clone, F14d: an own-line push landed or
 * failed). Thin: consumers re-read `GET /api/projects/:id/gitlab/status`.
 */
export interface ProjectGitLabSyncChangedSsePayload {
  type: 'gitlab-sync-changed';
  projectId: string;
  at: number;
}

/** F14d §3.4: a scaffold step transition. */
export interface ProjectScaffoldChangedSsePayload {
  type: 'scaffold-changed';
  projectId: string;
  state: GitLabScaffoldState;
  step: GitLabScaffoldStep;
  code: string | null;
  at: number;
}

/** F14d §5.2: a publish call touched the requester's review. */
export interface ProjectReviewChangedSsePayload {
  type: 'review-changed';
  projectId: string;
  iid: number;
  state: 'opened' | 'merged' | 'closed';
  approvals: { required: number; current: number };
  at: number;
  /** F14f: what changed (additive). */
  reason?: 'opened' | 'updated' | 'approved' | 'unapproved' | 'changes-requested' | 'merged';
}
