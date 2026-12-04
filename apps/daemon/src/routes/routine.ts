import type { Express, Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import type { JsonValue, RoutineOwnerState } from '@open-design/contracts';
import {
  getAnyAutomationTemplate,
  listAllAutomationTemplates,
} from '../automation-templates.js';
import {
  deleteRoutine as dbDeleteRoutine,
  getLatestRoutineRun,
  getProject,
  getRoutine,
  getRoutineRun,
  getWorkspaceProjectByProjectId,
  insertRoutine,
  listRoutineRuns,
  listRoutines,
  setRoutineOwner,
  clearRoutineLastSkip,
  updateRoutine,
} from '../db.js';
import { ingestAutomationSource } from '../automation-ingestions.js';
import { sendApiError } from '../http/api-errors.js';
import { AgentNotConnectedError } from '../services/agent-access.js';
import { requestPrincipal, type HubUserSummary, type RunActor } from '../auth/principal.js';
import { USER_PRINCIPAL_REQUIRED_MESSAGE } from '../auth/hub-target.js';
import type { RoutineOwnerActorResolver } from '../services/routine-owner-actor.js';
import {
  validateSchedule as validateRoutineSchedule,
  validateTarget as validateRoutineTarget,
  type RoutineOwnerSnapshot,
  type RoutineService,
} from '../routines.js';
import {
  AutomationWorkspaceScopeError,
  normalizePersistedAutomationWorkspaceScope,
} from '../automations/workspace-scope.js';
import type { PathDeps, RouteDeps } from '../server-context.js';

/**
 * F13b — owner-binding deps. All optional so a single-user daemon (and the
 * existing local test harness) registers the routes byte-identically: with
 * `multiUser` unset every owner check is a no-op, `ownerState` is
 * `'not_applicable'` and `/claim` answers 409.
 */
export interface RoutineOwnerRouteDeps {
  multiUser: boolean;
  /** `server.ts` `runActorForRequest`: requester's actor (null for service / bearer-only / local not logged in). */
  runActorForRequest: (req: Request) => RunActor | null;
  /** `services/routine-owner-actor.ts` resolver; null on a local daemon. */
  resolveOwnerActor: RoutineOwnerActorResolver | null;
  /** Read-time existence query (`SessionStore.hasLiveSessionForUser`); null local. */
  hasLiveSessionForUser: ((hubUserId: string) => boolean) | null;
  /** `OD_ADMIN_USERS` membership. */
  isAdminUser: (hubUserId: string) => boolean;
}

export interface RegisterRoutineRoutesDeps extends RouteDeps<'db' | 'routines'> {
  paths: Pick<PathDeps, 'RUNTIME_DATA_DIR'>;
  owner?: Partial<RoutineOwnerRouteDeps>;
  /** Existing verified request / Run tool owner HOME for personal outputs. */
  automationDataDirForRequest?: (req: unknown) => string | null;
}

const LOCAL_OWNER_DEPS: RoutineOwnerRouteDeps = {
  multiUser: false,
  runActorForRequest: () => null,
  resolveOwnerActor: null,
  hasLiveSessionForUser: null,
  isAdminUser: () => false,
};

type OwnerErrorCode = 'ROUTINE_NO_OWNER' | 'ROUTINE_NOT_OWNER' | 'ROUTINE_OWNER_SIGNED_OUT' | 'USER_PRINCIPAL_REQUIRED' | 'NOT_AVAILABLE_IN_LOCAL_MODE' | 'VALIDATION_FAILED';

/** F13b §4 — an owner-table refusal, carried to `sendApiError` with routine details. */
export class RoutineOwnerError extends Error {
  constructor(
    readonly status: 400 | 403 | 409,
    readonly code: OwnerErrorCode,
    message: string,
    readonly details: { routineId?: string; ownerHubUserId?: string | null } = {},
  ) {
    super(message);
    this.name = 'RoutineOwnerError';
  }
}

export function routineOwnerFromRow(row: any): RoutineOwnerSnapshot | null {
  if (typeof row?.ownerHubUserId !== 'string' || !row.ownerHubUserId) return null;
  let user: HubUserSummary | null = null;
  if (typeof row.ownerUserJson === 'string' && row.ownerUserJson) {
    try {
      const parsed = JSON.parse(row.ownerUserJson);
      if (parsed && typeof parsed === 'object' && typeof parsed.id === 'string') user = parsed as HubUserSummary;
    } catch {
      user = null;
    }
  }
  return {
    hubUserId: row.ownerHubUserId,
    user,
    claimedAt: typeof row.ownerClaimedAt === 'number' ? row.ownerClaimedAt : null,
  };
}

function routineLastSkipFromRow(row: any) {
  if (typeof row?.lastSkipAt !== 'number' || typeof row.lastSkipReason !== 'string') return null;
  return {
    at: row.lastSkipAt,
    slotAt: typeof row.lastSkipSlotAt === 'number' ? row.lastSkipSlotAt : row.lastSkipAt,
    reason: row.lastSkipReason as 'no_owner' | 'owner_signed_out',
  };
}

/** Read-time owner state; `ctx` absent (local harness / scheduler list) → `'not_applicable'`. */
export function routineOwnerState(
  owner: RoutineOwnerSnapshot | null,
  ctx: { multiUser: boolean; hasLiveSessionForUser: ((hubUserId: string) => boolean) | null } | undefined,
): RoutineOwnerState {
  if (!ctx?.multiUser) return 'not_applicable';
  if (!owner) return 'absent';
  return ctx.hasLiveSessionForUser?.(owner.hubUserId) ? 'present' : 'signed_out';
}

export type RoutineRoutesService = Pick<
  RoutineService,
  'nextRunAt' | 'rescheduleOne' | 'runNow' | 'unschedule'
>;

function cleanStringList(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`${field} must be an array`);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') throw new Error(`${field} must contain strings`);
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function normalizeRoutineContext(value: unknown) {
  if (value === undefined || value === null) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('context must be an object');
  }
  const input = value as Record<string, unknown>;
  const hasWorkspaceScope = Object.hasOwn(input, 'workspaceScope');
  const workspaceScope = hasWorkspaceScope
    ? normalizePersistedAutomationWorkspaceScope(input.workspaceScope)
    : null;
  if (hasWorkspaceScope && input.workspaceScope !== null && !workspaceScope) {
    throw new Error(
      'context.workspaceScope must contain workspaceId and workspaceMemberId',
    );
  }
  const context = {
    skillIds: cleanStringList(input.skillIds, 'context.skillIds'),
    pluginIds: cleanStringList(input.pluginIds, 'context.pluginIds'),
    ...(hasWorkspaceScope
      ? { workspaceScope }
      : {}),
  };
  return Object.fromEntries(
    Object.entries(context).filter(([key, value]) =>
      key === 'workspaceScope' ? value !== null : Array.isArray(value) && value.length > 0,
    ),
  );
}

function parseStoredRoutineContext(row: any) {
  if (!row.contextJson) return {};
  try {
    return normalizeRoutineContext(JSON.parse(row.contextJson));
  } catch {
    return {};
  }
}

export function routineDbRowToContract(
  row: any,
  latestRun: any,
  ctx?: { multiUser: boolean; hasLiveSessionForUser: ((hubUserId: string) => boolean) | null },
) {
  let schedule: any;
  if (row.scheduleJson) {
    try {
      schedule = JSON.parse(row.scheduleJson);
    } catch {
      schedule = null;
    }
  }
  if (!schedule) {
    schedule = {
      kind: row.scheduleKind || 'daily',
      time: row.scheduleValue || '09:00',
      timezone: 'UTC',
    };
  }
  const target = row.projectMode === 'reuse' && row.projectId
    ? { mode: 'reuse', projectId: row.projectId }
    : { mode: 'create_each_run' };
  const lastRun = latestRun
    ? {
        runId: latestRun.id,
        status: latestRun.status,
        trigger: latestRun.trigger,
        startedAt: latestRun.startedAt,
        ...(latestRun.completedAt == null ? {} : { completedAt: latestRun.completedAt }),
        projectId: latestRun.projectId,
        conversationId: latestRun.conversationId,
        agentRunId: latestRun.agentRunId,
        ...(latestRun.summary ? { summary: latestRun.summary } : {}),
        ...(latestRun.error ? { error: latestRun.error } : {}),
        ...(latestRun.errorCode ? { errorCode: latestRun.errorCode } : {}),
        ...(latestRun.actorUserId ? { actorUserId: latestRun.actorUserId } : {}),
      }
    : null;
  const owner = routineOwnerFromRow(row);
  return {
    id: row.id,
    name: row.name,
    prompt: row.prompt,
    schedule,
    target,
    skillId: row.skillId ?? null,
    agentId: row.agentId ?? null,
    context: parseStoredRoutineContext(row),
    enabled: row.enabled === true || row.enabled === 1,
    nextRunAt: null as number | null,
    lastRun,
    owner,
    ownerState: routineOwnerState(owner, ctx),
    lastSkip: routineLastSkipFromRow(row),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function registerRoutineRoutes(app: Express, ctx: RegisterRoutineRoutesDeps) {
  const { db } = ctx;
  const { routineService } = ctx.routines;
  const ownerDeps: RoutineOwnerRouteDeps = { ...LOCAL_OWNER_DEPS, ...(ctx.owner ?? {}) };
  const { multiUser } = ownerDeps;
  const readCtx = { multiUser, hasLiveSessionForUser: ownerDeps.hasLiveSessionForUser };

  // ---- F13b owner authorization (multi-user only; §4 table) ----

  /** The request's hub user, or throws USER_PRINCIPAL_REQUIRED for service / local principals. */
  function requireUserPrincipal(req: Request, routineId?: string) {
    const principal = requestPrincipal(req);
    if (principal.kind !== 'user') {
      throw new RoutineOwnerError(403, 'USER_PRINCIPAL_REQUIRED', USER_PRINCIPAL_REQUIRED_MESSAGE, routineId ? { routineId } : {});
    }
    return principal;
  }

  /** Owner-only mutations (PATCH / run / crystallize). */
  function authorizeRoutineOwnerMutation(req: Request, row: any) {
    if (!multiUser) return;
    const principal = requireUserPrincipal(req, row.id);
    const owner = routineOwnerFromRow(row);
    if (!owner) {
      throw new RoutineOwnerError(409, 'ROUTINE_NO_OWNER', 'this automation has no owner; claim it first', {
        routineId: row.id,
        ownerHubUserId: null,
      });
    }
    if (owner.hubUserId !== principal.hubUserId) {
      throw new RoutineOwnerError(403, 'ROUTINE_NOT_OWNER', 'only the owner can edit or run this automation', {
        routineId: row.id,
        ownerHubUserId: owner.hubUserId,
      });
    }
  }

  /** DELETE: owner or admin; legacy rows only admins. */
  function authorizeRoutineDelete(req: Request, row: any) {
    if (!multiUser) return;
    const principal = requireUserPrincipal(req, row.id);
    const owner = routineOwnerFromRow(row);
    const admin = ownerDeps.isAdminUser(principal.hubUserId);
    if (!owner) {
      if (admin) return;
      throw new RoutineOwnerError(409, 'ROUTINE_NO_OWNER', 'this automation has no owner; claim it first', {
        routineId: row.id,
        ownerHubUserId: null,
      });
    }
    if (owner.hubUserId === principal.hubUserId || admin) return;
    throw new RoutineOwnerError(403, 'ROUTINE_NOT_OWNER', 'only the owner or an admin can delete this automation', {
      routineId: row.id,
      ownerHubUserId: owner.hubUserId,
    });
  }

  function rejectBodyOwner(body: any) {
    if (body && typeof body === 'object' && Object.hasOwn(body, 'owner')) {
      throw new RoutineOwnerError(400, 'VALIDATION_FAILED', 'owner is not a request field; use POST /api/routines/:id/claim');
    }
  }

  function sendOwnerError(res: Response, err: RoutineOwnerError) {
    return sendApiError(res, err.status, err.code, err.message, { details: { ...err.details } });
  }

  function authorizeRoutineWorkspaceContext(
    req: any,
    context: ReturnType<typeof normalizeRoutineContext>,
    targetMode: 'create_each_run' | 'reuse',
    verifyExplicitScope = true,
  ) {
    if (targetMode === 'reuse') {
      const { workspaceScope: _ignoredWorkspaceScope, ...projectBoundContext } = context;
      return projectBoundContext;
    }
    const scope = normalizePersistedAutomationWorkspaceScope(context.workspaceScope);
    if (!scope) return context;
    if (!verifyExplicitScope) return { ...context, workspaceScope: scope };
    const claimedWorkspaceId = String(req.get?.('x-od-workspace-id') ?? '').trim();
    const claimedMemberId = String(req.get?.('x-od-workspace-member-id') ?? '').trim();
    if (
      claimedWorkspaceId !== scope.workspaceId
      || claimedMemberId !== scope.workspaceMemberId
    ) {
      throw new Error('routine Workspace scope must match the explicit request identity');
    }
    return { ...context, workspaceScope: scope };
  }

  function claimedWorkspaceScope(req: any) {
    const workspaceId = String(req.get?.('x-od-workspace-id') ?? '').trim();
    const workspaceMemberId = String(
      req.get?.('x-od-workspace-member-id') ?? '',
    ).trim();
    if (!workspaceId && !workspaceMemberId) return null;
    if (!workspaceId || !workspaceMemberId) {
      throw new Error('both Workspace and member identity headers are required');
    }
    return { workspaceId, workspaceMemberId };
  }

  function persistedRoutineWorkspaceId(row: any): string | null {
    if (row.projectMode === 'reuse' && row.projectId) {
      return getWorkspaceProjectByProjectId(db, row.projectId)?.workspaceId ?? null;
    }
    return normalizePersistedAutomationWorkspaceScope(
      parseStoredRoutineContext(row).workspaceScope,
    )?.workspaceId ?? null;
  }

  function authorizeRoutineRecord(req: any, row: any) {
    const claimed = claimedWorkspaceScope(req);
    if (row.projectMode === 'reuse' && row.projectId) {
      const binding = getWorkspaceProjectByProjectId(db, row.projectId);
      if (!binding?.workspaceId) return null;
      if (!claimed || claimed.workspaceId !== binding.workspaceId) {
        throw new AutomationWorkspaceScopeError(
          'WORKSPACE_ACCESS_DENIED',
          'the routine belongs to a different Workspace',
          false,
        );
      }
      if (
        binding.createdByWorkspaceMemberId
        && binding.createdByWorkspaceMemberId !== claimed.workspaceMemberId
      ) {
        throw new AutomationWorkspaceScopeError(
          'WORKSPACE_ACCESS_DENIED',
          'the routine belongs to a different Workspace member',
          false,
        );
      }
      return {
        workspaceId: binding.workspaceId,
        workspaceMemberId: claimed.workspaceMemberId,
      };
    }

    const persisted = normalizePersistedAutomationWorkspaceScope(
      parseStoredRoutineContext(row).workspaceScope,
    );
    if (!persisted) return null;
    if (
      !claimed
      || claimed.workspaceId !== persisted.workspaceId
      || claimed.workspaceMemberId !== persisted.workspaceMemberId
    ) {
      throw new AutomationWorkspaceScopeError(
        'WORKSPACE_ACCESS_DENIED',
        'the routine belongs to a different Workspace',
        false,
      );
    }
    return persisted;
  }

  function exposeRoutineWorkspaceScope(
    routine: ReturnType<typeof routineDbRowToContract>,
    scope: { workspaceId: string; workspaceMemberId: string } | null,
  ) {
    if (!scope) return routine;
    return {
      ...routine,
      context: {
        ...routine.context,
        workspaceScope: scope,
      },
    };
  }

  function sendRoutineError(res: any, err: any, fallbackStatus: number) {
    if (err instanceof RoutineOwnerError) return sendOwnerError(res, err);
    // "Run now" is user-requested: the requester's agent gate (424) applies.
    if (err instanceof AgentNotConnectedError) return sendApiError(res, err.status, err.code, err.message, { details: JSON.parse(JSON.stringify(err.details)) as JsonValue });
    const status = err instanceof AutomationWorkspaceScopeError
      ? 403
      : fallbackStatus;
    return res.status(status).json({
      error: String(err?.message ?? err),
      ...(err instanceof AutomationWorkspaceScopeError
        ? { code: err.code, ...(err.retryable ? { retryable: true } : {}) }
        : {}),
    });
  }

  function automationDataDir(req: Request, res: Response): string | undefined {
    try {
      const dataDir = multiUser ? ctx.automationDataDirForRequest?.(req) : ctx.paths.RUNTIME_DATA_DIR;
      if (dataDir) return dataDir;
    } catch { /* An unavailable owner must not read global personal outputs. */ }
    res.status(403).json({ error: 'automation_owner_required' });
    return undefined;
  }
  function stillOwnsAutomationScope(req: Request, res: Response, dataDir: string): boolean {
    const current = automationDataDir(req, res);
    if (!current) return false;
    if (current === dataDir) return true;
    res.status(403).json({ error: 'automation_owner_required' });
    return false;
  }

  app.get('/api/automation-templates', async (req, res) => {
    const dataDir = automationDataDir(req, res);
    if (!dataDir) return;
    try {
      const templates = await listAllAutomationTemplates(dataDir);
      if (stillOwnsAutomationScope(req, res, dataDir)) res.json({ templates });
    } catch (err: any) {
      if (!stillOwnsAutomationScope(req, res, dataDir)) return;
      res.status(500).json({ error: String(err?.message ?? err) });
    }
  });

  app.get('/api/automation-templates/:id', async (req, res) => {
    const dataDir = automationDataDir(req, res);
    if (!dataDir) return;
    try {
      const template = await getAnyAutomationTemplate(
        dataDir,
        req.params.id,
      );
      if (!stillOwnsAutomationScope(req, res, dataDir)) return;
      if (!template) return res.status(404).json({ error: 'automation template not found' });
      res.json({ template });
    } catch (err: any) {
      if (!stillOwnsAutomationScope(req, res, dataDir)) return;
      res.status(500).json({ error: String(err?.message ?? err) });
    }
  });

  function scheduleToDbCols(schedule: any) {
    const json = JSON.stringify(schedule);
    let value = '';
    if (schedule.kind === 'hourly') value = String(schedule.minute);
    else if (schedule.kind === 'weekly') value = `${schedule.weekday}:${schedule.time}`;
    else value = schedule.time;
    return { scheduleKind: schedule.kind, scheduleValue: value, scheduleJson: json };
  }

  function routineFromDb(id: string) {
    const row = getRoutine(db, id);
    if (!row) return null;
    const latest = getLatestRoutineRun(db, id);
    const contract = routineDbRowToContract(row, latest, readCtx);
    const nextDate = routineService?.nextRunAt(id) ?? null;
    contract.nextRunAt = nextDate ? nextDate.getTime() : null;
    return contract;
  }

  function validateRoutineInput(body: any, partial: boolean) {
    if (!body || typeof body !== 'object') throw new Error('Request body must be an object');
    if (!partial || body.name !== undefined) {
      if (typeof body.name !== 'string' || !body.name.trim()) throw new Error('name is required');
    }
    if (!partial || body.prompt !== undefined) {
      if (typeof body.prompt !== 'string' || !body.prompt.trim()) throw new Error('prompt is required');
    }
    if (!partial || body.schedule !== undefined) validateRoutineSchedule(body.schedule);
    if (!partial || body.target !== undefined) {
      validateRoutineTarget(body.target);
      if (body.target.mode === 'reuse') {
        const project = getProject(db, body.target.projectId);
        if (!project) throw new Error(`target project ${body.target.projectId} not found`);
      }
    }
    if (!partial || body.context !== undefined) normalizeRoutineContext(body.context);
  }

  app.get('/api/routines', async (req, res) => {
    try {
      const claimed = claimedWorkspaceScope(req);
      const routines = listRoutines(db).flatMap((row) => {
        const persistedWorkspaceId = persistedRoutineWorkspaceId(row);
        const persistedScope = row.projectMode === 'reuse'
          ? null
          : normalizePersistedAutomationWorkspaceScope(
              parseStoredRoutineContext(row).workspaceScope,
            );
        if (persistedWorkspaceId && persistedWorkspaceId !== claimed?.workspaceId) {
          return [];
        }
        if (
          persistedScope
          && persistedScope.workspaceMemberId !== claimed?.workspaceMemberId
        ) {
          return [];
        }
        const latest = getLatestRoutineRun(db, row.id);
        const contract = routineDbRowToContract(row, latest, readCtx);
        const nextDate = routineService?.nextRunAt(row.id) ?? null;
        contract.nextRunAt = nextDate ? nextDate.getTime() : null;
        return [
          exposeRoutineWorkspaceScope(
            contract,
            persistedWorkspaceId
              ? persistedScope ?? claimed
              : null,
          ),
        ];
      });
      res.json({ routines });
    } catch (err: any) {
      sendRoutineError(res, err, 400);
    }
  });

  app.post('/api/routines', async (req, res) => {
    try {
      const body = req.body || {};
      rejectBodyOwner(body);
      // F13b I2: the creator is the owner; only a user principal may create
      // in multi-user (a routine must have someone's keys to spend).
      const creator = multiUser ? requireUserPrincipal(req) : null;
      validateRoutineInput(body, false);
      const id = `routine-${randomUUID()}`;
      const now = Date.now();
      const scheduleCols = scheduleToDbCols(body.schedule);
      const context = await authorizeRoutineWorkspaceContext(
        req,
        normalizeRoutineContext(body.context),
        body.target.mode,
      );
      const createdScope = body.target.mode === 'reuse'
        ? await authorizeRoutineRecord(req, {
            projectMode: 'reuse',
            projectId: body.target.projectId,
            contextJson: '{}',
          })
        : normalizePersistedAutomationWorkspaceScope(context.workspaceScope);
      insertRoutine(db, {
        id,
        name: body.name.trim(),
        prompt: body.prompt,
        ...scheduleCols,
        projectMode: body.target.mode,
        projectId: body.target.mode === 'reuse' ? body.target.projectId : null,
        skillId: body.skillId ?? null,
        agentId: body.agentId ?? null,
        contextJson: JSON.stringify(context),
        enabled: body.enabled !== false,
        createdAt: now,
        updatedAt: now,
        ...(creator
          ? {
              ownerHubUserId: creator.hubUserId,
              ownerUserJson: JSON.stringify(creator.user),
              ownerClaimedAt: now,
            }
          : {}),
      });
      routineService?.rescheduleOne(id);
      const routine = routineFromDb(id);
      res.status(201).json({
        routine: exposeRoutineWorkspaceScope(routine!, createdScope),
      });
    } catch (err: any) {
      if (err instanceof RoutineOwnerError) return sendOwnerError(res, err);
      const status = err instanceof AutomationWorkspaceScopeError
        ? 403
        : 400;
      res.status(status).json({
        error: String(err?.message ?? err),
        ...(err instanceof AutomationWorkspaceScopeError
          ? { code: err.code, ...(err.retryable ? { retryable: true } : {}) }
          : {}),
      });
    }
  });

  app.get('/api/routines/:id', async (req, res) => {
    try {
      const row = getRoutine(db, req.params.id);
      if (!row) return res.status(404).json({ error: 'routine not found' });
      const scope = await authorizeRoutineRecord(req, row);
      res.json({
        routine: exposeRoutineWorkspaceScope(routineFromDb(req.params.id)!, scope),
      });
    } catch (err: any) {
      sendRoutineError(res, err, 400);
    }
  });

  app.patch('/api/routines/:id', async (req, res) => {
    try {
      const existing = getRoutine(db, req.params.id);
      if (!existing) return res.status(404).json({ error: 'routine not found' });
      const existingScope = await authorizeRoutineRecord(req, existing);
      authorizeRoutineOwnerMutation(req, existing);
      let resultingScope = existingScope;
      const body = req.body || {};
      rejectBodyOwner(body);
      validateRoutineInput(body, true);
      const patch: any = {};
      if (body.name !== undefined) patch.name = body.name.trim();
      if (body.prompt !== undefined) patch.prompt = body.prompt;
      if (body.schedule !== undefined) Object.assign(patch, scheduleToDbCols(body.schedule));
      if (body.target !== undefined) {
        patch.projectMode = body.target.mode;
        patch.projectId = body.target.mode === 'reuse' ? body.target.projectId : null;
      }
      if (body.skillId !== undefined) patch.skillId = body.skillId ?? null;
      if (body.agentId !== undefined) patch.agentId = body.agentId ?? null;
      if (body.context !== undefined || body.target !== undefined) {
        const effectiveTargetMode = body.target?.mode ?? existing.projectMode;
        const storedContext = parseStoredRoutineContext(existing);
        let context = body.context !== undefined
          ? normalizeRoutineContext(body.context)
          : storedContext;
        const requestHasWorkspaceScope = Boolean(
          body.context
          && typeof body.context === 'object'
          && !Array.isArray(body.context)
          && Object.hasOwn(body.context, 'workspaceScope'),
        );
        if (
          effectiveTargetMode === 'create_each_run'
          && !requestHasWorkspaceScope
          && (storedContext.workspaceScope || existingScope)
        ) {
          context = {
            ...context,
            workspaceScope: storedContext.workspaceScope ?? existingScope,
          };
        }
        const authorizedContext = await authorizeRoutineWorkspaceContext(
          req,
          context,
          effectiveTargetMode,
          requestHasWorkspaceScope,
        );
        patch.contextJson = JSON.stringify(authorizedContext);
        resultingScope = effectiveTargetMode === 'create_each_run'
          ? normalizePersistedAutomationWorkspaceScope(
              authorizedContext.workspaceScope,
            )
          : await authorizeRoutineRecord(req, {
              ...existing,
              projectMode: 'reuse',
              projectId: body.target?.projectId ?? existing.projectId,
              contextJson: JSON.stringify(authorizedContext),
            });
      }
      if (body.enabled !== undefined) patch.enabled = Boolean(body.enabled);
      updateRoutine(db, req.params.id, patch);
      routineService?.rescheduleOne(req.params.id);
      res.json({
        routine: exposeRoutineWorkspaceScope(
          routineFromDb(req.params.id)!,
          resultingScope,
        ),
      });
    } catch (err: any) {
      sendRoutineError(res, err, 400);
    }
  });

  app.delete('/api/routines/:id', async (req, res) => {
    try {
      const existing = getRoutine(db, req.params.id);
      if (!existing) return res.status(404).json({ error: 'routine not found' });
      await authorizeRoutineRecord(req, existing);
      authorizeRoutineDelete(req, existing);
      routineService?.unschedule(req.params.id);
      dbDeleteRoutine(db, req.params.id);
      res.status(204).end();
    } catch (err: any) {
      sendRoutineError(res, err, 400);
    }
  });

  app.post('/api/routines/:id/run', async (req, res) => {
    try {
      const existing = getRoutine(db, req.params.id);
      if (!existing) return res.status(404).json({ error: 'routine not found' });
      // Execution is not a local membership decision. The routine/project
      // already persists its exact Workspace address; start the run
      // with that address and let the authenticated provider make the
      // final membership and permission decision. Re-reading the
      // daemon directory here made a transient outage either block the run or
      // tempt callers to drop Team scope and charge Personal instead.
      authorizeRoutineOwnerMutation(req, existing);
      // F13b §3.4 / I3: "Run now" runs as the requester. A bearer-only owner
      // (no runtime key on the request) falls back to their OWN most recent
      // browser session — never anyone else's. Both fail before any
      // project/conversation exists. Local mode uses its unauthenticated local actor.
      let actor = ownerDeps.runActorForRequest(req);
      if (multiUser && !actor) {
        const resolved = ownerDeps.resolveOwnerActor?.(routineOwnerFromRow(existing)) ?? null;
        if (!resolved?.ok) {
          throw new RoutineOwnerError(
            409,
            'ROUTINE_OWNER_SIGNED_OUT',
            'sign in once through the browser so this automation has a session key to run with',
            { routineId: existing.id, ownerHubUserId: existing.ownerHubUserId ?? null },
          );
        }
        actor = resolved.actor;
      }
      const start = await routineService.runNow(req.params.id, { actor });
      res.status(202).json({
        routine: routineFromDb(req.params.id),
        run: getLatestRoutineRun(db, req.params.id),
        projectId: start.projectId,
        conversationId: start.conversationId,
        agentRunId: start.agentRunId,
      });
    } catch (err: any) {
      sendRoutineError(res, err, 500);
    }
  });

  app.get('/api/routines/:id/runs', async (req, res) => {
    try {
      const existing = getRoutine(db, req.params.id);
      if (!existing) return res.status(404).json({ error: 'routine not found' });
      await authorizeRoutineRecord(req, existing);
      const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
      res.json({ runs: listRoutineRuns(db, req.params.id, limit) });
    } catch (err: any) {
      sendRoutineError(res, err, 400);
    }
  });

  app.post('/api/routines/:id/runs/:runId/crystallize', async (req, res) => {
    const dataDir = automationDataDir(req, res);
    if (!dataDir) return;
    try {
      const routine = getRoutine(db, req.params.id);
      if (!routine) return res.status(404).json({ error: 'routine not found' });
      await authorizeRoutineRecord(req, routine);
      if (!stillOwnsAutomationScope(req, res, dataDir)) return;
      authorizeRoutineOwnerMutation(req, routine);
      const run = getRoutineRun(db, req.params.runId);
      if (!run || run.routineId !== req.params.id) {
        return res.status(404).json({ error: 'routine run not found' });
      }
      if (run.status !== 'succeeded') {
        return res.status(400).json({ error: 'only succeeded routine runs can be crystallized' });
      }
      const bodyMarkdown = [
        `# ${routine.name} reusable workflow`,
        '',
        `Routine id: ${routine.id}`,
        `Routine run: ${run.id}`,
        `Project id: ${run.projectId}`,
        `Conversation id: ${run.conversationId}`,
        `Agent run id: ${run.agentRunId}`,
        '',
        '## Original Automation Prompt',
        '',
        routine.prompt,
        '',
        '## Run Summary',
        '',
        run.summary || 'No run summary was recorded; crystallize from the automation prompt and run metadata.',
      ].join('\n');
      const result = await ingestAutomationSource(dataDir, {
        templateId: 'crystallize-run-into-skill',
        sourceKind: 'chat',
        sourceRef: `routine-run:${run.id}`,
        title: `${routine.name} run`,
        bodyMarkdown,
        projectId: run.projectId,
        conversationId: run.conversationId,
        tokenCompression: 'balanced',
        metadata: {
          routineId: routine.id,
          routineRunId: run.id,
          agentRunId: run.agentRunId,
        },
      });
      if (stillOwnsAutomationScope(req, res, dataDir)) res.json({ ...result, routineId: routine.id, runId: run.id });
    } catch (err: any) {
      if (!stillOwnsAutomationScope(req, res, dataDir)) return;
      sendRoutineError(res, err, 400);
    }
  });

  // F13b I2 — the ONLY owner mutation. Always writes req.principal (takeover =
  // "it now spends MY keys"); idempotent; clears skip state; reschedules.
  app.post('/api/routines/:id/claim', async (req, res) => {
    try {
      const existing = getRoutine(db, req.params.id);
      if (!existing) return res.status(404).json({ error: 'routine not found' });
      if (!multiUser) {
        return sendApiError(res, 409, 'NOT_AVAILABLE_IN_LOCAL_MODE', 'a single-user daemon has no automation owners', {
          details: { routineId: existing.id },
        });
      }
      await authorizeRoutineRecord(req, existing);
      const principal = requireUserPrincipal(req, existing.id);
      const from = existing.ownerHubUserId ?? null;
      const now = Date.now();
      setRoutineOwner(db, existing.id, {
        hubUserId: principal.hubUserId,
        userJson: JSON.stringify(principal.user),
        claimedAt: now,
      });
      clearRoutineLastSkip(db, existing.id);
      routineService?.rescheduleOne(existing.id);
      console.info(`[routines] routine_claimed ${JSON.stringify({
        routineId: existing.id,
        from,
        to: principal.hubUserId,
        via: principal.source.via,
      })}`);
      const routine = routineFromDb(existing.id)!;
      const warnings = routine.ownerState === 'signed_out' ? ['owner_has_no_browser_session' as const] : [];
      res.json({
        routine,
        ...(warnings.length ? { warnings } : {}),
      });
    } catch (err: any) {
      sendRoutineError(res, err, 400);
    }
  });
}
