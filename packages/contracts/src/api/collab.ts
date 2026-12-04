import type { OkResponse } from '../common.js';
import type { CommentComponentRef } from './design-components.js';
import type { ProjectMetadata } from './projects.js';
import type { ProjectSyncState } from './project-sync.js';
import type {
  PreviewAnnotationStyle,
  PreviewCommentAnchorState,
  PreviewCommentAttachment,
  PreviewCommentMember,
  PreviewCommentPosition,
  PreviewCommentSelectionKind,
  PreviewCommentStatus,
} from './comments.js';

// Team-edition collaboration shared DTOs: presence overlay (presence) and
// the sync trigger. Single source of truth for the daemon routes, the web
// CollabClient, and the `od collab` CLI so no surface re-declares these shapes.

export type CollabMemberRole = 'owner' | 'admin' | 'member';

/** A member present in a shared project (heartbeat identity). */
export interface CollabPresenceMember {
  memberId: string;
  name?: string;
  role?: CollabMemberRole;
  avatarUrl?: string | null;
  filePath?: string | null;
  activity?: string | { label?: string } | Record<string, unknown> | null;
  heartbeatAt?: string;
  /** F14e: short ref of the work line the member is looking at; null/absent = unknown. Never rendered. */
  ref?: string | null;
  /** F14e: what the member is doing on that line. */
  mode?: 'viewing' | 'editing' | 'running';
}

/** GET /api/projects/:id/presence and the heartbeat response body. */
export interface CollabPresenceResponse {
  present: CollabPresenceMember[];
}

/** POST /api/projects/:id/presence/heartbeat request body. */
export interface CollabPresenceHeartbeatRequest {
  memberId: string;
  name?: string;
  role?: CollabMemberRole;
  clientId?: string;
  /**
   * Monotonic operation number within one clientId lease. New clients send it
   * so a leave tombstone can reject an older heartbeat that arrives late.
   * Optional for compatibility with older web and CLI callers.
   */
  sequence?: number;
  filePath?: string | null;
  activity?: string | { label?: string } | Record<string, unknown> | null;
  /** F14e: copied like `filePath`; a string that fails the ref grammar is stored as null. */
  ref?: string | null;
  /** F14e: an unknown value is dropped. */
  mode?: 'viewing' | 'editing' | 'running';
}

/** POST /api/projects/:id/presence/leave request body. */
export interface CollabPresenceLeaveRequest {
  memberId: string;
  clientId?: string;
  /** See {@link CollabPresenceHeartbeatRequest.sequence}. */
  sequence?: number;
}

export interface CollabPresenceLeaveResponse extends OkResponse {
  present: CollabPresenceMember[];
}

/**
 * GET /api/projects/:id/collab/status. `syncState` is the project sync state
 * (see {@link ProjectSyncState}); `publishedVersion` is the last version this
 * daemon published for an explicit team share (design-system backing
 * projects), null otherwise.
 */
export interface CollabSyncStatusResponse {
  publishedVersion: number | null;
  /**
   * Always null since the hub-shared project lane was retired (Q-A,
   * 2026-11-16); kept for wire compatibility with older web builds.
   */
  materializedVersion: number | null;
  syncState: ProjectSyncState;
  /**
   * The member who shared this project (its single writer), resolved
   * server-side from this daemon's own share record. A member compares this to their own id to
   * know whether they view the project read-only. Absent for a project that is
   * not team-shared (off-team / hub unconfigured).
   */
  ownerMemberId?: string | null;
  /**
   * Human-friendly display name of {@link ownerMemberId}, resolved from the
   * native-hub member directory so the client can render a "这是 麻薯 创建的
   * 共享项目" banner instead of an opaque member id. Absent when the directory
   * is unconfigured or the owner is not registered in it. STUB: the real name
   * source is B's member roster; the native-hub directory stands in until B
   * exposes it (see {@link NativeHubMemberDirectoryEntry}).
   */
  ownerDisplayName?: string;
  /** The owner's team role (owner/admin/member), from the same directory entry. */
  ownerRole?: CollabMemberRole;
  /**
   * True when the caller may work on THEIR OWN LINE of this project although
   * someone else created it: a GitLab-backed team project bound to the
   * caller's workspace, where the caller has GitLab Developer+ access to the
   * backing repository. Own-line writes (chat/runs, file edits, uploads,
   * Update from team, Publish to team) land in the caller's own clone; the
   * team version changes only through an approved merge request. Clients must
   * treat it as write authority over the single-writer reading of
   * {@link ownerMemberId}; project-level actions (rename, delete, visibility)
   * remain the creator's. Absent means no such grant (non-GitLab team shares,
   * GitLab Reporters, or a lookup that could not complete).
   */
  ownLineWriter?: boolean;
  /**
   * Why a verified member of a GitLab-backed team project is NOT an own-line
   * writer, when the daemon can name it: they are not a member of the backing
   * repository, their GitLab role is below Developer (see
   * {@link gitlabAccessLevel}), or the repository has not finished being set
   * up. Absent when the caller writes, when the project is not GitLab-backed,
   * or when the lookup could not complete. Display only — never authority.
   */
  readOnlyReason?: CollabReadOnlyReason;
  /** The caller's GitLab `access_level` on the repository, with `gitlab_role_below_developer`. */
  gitlabAccessLevel?: number;
}

/** Why a team-project member may only view and comment. */
export type CollabReadOnlyReason =
  | 'not_member'
  | 'gitlab_role_below_developer'
  | 'repository_not_ready'
  /**
   * The repository was created moments ago and GitLab does not list the
   * caller on it yet (its authorization refresh is asynchronous). Writes are
   * held, not refused: the web queues sends and releases them once ready.
   */
  | 'repository_preparing';

/**
 * A project shared to the caller's team in the hub's team-project catalog.
 * Since Q-A (2026-11-16) only the daemon's comment relay and presence share
 * check read that catalog; nothing lists or pulls from it. `projectId` is the local
 * project id (the hub `project-` id prefix stripped) a member pulls then opens;
 * `ownerMemberId` is the member who shared it (its single writer); `sharedAt` is
 * when it was first shared (the hub resource's `createdAt`).
 */
export interface TeamProject {
  projectId: string;
  ownerMemberId: string;
  sharedAt: string;
  /** Display name stored on the team resource index; avoids pulling the tree just
   *  to render the team project card. */
  name?: string;
  skillId?: string | null;
  designSystemId?: string | null;
  createdAt?: number;
  updatedAt?: number;
  metadata?: ProjectMetadata;
}

// Workspace context seam onto the B (identity/membership) + D (visibility)
// lanes. A faithful SUBSET of B's `CurrentWorkspaceContext`
// from the Native Hub — the exact fields C needs to
// decide whether collab runs and who the present member is — so wiring B's real
// context in is a direct field pass-through. Field names mirror B verbatim.

export type WorkspaceType = 'personal' | 'team';
export type WorkspaceMemberStatus = 'active' | 'removed';
export type WorkspaceLifecycleState =
  | 'active'
  | 'locked'
  | 'deleting'
  | 'deleted';

/**
 * Permission bits — a verbatim mirror of the Native Hub's
 * `WorkspacePermissions` projection.
 * C surfaces CONSUME these to gate UI; never re-derive from role/lifecycle so the
 * two lanes cannot drift. `canWriteSyncedFiles` is the read-only gate for collab;
 * `canManageSharedResources`/`canShareProjects` gate resource sharing.
 */
export interface WorkspacePermissions {
  canManageMembers: boolean;
  canInviteMembers: boolean;
  canShareProjects: boolean;
  canWriteSyncedFiles: boolean;
  canViewWorkspaceSettings: boolean;
  canManageSharedResources: boolean;
}

/**
 * The one shared workspace context every workspace surface consumes. In
 * production the daemon resolves it from its local selection plus the native
 * Hub's authenticated GitLab membership directory. Optional display fields
 * come from that exact workspace context. `context` is null when signed out or
 * the Hub is unavailable.
 */
export interface WorkspaceCollabContext {
  workspaceId: string;
  workspaceType: WorkspaceType;
  workspaceMemberId: string;
  role: CollabMemberRole;
  /** Exact GitLab Group access carried by the Native Hub authority context. */
  gitlabAccessLevel: 20 | 30 | 40 | 50;
  memberStatus: WorkspaceMemberStatus;
  lifecycleState: WorkspaceLifecycleState;
  permissions: WorkspacePermissions;
  lastActiveWorkspaceId?: string;
  /** Team id — present for a team workspace, absent for a personal one. Lets the
   *  resource-hub principal derive from this one context (single identity source). */
  teamId?: string;
  /** Human-friendly team name for the workspace switcher (falls back to teamId). */
  teamName?: string;
  /**
   * B's display name for THIS workspace, whatever its type. Mirrors the
   * `workspaceName` in B's membership directory/context payloads and is
   * populated for personal workspaces too — the directory derives "«owner»'s
   * workspace" for an unnamed one, and an owner may rename it outright.
   *
   * Distinct from `teamName` on purpose: `teamName` is the TEAM switcher's
   * field and stays absent for a personal workspace, so nothing may read it as
   * an "is a team" signal. Any surface that just wants to LABEL the current
   * workspace reads this one, and therefore gets a correct label from the
   * context the client already fetches at startup — without waiting on the
   * workspace-directory read that only happens when the switcher is opened.
   */
  workspaceName?: string;
  /** Display name for the presence overlay (optional; falls back to the id). */
  displayName?: string;
  /** Signed-in user's profile image for identity surfaces such as project bylines. */
  avatarUrl?: string | null;
}

/**
 * GET /api/workspace/context. The daemon resolves the locally selected entry
 * through B's authenticated membership directory; `context` is null when the
 * caller is signed out or the directory is unavailable.
 */
export interface WorkspaceContextResponse {
  context: WorkspaceCollabContext | null;
}

/** A workspace visible to the signed-in GitLab identity. Mirrors the native Hub directory item. */
export interface WorkspaceDirectoryItem {
  workspaceId: string;
  workspaceName: string;
  workspaceIconKey?: string;
  workspaceType: WorkspaceType;
  workspaceMemberId: string;
  role: CollabMemberRole;
  /** Exact GitLab Group access level; used to distinguish Reporter/Developer/Maintainer. */
  gitlabAccessLevel: 20 | 30 | 40 | 50;
  memberStatus: WorkspaceMemberStatus;
  lifecycleState: WorkspaceLifecycleState;
}

/** GET /api/workspace/directory. OD's local workspace switcher data source. */
export interface WorkspaceDirectoryResponse {
  items: WorkspaceDirectoryItem[];
  /**
   * Last workspace deliberately selected by this client, when it is still a
   * visible membership. This is a restart bootstrap hint only; it must never
   * scope data-plane requests, which continue to carry an exact Workspace and
   * member identity.
   */
  activeWorkspaceId: string | null;
}

/**
 * PUT /api/workspace/active.
 * Verifies and resolves this tab's exact Workspace/member selection, then
 * persists the Workspace id as this client's next-start bootstrap hint. It
 * does not create implicit data-plane authority.
 */
export interface WorkspaceActiveRequest {
  workspaceId: string;
  workspaceMemberId: string;
}

export interface WorkspaceActiveResponse {
  /** The verified Workspace id persisted as the client's restart default. */
  activeWorkspaceId: string;
  context: WorkspaceCollabContext;
}

// —— Derivation helpers — shared workspace semantics
// packages/shared/src/workspace-context.ts. Both the daemon's dev context stub
// and the real B proxy derive permissions through these, so C never
// drifts from B's authorization rules. If B's helper changes, update here too.

export function isWorkspaceLifecycleReadable(state: WorkspaceLifecycleState): boolean {
  return state !== 'deleted';
}

/**
 * Whether a context can address the workspace resource hub.
 *
 * The hub keys every resource by a TEAM workspace: `teamId` is populated only
 * for `workspaceType === 'team'` (see the field's doc above), so a personal or
 * signed-out session has no id to push, snapshot, or redact under. Everything
 * built on the hub USED to be team-only by construction. That is still true of
 * team project SHARING, which needs teammates to share with — but no longer of
 * public single-file links: see {@link workspaceContextHasWorkspaceIdentity}.
 *
 * This is the ONE predicate both sides must agree on: the daemon refuses hub
 * writes when it is false, and the web UI must not render a hub-backed entry
 * point when it is false. Deriving it twice is how a UI grows a button that can
 * only ever fail.
 */
export function workspaceContextHasTeamIdentity(
  context: WorkspaceCollabContext | null | undefined,
): boolean {
  return Boolean(
    context &&
    context.workspaceType === 'team' &&
    context.workspaceId &&
    context.workspaceMemberId,
  );
}

/**
 * Whether this session can address a resource hub partition AT ALL.
 *
 * The hub addresses purely by workspace id, and B mints a principal for any
 * workspace a caller belongs to — a personal one included, where the principal's
 * `teamId` simply IS that workspace id, a partition of one. So the requirement
 * for a hub write is an id to publish under and a member id to own the result
 * with; the workspace TYPE is not part of it.
 *
 * Use this for surfaces that only need somewhere to put a resource — the public
 * single-file link is the one today. Use {@link workspaceContextHasTeamIdentity}
 * where the feature genuinely needs a TEAM, such as sharing a project with
 * teammates.
 *
 * Same rule as its sibling: the daemon refuses the write when this is false and
 * the web UI must not render the entry point when it is false. Deriving it twice
 * is how a UI grows a button that can only ever fail — which is exactly what
 * happened here before this helper existed.
 */
export function workspaceContextHasWorkspaceIdentity(
  context: WorkspaceCollabContext | null | undefined,
): boolean {
  return Boolean(context && context.workspaceId && context.workspaceMemberId);
}

/**
 * The fields that name WHO a workspace context belongs to — and nothing else.
 *
 * ## Why this exists
 *
 * The product resolves the same person's workspace context from two sources,
 * and they legitimately disagree:
 *
 * - The SHELL (`GET /api/workspace/context`, the account membership
 *   directory) reports the member's REAL `role`.
 * - The PROJECT scope fast path (`GET /api/projects/:id/workspace-scope` →
 *   `resolveLocalProjectWorkspaceScope` in apps/daemon) resolves *without
 *   consulting the membership directory* — that is its stated contract and the
 *   reason the read-only decision can paint on the first frame — so it fills
 *   `role` with a least-privilege `member` placeholder. That placeholder is
 *   load-bearing: it is how "creator may write / non-creator is read-only" is
 *   implemented (see `workspaceResourceAccess` in
 *   apps/daemon/src/collab/workspace-resource-mutation.ts). It must not be
 *   "fixed", and it must not be made to wait on the network.
 *
 * Everything else the two sources publish for one member of one workspace is
 * byte-identical: `canShareProjects` / `canWriteSyncedFiles` derive from
 * `memberStatus` + `lifecycleState` only (see {@link buildWorkspacePermissions}),
 * never from `role`. So `role` is the ONLY field that can differ — which is why
 * a naive "are these the same context" comparison silently works for a plain
 * member and silently fails for an owner or an admin.
 *
 * That has produced repeated defects, always written as an
 * ad-hoc field-by-field or cache-key comparison at the call site:
 *
 *  1. "项目不存在" on a team owner's own project, opened from its directory card
 *     (`bootstrapProjectRoute`).
 *  2. The progressive first-open lane dead for every owner/admin, silently
 *     falling back to full materialization (the first-open lane, retired in Q-A).
 *  3. A home project grid that never went stale after the owner shared or
 *     unshared, so Back showed the pre-share state (`project-display-cache`).
 *  4. Every project open by an owner/admin discarding the route bootstrap's
 *     pre-fetched scope and refetching it (`useProjectWorkspaceScope`).
 *  5. `App.handleProjectChange`'s route-snapshot match, which compares the
 *     route snapshot's scope-derived context against the directory-derived
 *     project context — still open at the time of writing.
 *
 * ## The rule
 *
 * Asking **"is this the same person in the same workspace?"** goes through this
 * helper — never through a cache key, never through a hand-rolled field
 * comparison. `role` is authorization state, not identity, and the answer to
 * "who is this" may not depend on it.
 *
 * `memberStatus` and `lifecycleState` are excluded for a related reason: the two
 * sources describe DIFFERENT OBJECTS' state (the project's own row versus the
 * workspace's directory entry — a frozen project reads back `locked` while its
 * workspace is `active`). They are state of an identity, not the identity, and
 * every consumer that cares about them still reads them from whichever context
 * is authoritative for its own question.
 *
 * Using `role` to decide **whether this person may change this thing** remains
 * correct and is untouched by this helper — that is what
 * `workspaceResourceAccess`, the `x-od-workspace-role` request header, and the
 * daemon's mutation gate do.
 */
export type WorkspacePrincipal = Pick<
  WorkspaceCollabContext,
  'workspaceId' | 'workspaceType' | 'workspaceMemberId'
>;

/**
 * A stable partition token for one workspace principal, or `null` when the
 * context is absent or its identity incomplete.
 *
 * `null` is deliberately not a token: an absent identity is not equal to
 * another absent identity, so callers that store this key can compare it
 * directly without accidentally letting two unknowns match.
 */
export function workspacePrincipalKey(
  context: WorkspacePrincipal | null | undefined,
): string | null {
  if (!context) return null;
  // Blankness disqualifies, but the token itself keys on the raw values so this
  // stays exactly as strict as the field-by-field `!==` comparisons it
  // replaced. `JSON.stringify` keeps the three fields unambiguous even if an id
  // ever contains the separator.
  if (!context.workspaceId?.trim() || !context.workspaceMemberId?.trim()) return null;
  return JSON.stringify([
    context.workspaceId,
    context.workspaceType,
    context.workspaceMemberId,
  ]);
}

/**
 * Whether two workspace contexts name the same person in the same workspace.
 *
 * Fail-closed: an absent or incomplete identity on either side is never "the
 * same person", including when both sides are absent.
 *
 * See {@link WorkspacePrincipal} for why this exists and why `role` is not part
 * of the answer.
 */
export function isSameWorkspacePrincipal(
  a: WorkspacePrincipal | null | undefined,
  b: WorkspacePrincipal | null | undefined,
): boolean {
  const key = workspacePrincipalKey(a);
  return key !== null && key === workspacePrincipalKey(b);
}

export function isWorkspaceLifecycleWritable(state: WorkspaceLifecycleState): boolean {
  return state === 'active';
}

export function buildWorkspacePermissions(input: {
  role: CollabMemberRole;
  /** Exact GitLab Group access. Native authority must always supply it. */
  gitlabAccessLevel: 20 | 30 | 40 | 50;
  lifecycleState: WorkspaceLifecycleState;
  memberStatus?: WorkspaceMemberStatus;
}): WorkspacePermissions {
  const memberStatus = input.memberStatus ?? 'active';
  const readable =
    memberStatus === 'active' && isWorkspaceLifecycleReadable(input.lifecycleState);
  const writable =
    memberStatus === 'active' && isWorkspaceLifecycleWritable(input.lifecycleState);
  const exact = input.gitlabAccessLevel;
  const canManageMembers = exact >= 50;
  const canManageSharedResources = exact >= 40;
  const canWrite = exact >= 30;
  return {
    canManageMembers: writable && canManageMembers,
    canInviteMembers: writable && canManageMembers,
    canShareProjects: writable && canWrite,
    canWriteSyncedFiles: writable && canWrite,
    canViewWorkspaceSettings: readable,
    canManageSharedResources: writable && canManageSharedResources,
  };
}

// ————————————————————————————————————————————————————————————————————————————
// Native Hub collaboration (C-lane §D2.5 / §D4): cross-daemon comment sync + member directory
// ————————————————————————————————————————————————————————————————————————————
//
// A member's comment on a shared project must reach the OTHER members' daemons
// (chiefly the owner's), and members need a way to turn an opaque
// `ownerMemberId` / `authorMemberId` into a display name + role. The collab
// Native Hub is the light append-only relay + directory that carries both. Every
// daemon talks to the Native Hub as a bearer client (auth in §D4.4); tests use
// an in-process fixture that implements the same contract.
//
// STUB SCOPE: the spec's identity source is B's token → {memberId, teamId,
// role} plus B's member roster. B does not yet expose names, so the directory
// entry carrying `displayName` (and `role`, redundantly with the token) is a
// C-lane stub supplement to B's missing roster — not a permanent contract.

/**
 * One member's public directory entry: the id → {name, role} mapping the client
 * needs to render "琼羽 · Owner" on a comment card and "这是 麻薯 创建的共享项目"
 * on the shared-project banner. Avatars are derived client-side from the name;
 * the directory carries no avatar.
 */
export interface NativeHubMemberDirectoryEntry {
  memberId: string;
  displayName: string;
  role: CollabMemberRole;
}

/** PUT /teams/:teamId/members/:memberId request body. Idempotent upsert. */
export interface NativeHubMemberRegisterRequest {
  displayName: string;
  role: CollabMemberRole;
}

/** PUT /teams/:teamId/members/:memberId response. */
export interface NativeHubMemberRegisterResponse extends OkResponse {
  member: NativeHubMemberDirectoryEntry;
}

/** GET /teams/:teamId/members and GET /api/workspace/members response. */
export interface NativeHubMembersResponse {
  members: NativeHubMemberDirectoryEntry[];
}

/**
 * The comment sync unit — a faithful serialization of the daemon's local
 * `preview_comments` row (see {@link PreviewComment}) so a pulled comment
 * reinserts locally without a parallel model. The anchoring payload
 * (`selector`/`label`/`position`/`htmlHint`/`selectionKind`/`podMembers`/
 * `slideIndex`) plus the drift-ladder fields (`anchorState`/`anchoredVersion`/
 * `lastGoodPosition`) ride along so a synced comment keeps pointing at the same
 * element on the receiver. The stream carries the comment's full lifecycle: a
 * create/edit is pushed with the current `updatedAt` (receivers apply the newest
 * by `updatedAt`), and a delete is pushed as a tombstone (`deleted: true`) that
 * removes the comment by `id` on every receiver.
 */
export interface NativeHubComment {
  /**
   * The author daemon's local comment id — the GLOBAL dedup key. A receiver
   * merges idempotently by this id, so a member's own comment pulled back is a
   * no-op and re-pulls never double-insert.
   */
  id: string;
  projectId: string;
  /**
   * The author's local conversation id the comment was filed under.
   * Informational on the wire: a receiver re-homes the comment onto one of its
   * OWN local conversations for the project (conversation ids do not cross
   * daemons), so this is not used as a foreign key on merge.
   */
  conversationId: string;
  /**
   * The AUTHOR's workspaceMemberId — who WROTE this comment, not whoever is
   * currently viewing it. The client resolves it against the member directory
   * to render the author's name + role on the card. Mirrors
   * {@link PreviewComment.authorMemberId}.
   */
  memberId: string;
  /**
   * Native-Hub-assigned monotonic sequence within a project's comment stream — the
   * pull cursor. Clients ignore it on push (send 0); Native Hub assigns the real
   * value and returns it.
   */
  seq: number;
  note: string;
  filePath: string;
  elementId: string;
  selector: string;
  label: string;
  text: string;
  htmlHint: string;
  position: PreviewCommentPosition;
  style?: PreviewAnnotationStyle;
  selectionKind?: PreviewCommentSelectionKind;
  memberCount?: number;
  podMembers?: PreviewCommentMember[];
  slideIndex?: number;
  attachments?: PreviewCommentAttachment[];
  status: PreviewCommentStatus;
  /** Drift-ladder anchor state (see {@link PreviewCommentAnchorState}). */
  anchorState?: PreviewCommentAnchorState;
  /** Content version the comment was anchored to (drives the "based on older vN" badge). */
  anchoredVersion?: number;
  /** Last known-good bbox for the `lost` ghost pin. */
  lastGoodPosition?: PreviewCommentPosition;
  /** F14e K5: the work line the comment belongs to; null/absent = default line / legacy. */
  ref?: string | null;
  /** The line / version the author was viewing (see `PreviewComment.viewedRef`). */
  viewedRef?: string | null;
  viewedVersion?: string | null;
  /** H2: design-system component the anchor sits in (see `PreviewComment.component`). */
  component?: CommentComponentRef;
  createdAt: number;
  updatedAt: number;
  /**
   * Tombstone marker. When `true`, this record is a delete: receivers remove the
   * comment with this `id` from their local store (delete wins regardless of
   * `updatedAt`). The remaining fields may be a best-effort snapshot of the
   * comment as it last existed and should not be re-materialized.
   */
  deleted?: boolean;
}

/** POST /teams/:teamId/projects/:projectId/comments request body. */
export interface NativeHubCommentPushRequest {
  comment: NativeHubComment;
}

/** POST /teams/:teamId/projects/:projectId/comments response. */
export interface NativeHubCommentPushResponse extends OkResponse {
  /** The monotonic sequence Native Hub assigned to the stored comment. */
  seq: number;
}

/**
 * GET /teams/:teamId/projects/:projectId/comments?sinceSeq=N response. Returns
 * only comments with `seq > sinceSeq`, ascending, plus the highest `seq` seen
 * (the caller's next cursor even when `comments` is empty).
 */
export interface NativeHubCommentsResponse {
  comments: NativeHubComment[];
  latestSeq: number;
}
