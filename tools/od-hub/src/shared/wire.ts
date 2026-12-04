/**
 * Wire constants shared by the hub server and native clients. Each value is
 * pinned to the daemon parser that consumes it; change them only together
 * with that parser.
 */


/**
 * SSE `ready` capabilities, apps/daemon/src/collab/hub-events-subscriber.ts:46-54.
 * Order matches the strict fake hub in e2e/lib/playwright/fake-collab-hub.ts.
 */
export const HUB_CAPABILITIES = [
  'authoritative-project-presence-v1',
  'workspace-member-events-v1',
  'workspace-event-listener-status-v1',
  'workspace-directory-events-v1',
] as const;

/** Heartbeat cadence; the daemon watchdog fires at 45s (hub-events-subscriber.ts:220-244). */
export const HUB_HEARTBEAT_INTERVAL_MS = 10_000;

/** Native app transport constants have one pure DTO owner. */
import {
  NATIVE_HUB_WORKSPACE_HEADER,
  NATIVE_HUB_INVOCATION_SOURCE_HEADER,
  NATIVE_HUB_WORKSPACE_ID_PATTERN,
} from '@open-design/contracts';
export const WORKSPACE_HEADER = NATIVE_HUB_WORKSPACE_HEADER;
export const INVOCATION_SOURCE_HEADER = NATIVE_HUB_INVOCATION_SOURCE_HEADER;

/** Existing workspace grammar, owned by the pure native Hub contract. */
export const WORKSPACE_ID_PATTERN = NATIVE_HUB_WORKSPACE_ID_PATTERN;

/** Mirrors packages/contracts/src/api/hub.ts; only shipped native capabilities. */
export const HUB_NATIVE_CAPABILITIES = [
  'gitlab-authority-v1',
  'workspace-authority-fresh-v1',
  'user-settings-cas-v1',
  'user-secrets-v1',
  'resources-cas-v1',
  'collaboration-v1',
  'review-events-v1',
] as const;

/** Error code emitted for every not-yet-implemented or deliberately closed surface. */
export const NOT_SUPPORTED_CODE = 'not_supported';

/**
 * SSE frame names consumed by apps/daemon/src/collab/hub-events-subscriber.ts:541-663.
 * `workspace-directory-changed` is its OWN frame (line 632), not a
 * `workspace-event` payload type.
 */
export const SSE_EVENT_READY = 'ready';
export const SSE_EVENT_HEARTBEAT = 'heartbeat';
export const SSE_EVENT_WORKSPACE = 'workspace-event';
export const SSE_EVENT_DIRECTORY = 'workspace-directory-changed';
export const SSE_EVENT_ACCESS_REVOKED = 'access-revoked';

/** `access-revoked` reason, mirrors e2e/lib/collab-hub-core/hub.ts:315 (daemon logs it, server.ts:5872). */
export const ACCESS_REVOKED_MEMBERSHIP_REMOVED = 'workspace_membership_removed';

/** hub-events-subscriber.ts:56-68 — the `type` union parseHubWorkspaceEvent accepts. */
export const HUB_WORKSPACE_EVENT_TYPES = [
  'team-projects-changed',
  'comment-changed',
  'presence-changed',
  'workspace-context-changed',
  'workspace-members-changed',
  'project-metadata-changed',
  'project-content-changed',
  'team-resources-changed',
  // F14h §4: a GitLab-backed design system published a version tag.
  'design-system-version-published',
] as const;
export type HubWorkspaceEventType = (typeof HUB_WORKSPACE_EVENT_TYPES)[number];

/** hub-events-subscriber.ts:120-127 — `change` values parseHubWorkspaceDirectoryEvent accepts. */
export const HUB_DIRECTORY_CHANGES = [
  'created',
  'updated',
  'deleted',
  'membership-added',
  'membership-updated',
  'membership-removed',
] as const;
export type HubDirectoryChange = (typeof HUB_DIRECTORY_CHANGES)[number];

/** hub-events-subscriber.ts:115-119 — `memberChange` values. */
export type HubMemberChange = 'added' | 'removed' | 'updated';

/**
 * Device-flow polling statuses on POST /api/v1/auth/device/token (RFC 8628 §3.5
 * codes carried in `{error}`): `authorization_pending` -> 428, `slow_down` -> 429,
 * `access_denied` / `expired_token` -> 400.
 */
export const DEVICE_FLOW_PENDING_STATUS = 428;
export const DEVICE_FLOW_SLOW_DOWN_STATUS = 429;
