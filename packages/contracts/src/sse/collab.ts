// Collab realtime — hop-2 (daemon → web) thin invalidation events.
//
// These are SIGNALS, not payloads. An event says only "something of type X
// changed" (plus the scoping id when relevant); the web reacts by RE-FETCHING
// the affected resource through its existing loaders. Never widen these into
// fat payloads — the whole point of the thin model is that a missed event during
// a disconnect is harmless (the reconnect snapshot re-fetch closes the gap), so
// no server-side event buffer / Last-Event-ID replay is required for
// correctness.
//
// Two multiplexed sinks carry these:
//   - Project-scoped events ride the EXISTING `/api/projects/:id/events` SSE
//     alongside `file-changed` / `live_artifact*` / `conversation-created`.
//   - Workspace-scoped events ride the `/api/workspace/events` SSE.
//
// Producer: `apps/daemon` (see `emitProjectEvent` / `emitWorkspaceEvent` in
// `apps/daemon/src/server.ts`). Consumer: `apps/web` (the collab hooks +
// `useEventStream`). One shared type here keeps producer and consumer from
// drifting as the stream grows.

/** A comment was added / edited / status-changed / deleted for this project. */
export interface CommentChangedSsePayload {
  type: 'comment-changed';
  projectId: string;
  /** Emit time (epoch ms); advisory only. */
  at?: number;
}

/** A member joined / left this project's presence set. */
export interface PresenceChangedSsePayload {
  type: 'presence-changed';
  projectId: string;
  at?: number;
}

/** The project's name / settings / share metadata changed. */
export interface ProjectMetadataChangedSsePayload {
  type: 'project-metadata-changed';
  projectId: string;
  at?: number;
}

/**
 * Project-scoped collab invalidation events multiplexed onto
 * `/api/projects/:id/events`. Each carries the `projectId` it invalidates.
 */
export type CollabProjectInvalidationSsePayload =
  | CommentChangedSsePayload
  | PresenceChangedSsePayload
  | ProjectMetadataChangedSsePayload;

/** The SSE `event:` names for the project-scoped collab invalidations. */
export const COLLAB_PROJECT_INVALIDATION_EVENTS = [
  'comment-changed',
  'presence-changed',
  'project-metadata-changed',
] as const;

export type CollabProjectInvalidationEventName =
  (typeof COLLAB_PROJECT_INVALIDATION_EVENTS)[number];

/** A project was shared / unshared / created / deleted in the team. */
export interface TeamProjectsChangedSsePayload {
  type: 'team-projects-changed';
  /** Optional invalidation target; consumers must still re-read exact scope. */
  projectId?: string;
  /** Metadata-only patches can update one row; catalog changes reconcile all. */
  kind?: 'catalog' | 'metadata';
  at?: number;
}

export type WorkspaceTeamResourceKind = 'design_system' | 'plugin' | 'skill';

/** A team resource listing changed; consumers must re-read the exact scope. */
export interface TeamResourcesChangedSsePayload {
  type: 'team-resources-changed';
  resourceKind: WorkspaceTeamResourceKind;
  /** Optional invalidation target; the signal intentionally carries no state. */
  resourceId?: string;
  at?: number;
}

/** A member joined / left / changed role in the team. */
export interface WorkspaceMembersChangedSsePayload {
  type: 'members-changed';
  at?: number;
}

/** A shared Team resource changed; clients re-read only the affected catalog. */
export interface WorkspaceTeamResourcesChangedSsePayload {
  type: 'team-resources-changed';
  resourceKind: 'design_system' | 'plugin' | 'skill';
  at?: number;
}

/** Seat count / entitlement / role / lifecycle in the workspace context changed. */
export interface WorkspaceContextChangedSsePayload {
  type: 'workspace-context-changed';
  at?: number;
}

/**
 * The signed-in account's workspace membership directory changed.
 *
 * This is intentionally account-wide and carries no Workspace id or content:
 * a newly-created/joined Workspace cannot yet have a local Workspace-scoped
 * stream, and consumers only need a signal to re-read the authoritative list.
 */
export interface WorkspaceDirectoryChangedSsePayload {
  type: 'workspace-directory-changed';
  at?: number;
}

/**
 * F14b §4.1: a workspace's publishing policy (merge policy) changed. The hub
 * writes this on its `directory` outbox topic, so on the hub→daemon stream it
 * travels under the `workspace-directory-changed` SSE event name and is told
 * apart from the account-directory signal by `type`. Daemons accept it; no
 * consumer acts on it until F14d.
 */
export interface WorkspaceSettingsChangedSsePayload {
  type: 'workspace-settings-changed';
  workspaceId: string;
  /** CAS revision the PUT produced. */
  revision: number;
  at?: string;
}

/**
 * Workspace-scoped invalidation events carried on `/api/workspace/events`.
 * The EventSource URL carries an exact Workspace/member pair and the daemon
 * freshly verifies it before joining that Workspace's sink partition. Events
 * that omit an id are broad only inside that authorized Workspace channel;
 * project-content readiness additionally names the one card whose local files
 * just became readable.
 */
export type WorkspaceInvalidationSsePayload =
  | TeamProjectsChangedSsePayload
  | TeamResourcesChangedSsePayload
  | WorkspaceMembersChangedSsePayload
  | WorkspaceContextChangedSsePayload
  | WorkspaceDirectoryChangedSsePayload
  | WorkspaceSettingsChangedSsePayload;

/** The SSE `event:` names for the workspace-scoped invalidations. */
export const WORKSPACE_INVALIDATION_EVENTS = [
  'team-projects-changed',
  'team-resources-changed',
  'members-changed',
  'workspace-context-changed',
  'workspace-directory-changed',
  // F14h §4: a design system in this workspace published a version (dependents re-read).
  'design-system-version-published',
] as const;

export type WorkspaceInvalidationEventName =
  (typeof WORKSPACE_INVALIDATION_EVENTS)[number];

/**
 * The handshake event the workspace SSE emits immediately on open, so a client
 * can treat the stream as live and reset its reconnect backoff (mirrors the
 * project stream's `ready`).
 */
export const WORKSPACE_EVENTS_READY_EVENT = 'ready';
