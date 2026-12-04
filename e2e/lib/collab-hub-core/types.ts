// Framework-neutral wire and state types for the collaboration hub core.
//
// This module must not import Playwright, Vitest, or node:http. Everything in
// here is shared between the in-process fake hub used by e2e, the conformance
// suite that can target a real hub, and (eventually) a self-hosted hub server.

export type HubMemberRole = 'owner' | 'admin' | 'member';

export type ClientIdentity = {
  controlKey: string;
  memberId: string;
  name: string;
  role: HubMemberRole;
  /** Hub app-user id reported by `GET /api/v1/me`; defaults to `user-<memberId>`. */
  userId?: string;
  /** Email reported by `GET /api/v1/me`; defaults to `<memberId>@example.test`. */
  email?: string;
  /** Runtime key paired with `controlKey` for keys issued by the browser flow. */
  runtimeKey?: string;
  /**
   * F10d: id of this account's personal workspace row (multi-user fixtures set
   * the hub convention `u<userId>`). Defaults to `personal-<memberId>`.
   */
  personalWorkspaceId?: string;
  /** Member id on the personal row. Defaults to `personal-member-<memberId>`. */
  personalWorkspaceMemberId?: string;
  /**
   * F14a: what the real hub reports on `GET /api/v1/me` → `gitlab`. Defaults to
   * an insufficient grant with a numeric id derived from the
   * member id, so specs must opt in to a sufficient scope.
   */
  gitlab?: {
    id?: number;
    username?: string;
    scope?: string;
    /** F14b: groups `GET /api/v1/me/gitlab/groups` lists for this member (before the floor clamp). */
    groups?: Array<{ id: number; fullPath: string; fullName: string; accessLevel: number }>;
  };
};

export type TeamProjectAccess = {
  canView: boolean;
  canComment: boolean;
  canEdit: boolean;
  frozen: boolean;
};

export type TeamProjectRecord = {
  id: string;
  workspaceId: string;
  projectId: string;
  resourceId: string;
  ownerMemberId: string;
  displayName: string | null;
  syncState: string;
  lastSyncedVersionId: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
  access: TeamProjectAccess;
};

export type ResourceVersion = {
  version: number;
  versionId: string;
  /** Directory holding the materialized snapshot for this version. */
  snapshotDir: string;
  /** `sha256:<64 hex>` digest over the sorted manifest of the snapshot. */
  manifestDigest: string;
  /** Number of regular files in the snapshot. */
  manifestEntryCount: number;
};

export type ResourceRecord = {
  workspaceId: string;
  projectId: string | null;
  resourceId: string;
  kind: string;
  ownerMemberId: string;
  metadata: Record<string, unknown> | null;
  /** Latest published version number. */
  version: number;
  versions: Map<number, ResourceVersion>;
};

export type PresenceEntry = {
  memberId: string;
  displayName: string;
  role: HubMemberRole;
  filePath: string | null;
  heartbeatAt: string;
  activity?: unknown;
  avatarUrl?: string | null;
  /** F14e: the work line the member is looking at (grammar-checked; null when not a ref); absent when not sent. */
  ref?: string | null;
  /** F14e: what they do there; absent when not sent or unknown. */
  mode?: 'viewing' | 'editing' | 'running';
};

export type CommentRecord = Record<string, unknown> & { projectId: string; seq: number };

export type AddedWorkspace = {
  workspaceId: string;
  workspaceName: string;
  workspaceMemberId: string;
};

export type WorkspaceDirectoryItem = {
  workspaceId: string;
  workspaceName: string;
  workspaceType: 'team' | 'personal';
  workspaceMemberId: string;
  role: HubMemberRole;
  gitlabAccessLevel: 20 | 30 | 40 | 50;
  memberStatus: 'active' | 'removed';
  lifecycleState: 'active';
};

export type HubEvent = {
  type: string;
  workspaceId: string;
  workspaceMemberId?: string;
  /** `workspace-members-changed`: the affected member and what happened to them. */
  memberId?: string;
  memberChange?: 'added' | 'updated' | 'removed';
  projectId?: string;
  resourceId?: string;
  resourceKind?: string;
  resourceStatus?: 'shared' | 'retracted';
  revision?: string;
  version?: number | string;
  /** F14h `design-system-version-published`: the version tag facts (never a token). */
  tag?: string;
  commit?: string;
  digest?: string;
  publishedBy?: { memberId: string; userId: string };
  /** F14f `review-changed`: review iid and event kind. */
  iid?: number;
  kind?: string;
  at?: string;
};

/** F14f: one targeted message-center row kept by the fake hub (mirrors od-hub `messages`). */
export type FakeMessageRow = {
  id: string;
  memberId: string;
  messageKey: string | null;
  typeName: string;
  title: string;
  body: string;
  ctaLabel: string | null;
  ctaUrl: string | null;
  payload: Record<string, unknown> | null;
  publishedAt: string;
  readAt: string | null;
};

export type WorkspaceDirectoryEvent = {
  type: 'workspace-directory-changed';
  workspaceId: string;
  change:
    | 'created'
    | 'updated'
    | 'deleted'
    | 'membership-added'
    | 'membership-updated'
    | 'membership-removed';
  at: string;
};

export type SyncDigest = {
  catalogToken: string;
  membersToken: string;
  contextToken: string;
};

export type CommandLog = {
  args: string[];
  memberId: string;
  workspaceId: string;
};

export type RequestLog = {
  method: string;
  path: string;
  memberId: string | null;
  workspaceId: string;
  /** Last four chars of a presented Bearer key (never the full key); null when absent. */
  authorizationKeyTail?: string | null;
  /** F11c: names asked for on `POST /api/v1/me/secrets/reveal` (never values). */
  revealNames?: string[];
  /** F11c/F14b: the reveal's purpose claim (kind, daemonInstanceId, runId, agentId, lease fields). */
  purpose?: { kind: string; daemonInstanceId: string; runId?: string; agentId?: string; operation?: string; projectId?: string; ref?: string; rejectedTokenTail?: string };
  /** F14b: 4-char tail of the token a lease handed out (never the value). */
  leaseTail?: string;
  leaseRefreshed?: false | 'expiry' | 'forced';
  leaseRejectedTail?: 'matched' | 'stale';
  /** F15: `POST /me/credential-files/reveal` agent, or the `(agent, fileKey)` of an odr_ write-back (never bytes). */
  credentialFileAgent?: string;
  credentialFileKey?: string;
  credentialFileExpectedRevision?: number;
  credentialFileOutcome?: 'ok' | 'conflict';
};

/** F15 fake-hub row; `value` is the stored JSON text and never appears in a log or snapshot. */
export type FakeCredentialFileRow = {
  value: string;
  method: 'oauth_file' | 'config';
  fingerprint: string;
  revision: number;
  updatedBy: 'control' | 'run';
  updatedAt: string;
  disabledReason: 'owner_blocked' | 'owner_deleted' | 'unavailable' | null;
};

/** Browser-login (F10b/F10c) knobs for the fake hub. */
export type CollabHubAuthOptions = {
  /** Origins `redirect_uri` on `/console/oauth/authorize` may point at. */
  allowedRedirectOrigins: string[];
  /** Member whose identity a login mints when the test does not pick one. */
  defaultLoginIdentity?: string;
  /** F14a: `GITLAB_PAGES_URL` the fake hub reports as `gitlab.pagesUrl` (default null). */
  gitlabPagesUrl?: string | null;
  /** F14c: `GITLAB_URL` the fake hub reports as `gitlab.url` (default: the hub's own origin). Point it at a fake GitLab. */
  gitlabUrl?: string;
};

/** Options describing one hub workspace and the accounts allowed to reach it. */
export type CollabHubOptions = {
  /** Scratch directory where resource snapshots are materialized. */
  root: string;
  workspaceId: string;
  workspaceName: string;
  clients: readonly ClientIdentity[];
  includePersonalWorkspace?: boolean;
  /** Opt into the producer-health contract used by authority-cache E2E. */
  strictAuthorityEvents?: boolean;
  /** Presence heartbeat lease. Entries older than this are swept from rosters. */
  presenceTtlMs?: number;
  /** Enable the daemon browser-login endpoints (authorize / exchange / me / revoke). */
  auth?: CollabHubAuthOptions;
  /** Origin echoed as `LoginResult.apiUrl`/`linkUrl`; the adapter sets it after listen. */
  hubUrl?: string;
  /** F14b: members treated as hub operators (`HUB_ADMIN_USERS`) for `PUT /workspaces/:id/settings`. */
  adminMemberIds?: readonly string[];
  feishuBotNotify?: (body: unknown) => { status: number; body: unknown };
};

/** F14b: one lease of `GITLAB_ACCESS_TOKEN` as the fake recorded it (never the value). */
export type LeaseRecord = {
  memberId: string;
  operation: string;
  projectId: string | null;
  ref: string | null;
  tail: string;
  refreshed: false | 'expiry' | 'forced';
  rejectedTail: 'matched' | 'stale' | null;
};

// ---------------------------------------------------------------------------
// Request / response abstraction
// ---------------------------------------------------------------------------

/** Minimal request view the hub handlers need; adapters map real servers onto it. */
export type HubRequest = {
  method: string;
  /** Path portion only (no query string). */
  path: string;
  /** Lower-cased header names; multi-valued headers reduced to the first value. */
  headers: Record<string, string | undefined>;
  /** Parsed query string (first value per key). */
  query: Record<string, string>;
  /** Lazily read the full request body as UTF-8 text. */
  readBody: () => Promise<string>;
};

export type HubJsonResponse = {
  kind: 'json';
  status: number;
  body: unknown;
  headers?: Record<string, string>;
};

export type HubRedirectResponse = {
  kind: 'redirect';
  status: 302;
  location: string;
  headers?: Record<string, string>;
};

/** A live stream sink; the adapter owns the socket, the core owns the frames. */
export type StreamSink = {
  write: (chunk: string) => void;
  end: () => void;
  /** Register a callback that fires when the peer disconnects. */
  onClose: (callback: () => void) => void;
};

export type HubStreamResponse = {
  kind: 'stream';
  status: number;
  headers: Record<string, string>;
  /** Called once the adapter has flushed headers and can accept writes. */
  open: (sink: StreamSink) => void;
};

export type HubResponse = HubJsonResponse | HubRedirectResponse | HubStreamResponse;

/** Result of interpreting one native command-contract invocation against the Hub. */
export type CommandResult = {
  stdout: string;
};

/**
 * Thrown by command handlers. The message becomes the fake CLI's stderr; the
 * daemon classifies failures purely by message text (see plan §6.3).
 */
export class HubCommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HubCommandError';
  }
}
