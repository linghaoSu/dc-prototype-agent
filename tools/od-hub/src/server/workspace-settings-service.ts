import type { HubConfig } from './config.js';
import { canManageAll } from './resource-service.js';
import type { HubStore, PutWorkspaceSettingsOutcome, WorkspaceMemberRow, WorkspaceMergePolicy, WorkspaceRow, WorkspaceSettingsRow } from './store.js';
import type { AuditBase } from './user-secrets-service.js';

/**
 * F14b §4.1 — per-workspace publishing policy ("merge policy"). The hub
 * stores and audits it; F14d enforces it. Personal workspaces have no row and
 * a fixed answer; team workspaces default to `requires_approval` with one
 * approval until an owner/admin (or a hub operator) writes a row.
 */
export const WORKSPACE_MERGE_POLICIES: readonly WorkspaceMergePolicy[] = ['direct_merge', 'requires_approval'];
export const MAX_REQUIRED_APPROVALS = 10;

export type EffectiveSettingsSource = 'personal' | 'default' | 'stored';

export interface EffectiveWorkspaceSettings {
  mergePolicy: WorkspaceMergePolicy;
  /** Reported count: 0 under `direct_merge` (stored as 1 to satisfy the CHECK), 1..10 otherwise. */
  requiredApprovals: number;
  revision: number;
  updatedAt: string | null;
  updatedBy: string | null;
  source: EffectiveSettingsSource;
}

export interface WorkspaceSettingsPut {
  mergePolicy: WorkspaceMergePolicy;
  /** Already normalised: 1 under `direct_merge`. */
  requiredApprovals: number;
  revision: number;
}

export type ValidatePutOutcome =
  | { ok: true; put: WorkspaceSettingsPut }
  | { ok: false; error: 'invalid_merge_policy' | 'invalid_required_approvals' | 'invalid_revision' };

/** Effective answer for a workspace + optional stored row. Pure. */
export function effectiveSettings(workspace: Pick<WorkspaceRow, 'gitlabKind'>, row: WorkspaceSettingsRow | null): EffectiveWorkspaceSettings {
  if (workspace.gitlabKind === 'personal') {
    return { mergePolicy: 'direct_merge', requiredApprovals: 0, revision: 0, updatedAt: null, updatedBy: null, source: 'personal' };
  }
  if (!row) return { mergePolicy: 'requires_approval', requiredApprovals: 1, revision: 0, updatedAt: null, updatedBy: null, source: 'default' };
  return {
    mergePolicy: row.mergePolicy,
    requiredApprovals: row.mergePolicy === 'direct_merge' ? 0 : row.requiredApprovals,
    revision: row.revision,
    updatedAt: row.updatedAt,
    updatedBy: row.updatedBy,
    source: 'stored',
  };
}

/** Body grammar for `PUT /workspaces/:id/settings`. Pure; codes are the wire `error` values. */
export function validatePut(body: Record<string, unknown>): ValidatePutOutcome {
  const policy = body.mergePolicy;
  if (typeof policy !== 'string' || !WORKSPACE_MERGE_POLICIES.includes(policy as WorkspaceMergePolicy)) return { ok: false, error: 'invalid_merge_policy' };
  const approvals = body.requiredApprovals;
  let requiredApprovals: number;
  if (policy === 'direct_merge') {
    if (approvals !== undefined && approvals !== 0) return { ok: false, error: 'invalid_required_approvals' };
    requiredApprovals = 1;
  } else {
    if (typeof approvals !== 'number' || !Number.isInteger(approvals) || approvals < 1 || approvals > MAX_REQUIRED_APPROVALS) return { ok: false, error: 'invalid_required_approvals' };
    requiredApprovals = approvals;
  }
  const revision = body.revision;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) return { ok: false, error: 'invalid_revision' };
  return { ok: true, put: { mergePolicy: policy as WorkspaceMergePolicy, requiredApprovals, revision } };
}

export interface WorkspaceSettingsServiceDeps {
  store: HubStore;
  config: HubConfig;
  now: () => Date;
  /** Called after a batch with outbox rows was committed; the server drains the relay here. */
  onOutbox?: () => Promise<void> | void;
}

export type PutOutcome =
  | { kind: 'ok'; revision: number; updatedAt: string }
  | { kind: 'conflict'; revision: number }
  | { kind: 'personal_fixed' };

export class WorkspaceSettingsService {
  private readonly store: HubStore;
  private readonly config: HubConfig;
  private readonly now: () => Date;
  private readonly onOutbox: () => Promise<void> | void;

  constructor(deps: WorkspaceSettingsServiceDeps) {
    this.store = deps.store;
    this.config = deps.config;
    this.now = deps.now;
    this.onOutbox = deps.onOutbox ?? (() => {});
  }

  /**
   * S1 authorisation predicate: a current member who is owner/admin of the
   * workspace, or a current member who is a hub operator (`HUB_ADMIN_USERS`).
   * The operator override is intentional (a team whose Owner left GitLab must
   * not be locked out of its own policy) but it never substitutes for
   * membership: an operator in no group edits nothing.
   */
  canEdit(userId: string, membership: WorkspaceMemberRow | null): boolean {
    if (!membership) return false;
    if (this.config.adminUserIds.includes(userId)) return true;
    return canManageAll(membership);
  }

  async effective(workspace: WorkspaceRow): Promise<EffectiveWorkspaceSettings> {
    if (workspace.gitlabKind === 'personal') return effectiveSettings(workspace, null);
    return effectiveSettings(workspace, await this.store.getWorkspaceSettings(workspace.id));
  }

  /** CAS write; audit `workspace_settings_put` + outbox `workspace-settings-changed` commit with the row. */
  async put(
    workspace: WorkspaceRow,
    put: WorkspaceSettingsPut,
    actor: AuditBase & { userId: string; memberId: string | null; viaHubAdmin: boolean },
  ): Promise<PutOutcome> {
    if (workspace.gitlabKind === 'personal') return { kind: 'personal_fixed' };
    const at = this.now().toISOString();
    const outcome: PutWorkspaceSettingsOutcome = await this.store.putWorkspaceSettings(
      { workspaceId: workspace.id, mergePolicy: put.mergePolicy, requiredApprovals: put.requiredApprovals, updatedBy: actor.userId },
      put.revision,
      this.now(),
      (row, previous) => {
        const reported = effectiveSettings(workspace, row);
        const previousReported = previous ? effectiveSettings(workspace, previous) : null;
        return {
          audit: [{
            actorUserId: actor.userId,
            actorMemberId: actor.memberId,
            workspaceId: workspace.id,
            action: 'workspace_settings_put',
            target: workspace.id,
            ip: actor.ip,
            userAgent: actor.userAgent,
            details: {
              mergePolicy: reported.mergePolicy,
              requiredApprovals: reported.requiredApprovals,
              revision: row.revision,
              previous: previousReported ? { mergePolicy: previousReported.mergePolicy, requiredApprovals: previousReported.requiredApprovals } : null,
              viaHubAdmin: actor.viaHubAdmin,
            },
          }],
          outbox: [{
            workspaceId: workspace.id,
            userId: null,
            topic: 'directory',
            eventName: 'workspace-settings-changed',
            payload: { type: 'workspace-settings-changed', workspaceId: workspace.id, revision: row.revision, at },
          }],
        };
      },
    );
    if (outcome.kind === 'conflict') return { kind: 'conflict', revision: outcome.revision };
    await this.onOutbox();
    return { kind: 'ok', revision: outcome.row.revision, updatedAt: outcome.row.updatedAt };
  }
}
