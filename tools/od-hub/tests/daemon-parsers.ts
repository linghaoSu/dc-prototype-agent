/** Test-side copies of native daemon parsers used for wire conformance. */

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

// ---- apps/daemon/src/collab/native-hub-workspace-context.ts:57-66,196-219 ----------
const WORKSPACE_TYPES = new Set(['personal', 'team']);
const ROLES = new Set(['owner', 'admin', 'member']);
const GITLAB_ACCESS_LEVELS = new Set([20, 30, 40, 50]);
const MEMBER_STATUSES = new Set(['active', 'removed']);
const LIFECYCLE_STATES = new Set(['active', 'locked', 'deleting', 'deleted']);
export function mapNativeHubWorkspaceDirectoryItem(input: unknown) {
  if (!input || typeof input !== 'object') return null;
  const raw = input as Record<string, unknown>;
  const workspaceId = str(raw.workspaceId);
  const workspaceName = str(raw.workspaceName);
  const workspaceMemberId = str(raw.workspaceMemberId);
  if (!workspaceId || !workspaceName || !workspaceMemberId) return null;
  if (!WORKSPACE_TYPES.has(raw.workspaceType as string)) return null;
  if (!ROLES.has(raw.role as string)) return null;
  if (!GITLAB_ACCESS_LEVELS.has(raw.gitlabAccessLevel as number)) return null;
  if (!MEMBER_STATUSES.has(raw.memberStatus as string)) return null;
  if (!LIFECYCLE_STATES.has(raw.lifecycleState as string)) return null;
  const item: Record<string, unknown> = {
    workspaceId,
    workspaceName,
    workspaceType: raw.workspaceType,
    workspaceMemberId,
    role: raw.role,
    gitlabAccessLevel: raw.gitlabAccessLevel,
    memberStatus: raw.memberStatus,
    lifecycleState: raw.lifecycleState,
  };
  const workspaceIconKey = str(raw.workspaceIconKey);
  if (workspaceIconKey) item.workspaceIconKey = workspaceIconKey;
  return item;
}

// ---- apps/daemon/src/collab/hub-events-subscriber.ts:56-68,115-127,132-196 --
const HUB_EVENT_TYPES = new Set([
  'team-projects-changed', 'comment-changed', 'presence-changed', 'workspace-context-changed',
  'workspace-members-changed',
  'project-metadata-changed', 'project-content-changed', 'team-resources-changed',
  'design-system-version-published',
  'review-changed',
]);
const HUB_WORKSPACE_MEMBER_CHANGES = new Set(['added', 'removed', 'updated']);
const HUB_RESOURCE_STATUSES = new Set(['shared', 'retracted']);
const HUB_WORKSPACE_DIRECTORY_CHANGES = new Set([
  'created', 'updated', 'deleted', 'membership-added', 'membership-updated', 'membership-removed',
]);
export function parseHubWorkspaceEvent(data: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(data) as Record<string, unknown>;
    if (typeof parsed.type !== 'string' || !HUB_EVENT_TYPES.has(parsed.type)) return null;
    const event: Record<string, unknown> = { type: parsed.type };
    if (typeof parsed.workspaceId === 'string') event.workspaceId = parsed.workspaceId;
    if (typeof parsed.workspaceMemberId === 'string') event.workspaceMemberId = parsed.workspaceMemberId;
    if (typeof parsed.memberId === 'string') event.memberId = parsed.memberId;
    if (typeof parsed.memberChange === 'string' && HUB_WORKSPACE_MEMBER_CHANGES.has(parsed.memberChange)) {
      event.memberChange = parsed.memberChange;
    }
    if (typeof parsed.revision === 'string') event.revision = parsed.revision;
    // (revisionClock is parsed by the daemon too; no od-hub route emits it, so it is not mirrored here.)
    if (typeof parsed.projectId === 'string') event.projectId = parsed.projectId;
    if (typeof parsed.iid === 'number' && Number.isSafeInteger(parsed.iid)) event.iid = parsed.iid;
    if (typeof parsed.kind === 'string') event.kind = parsed.kind;
    if (typeof parsed.resourceId === 'string') event.resourceId = parsed.resourceId;
    if (typeof parsed.resourceKind === 'string') event.resourceKind = parsed.resourceKind;
    if (typeof parsed.resourceStatus === 'string' && HUB_RESOURCE_STATUSES.has(parsed.resourceStatus)) {
      event.resourceStatus = parsed.resourceStatus;
    }
    if (typeof parsed.seq === 'number') event.seq = parsed.seq;
    if (typeof parsed.version === 'number') event.version = parsed.version;
    // F14h: a design-system version is a semver string plus tag facts.
    if (event.type === 'design-system-version-published') {
      if (typeof parsed.version === 'string') event.version = parsed.version;
      if (typeof parsed.tag === 'string') event.tag = parsed.tag;
      if (typeof parsed.commit === 'string' && /^[0-9a-f]{40}$/u.test(parsed.commit)) event.commit = parsed.commit;
      if (typeof parsed.digest === 'string') event.digest = parsed.digest;
      const by = parsed.publishedBy as Record<string, unknown> | undefined;
      if (by && typeof by === 'object') event.publishedBy = { ...(typeof by.memberId === 'string' ? { memberId: by.memberId } : {}), ...(typeof by.userId === 'string' ? { userId: by.userId } : {}) };
    }
    if (typeof parsed.at === 'string') event.at = parsed.at;
    return event;
  } catch {
    return null;
  }
}
export function parseHubWorkspaceDirectoryEvent(data: string): Record<string, unknown> | null {
  let parsed: Record<string, unknown> | null = null;
  try {
    const raw: unknown = JSON.parse(data);
    parsed = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  } catch {
    return null;
  }
  const workspaceId = typeof parsed?.workspaceId === 'string' ? parsed.workspaceId.trim() : '';
  const change = parsed?.change;
  if (
    parsed?.type !== 'workspace-directory-changed'
    || !workspaceId
    || typeof change !== 'string'
    || !HUB_WORKSPACE_DIRECTORY_CHANGES.has(change)
  ) {
    return null;
  }
  return { type: 'workspace-directory-changed', workspaceId, change, ...(typeof parsed.at === 'string' ? { at: parsed.at } : {}) };
}
// hub-events-subscriber.ts:222-244 parseHubListenerStatusRecord
export function parseHubListenerStatus(parsed: Record<string, unknown> | null) {
  if (!parsed) return null;
  const listenerEpoch = typeof parsed.listenerEpoch === 'string' ? parsed.listenerEpoch.trim() : '';
  const listenerHealth = parsed.listenerHealth;
  if (
    !listenerEpoch
    || (listenerHealth !== 'starting' && listenerHealth !== 'healthy' && listenerHealth !== 'reconnecting' && listenerHealth !== 'stopped')
    || typeof parsed.sourceGap !== 'boolean'
  ) {
    return null;
  }
  return { listenerEpoch, listenerHealth, sourceGap: parsed.sourceGap };
}

// ---- apps/daemon/src/collab/sync-digest.ts:88-101 (parseSyncDigest) ---------
export function parseSyncDigest(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const { catalogToken, membersToken, contextToken } = record;
  if (
    typeof catalogToken !== 'string' || typeof membersToken !== 'string'
    || typeof contextToken !== 'string'
  ) {
    return null;
  }
  return { catalogToken, membersToken, contextToken };
}

// ---- apps/daemon/src/collab/native-hub-team-projects.ts:499-505 --------------
export function isExactTeamProjectLookupUnavailable(message: string): boolean {
  return /unknown command ["']?(?:get|team-projects)["']?/i.test(message) ||
    /unknown flag:\s*--json/i.test(message) ||
    /API request failed with status 404(?!\s*:)/i.test(message);
}

/** Regex from the native Hub adapter error classification. */
export const API_FAILURE_LINE = /^Error: [a-z][a-z0-9 -]*: API request failed with status (\d{3}): ([a-z_]+)$/;
