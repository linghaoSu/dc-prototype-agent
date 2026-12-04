/**
 * The workspace's default design system (contract:
 * `packages/contracts/src/api/workspace-design-system-default.ts`).
 *
 *   GET /api/workspaces/:workspaceId/design-system-default
 *   PUT /api/workspaces/:workspaceId/design-system-default   { designSystemId | null }
 *
 * The VALUE lives in the daemon's SQLite (`workspace_design_system_defaults`),
 * which every member of the workspace shares and which sits on the daemon data
 * volume. The AUTHORITY comes from the hub: both routes first read the hub's
 * workspace settings for the caller (`GET /workspaces/:id/settings`), which
 * answers only for a current member and says whether the caller may manage the
 * workspace (`canEdit`: owner/admin or hub operator). A personal workspace's
 * only member is its owner, who may always change it. Multi-user daemons only;
 * a single-user daemon keeps the per-user default in app-config.
 */
import type { Express, Request, Response } from 'express';
import {
  HUB_WORKSPACE_ID_PATTERN,
  isWorkspaceDefaultDesignSystemCandidate,
  WORKSPACE_DEFAULT_DESIGN_SYSTEM_ID_PATTERN,
  WORKSPACE_DESIGN_SYSTEM_DEFAULT_ROUTE,
  type WorkspaceDesignSystemDefaultResponse,
} from '@open-design/contracts';

import { createRequireGitLabScope, onHubUnauthorized, userPrincipalOr403, type GitLabScopeDeps } from '../auth/gitlab-scope.js';
import type { UserPrincipal } from '../auth/principal.js';
import type { WorkspaceDirectoryFetchResult } from '../collab/native-hub-workspace-context.js';
import { sendApiError } from '../http/api-errors.js';
import { mapWorkspaceSettingsFailure } from './workspace-settings.js';
import type { WorkspaceDesignSystemDefaultRow } from '../db.js';

export interface WorkspaceDesignSystemDefaultDeps extends GitLabScopeDeps {
  read: (workspaceId: string) => WorkspaceDesignSystemDefaultRow | null;
  write: (input: { workspaceId: string; designSystemId: string | null; updatedBy: string; now: number }) => void;
  workspaceDirectory: (principal: UserPrincipal) => Promise<WorkspaceDirectoryFetchResult>;
  /** The workspace's design-system catalogue as its members see it. */
  catalog: (scope: { workspaceId: string; workspaceMemberId: string }) => Promise<ReadonlyArray<Parameters<typeof isWorkspaceDefaultDesignSystemCandidate>[0] & { id: string }>>;
}

function body(raw: unknown): Record<string, unknown> | null {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
}

export function registerWorkspaceDesignSystemDefaultRoutes(app: Express, deps: WorkspaceDesignSystemDefaultDeps): void {
  const requireGitLabScope = createRequireGitLabScope(deps);
  const now = deps.now ?? Date.now;

  /**
   * Who is asking and what they may do here, or null once an error has been
   * written. Membership and manage rights are the hub's answer.
   */
  const authority = async (req: Request, res: Response): Promise<{ workspaceId: string; principal: UserPrincipal; canEdit: boolean; workspaceType: 'personal' | 'team' } | null> => {
    res.setHeader('Cache-Control', 'no-store');
    if (!deps.multiUser) {
      sendApiError(res, 404, 'NOT_AVAILABLE_IN_LOCAL_MODE', 'the workspace default design system needs a multi-user daemon');
      return null;
    }
    const principal = userPrincipalOr403(req, res);
    if (!principal) return null;
    const workspaceId = String(req.params.workspaceId ?? '');
    if (!HUB_WORKSPACE_ID_PATTERN.test(workspaceId)) {
      sendApiError(res, 400, 'VALIDATION_FAILED', 'invalid workspace id');
      return null;
    }
    const ctx = deps.context();
    if (!ctx) {
      sendApiError(res, 503, 'HUB_UNAVAILABLE', 'auth layer not ready', { details: { retryable: true } });
      return null;
    }
    if (!(await requireGitLabScope(req, res))) return null;
    const result = await ctx.hub.workspaceSettings(principal.controlKey, workspaceId);
    if (result.status === 401) onHubUnauthorized(ctx, principal, res, { secure: deps.secure, now });
    if (result.status < 200 || result.status >= 300) {
      const mapped = mapWorkspaceSettingsFailure(result, 'get');
      sendApiError(res, mapped.status, mapped.code, mapped.message, { details: { ...mapped.details } });
      return null;
    }
    const settings = body((result as { body?: unknown }).body) ?? {};
    const personal = settings.source === 'personal';
    const canEdit = personal || settings.canEdit === true;
    return { workspaceId, principal, canEdit, workspaceType: personal ? 'personal' : 'team' };
  };

  const respond = (res: Response, workspaceId: string, canEdit: boolean) => {
    const row = deps.read(workspaceId);
    const payload: WorkspaceDesignSystemDefaultResponse = {
      workspaceId,
      designSystemId: row?.designSystemId ?? null,
      updatedAt: row?.updatedAt ?? null,
      updatedBy: row?.updatedBy ?? null,
      canEdit,
    };
    res.json(payload);
  };

  app.get(WORKSPACE_DESIGN_SYSTEM_DEFAULT_ROUTE, async (req: Request, res: Response) => {
    const who = await authority(req, res);
    if (!who) return;
    respond(res, who.workspaceId, who.canEdit);
  });

  app.put(WORKSPACE_DESIGN_SYSTEM_DEFAULT_ROUTE, async (req: Request, res: Response) => {
    const raw = body(req.body);
    const value = raw?.designSystemId;
    if (!(value === null || (typeof value === 'string' && WORKSPACE_DEFAULT_DESIGN_SYSTEM_ID_PATTERN.test(value)))) {
      return sendApiError(res, 400, 'VALIDATION_FAILED', 'designSystemId must be a design system id or null');
    }
    const who = await authority(req, res);
    if (!who) return;
    if (!who.canEdit) {
      return sendApiError(res, 403, 'WORKSPACE_MANAGE_REQUIRED', 'only a workspace owner or admin can change the default design system');
    }
    if (typeof value === 'string') {
      const directory = await deps.workspaceDirectory(who.principal);
      if (!directory.ok && directory.reason !== 'unauthorized') {
        return sendApiError(res, 503, 'HUB_UNAVAILABLE', 'workspace membership could not be verified', { details: { retryable: true } });
      }
      const membership = directory.ok ? directory.items.find((item) => item.workspaceId === who.workspaceId
        && item.memberStatus === 'active' && item.lifecycleState !== 'deleted') : undefined;
      if (!membership) {
        return sendApiError(res, 403, 'WORKSPACE_ACCESS_DENIED', 'not a member of this workspace');
      }
      // A group's default must be one every member can use: a preset or a team
      // design system of this workspace — never an admin's own draft library.
      const system = (await deps.catalog({
        workspaceId: who.workspaceId,
        workspaceMemberId: membership.workspaceMemberId,
      })).find((candidate) => candidate.id === value);
      if (!system) {
        return sendApiError(res, 404, 'DESIGN_SYSTEM_NOT_FOUND', 'no such design system in this workspace');
      }
      if (!isWorkspaceDefaultDesignSystemCandidate(system, { workspaceId: who.workspaceId, workspaceType: who.workspaceType })) {
        return sendApiError(res, 422, 'DESIGN_SYSTEM_NOT_SHARED', 'a team workspace default must be a preset or one of the team’s design systems');
      }
    }
    deps.write({ workspaceId: who.workspaceId, designSystemId: value as string | null, updatedBy: who.principal.hubUserId, now: now() });
    respond(res, who.workspaceId, true);
  });
}
