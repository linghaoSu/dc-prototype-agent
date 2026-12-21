/**
 * Feishu Step 5 — Access gate & requirement reference/drift service
 * (`specs/current/feishu-requirements.md` §3, §4, §7 Step 5).
 *
 * Keeps read-only requirement operations (list, status, frozen git versions,
 * local page refs) available without a Feishu link, while gating write/confirm/
 * comment/generate behind 409 `FEISHU_NOT_LINKED` / `FEISHU_NEEDS_AUTH` with
 * `{ reason, missingScopes }` details.
 */
import type { Request, Response } from 'express';
import {
  FEISHU_REQUIRED_SCOPES,
  REQUIREMENTS_MAIN_ID,
  computeAffectedPagesForFeishuDrift,
  evaluateFeishuGateStatus,
  extractPageFeishuRefEntry,
  isFeishuGateOperation,
  isValidRequirementId,
  pickFeishuLinkStatus,
  readFeishuRequirementBinding,
  requirementsDirPath,
  requirementsDraftPath,
  requirementsMetaPath,
  type ApiErrorCode,
  type FeishuDriftPageInput,
  type FeishuGateOperation,
  type FeishuGateStatus,
  type FeishuLinkStatus,
  type FeishuPageRefEntry,
  type FeishuRequirementDriftResponse,
  type FeishuRequirementRefsResponse,
  type RequirementsErrorCode,
} from '@open-design/contracts';

import type { HubClient, HubHttpResult } from '../auth/hub-client.js';
import { USER_PRINCIPAL_REQUIRED_MESSAGE, type HubTarget, type HubTargetOutcome } from '../auth/hub-target.js';
import { requestPrincipal, type Principal, type RunActor } from '../auth/principal.js';
import { sendApiError } from '../http/api-errors.js';
import { listFiles, readProjectFile } from '../projects.js';
import { mapHubFailure } from '../routes/user-settings.js';

export type FeishuRequiredScopesInput =
  | FeishuGateOperation
  | readonly string[]
  | { operation?: FeishuGateOperation; requiredScopes?: readonly string[] };

export type FeishuGateFetchResult =
  | { ok: true; status: FeishuLinkStatus }
  | { ok: false; status: number; code: ApiErrorCode; message: string; retryable?: boolean };

export interface FeishuGateContext {
  multiUser: boolean;
  /** Pre-resolved link status (primarily for unit tests or callers with a cached snapshot). */
  status?: FeishuLinkStatus | null;
  /** Hub client for querying `/me/feishu` when `status` is not pre-supplied. */
  hub?: HubClient | null;
  /** Request-level hub target resolver (preferred in Express route handlers). */
  hubTargetFor?: (req: Request) => HubTargetOutcome;
  /** Clears cookie on a hub 401 when the request used cookie auth. */
  clearSessionCookie?: (res: Response) => void;
  /** Optional custom status fetcher (overrides `hub.feishu`). */
  fetchStatus?: (principal: Principal | null) => Promise<FeishuGateFetchResult>;
}

export type FeishuAccessCheckResult =
  | {
      allowed: true;
      operation: FeishuGateOperation;
      status?: FeishuLinkStatus;
    }
  | {
      allowed: false;
      httpStatus: number;
      code: ApiErrorCode;
      message: string;
      reason: string | null;
      missingScopes: string[];
      operation: FeishuGateOperation;
      retryable?: boolean;
    };

function normalizeRequiredScopes(input: FeishuRequiredScopesInput): {
  operation: FeishuGateOperation;
  requiredScopes: readonly string[];
} {
  if (typeof input === 'string') {
    const op = isFeishuGateOperation(input) ? input : 'write';
    return { operation: op, requiredScopes: FEISHU_REQUIRED_SCOPES[op] };
  }
  if (Array.isArray(input)) {
    const scopes = [...new Set(input.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).map((s) => s.trim()))];
    return { operation: scopes.length === 0 ? 'read' : 'write', requiredScopes: scopes };
  }
  const obj = input as { operation?: FeishuGateOperation; requiredScopes?: readonly string[] };
  const op = obj.operation && isFeishuGateOperation(obj.operation) ? obj.operation : 'write';
  const scopes = obj.requiredScopes !== undefined
    ? [...new Set(obj.requiredScopes.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).map((s) => s.trim()))]
    : FEISHU_REQUIRED_SCOPES[op];
  return { operation: op, requiredScopes: scopes };
}

function gateFailureFromStatus(
  evaluated: FeishuGateStatus,
  operation: FeishuGateOperation,
  requiredScopes: readonly string[],
): FeishuAccessCheckResult {
  if (evaluated.allowed) {
    return { allowed: true, operation };
  }
  const code = evaluated.code ?? 'FEISHU_NEEDS_AUTH';
  const reason = evaluated.reason ?? null;
  const missingScopes = evaluated.missingScopes ?? [...requiredScopes];
  if (code === 'FEISHU_NOT_CONFIGURED') {
    return {
      allowed: false,
      httpStatus: 404,
      code,
      message: 'this hub has no Feishu integration',
      reason,
      missingScopes,
      operation,
    };
  }
  if (code === 'FEISHU_NOT_LINKED') {
    return {
      allowed: false,
      httpStatus: 409,
      code,
      message: 'Feishu account is not linked',
      reason: reason ?? 'not_linked',
      missingScopes,
      operation,
    };
  }
  return {
    allowed: false,
    httpStatus: 409,
    code: 'FEISHU_NEEDS_AUTH',
    message: 'Feishu document access requires authorization',
    reason: reason ?? 'needs_auth',
    missingScopes,
    operation,
  };
}

async function fetchStatusFromHubTarget(
  target: HubTarget,
  viaCookie: boolean,
  clearSessionCookie: ((res: Response) => void) | undefined,
  res?: Response,
): Promise<FeishuGateFetchResult> {
  if (!target.hub.feishu) {
    return { ok: false, status: 404, code: 'FEISHU_NOT_CONFIGURED', message: 'this hub has no Feishu integration' };
  }
  const result: HubHttpResult = await target.hub.feishu(target.controlKey, { method: 'GET', path: '' });
  if (result.status === 401) {
    target.onUnauthorized();
    if (viaCookie && res && clearSessionCookie) clearSessionCookie(res);
  }
  if (result.status >= 200 && result.status < 300) {
    const body = result.status === 0 ? null : (result as { body: unknown }).body;
    return { ok: true, status: pickFeishuLinkStatus(body) };
  }
  const mapped = mapHubFailure(result, 'multi-user');
  return {
    ok: false,
    status: mapped.status,
    code: mapped.code,
    message: mapped.message,
    ...(mapped.details.retryable ? { retryable: true } : {}),
  };
}

/**
 * Checks whether `principal` satisfies `requiredScopes` for a Feishu operation.
 * Read-only access (`'read'` or `[]`) is always permitted without a Feishu link.
 */
export async function checkFeishuAccess(
  ctx: FeishuGateContext,
  principal: Principal | null,
  requiredScopesOrOp: FeishuRequiredScopesInput = 'write',
): Promise<FeishuAccessCheckResult> {
  const { operation, requiredScopes } = normalizeRequiredScopes(requiredScopesOrOp);

  // Preserve read-only access (requirement list, status, frozen git versions) without a link.
  if (operation === 'read' || requiredScopes.length === 0) {
    return { allowed: true, operation: 'read' };
  }

  if (!ctx.multiUser) {
    return {
      allowed: false,
      httpStatus: 404,
      code: 'NOT_AVAILABLE_IN_LOCAL_MODE',
      message: 'Feishu is available on a multi-user Design Loom server only',
      reason: 'local_mode',
      missingScopes: [...requiredScopes],
      operation,
    };
  }

  if (!principal || principal.kind !== 'user') {
    return {
      allowed: false,
      httpStatus: 403,
      code: 'USER_PRINCIPAL_REQUIRED',
      message: USER_PRINCIPAL_REQUIRED_MESSAGE,
      reason: 'user_principal_required',
      missingScopes: [...requiredScopes],
      operation,
    };
  }

  let linkStatus: FeishuLinkStatus | null;
  if (ctx.status !== undefined) {
    linkStatus = ctx.status;
  } else if (ctx.fetchStatus) {
    const fetched = await ctx.fetchStatus(principal);
    if (!fetched.ok) {
      return {
        allowed: false,
        httpStatus: fetched.status,
        code: fetched.code,
        message: fetched.message,
        reason: fetched.code === 'FEISHU_NOT_CONFIGURED' ? 'not_configured' : 'unavailable',
        missingScopes: [...requiredScopes],
        operation,
        ...(fetched.retryable ? { retryable: true } : {}),
      };
    }
    linkStatus = fetched.status;
  } else {
    if (!ctx.hub?.feishu) {
      return {
        allowed: false,
        httpStatus: 404,
        code: 'FEISHU_NOT_CONFIGURED',
        message: 'this hub has no Feishu integration',
        reason: 'not_configured',
        missingScopes: [...requiredScopes],
        operation,
      };
    }
    const fetched = await fetchStatusFromHubTarget(
      {
        hub: ctx.hub,
        controlKey: principal.controlKey,
        hubUserId: principal.hubUserId,
        onUnauthorized: () => {},
        onSelfRevoked: () => {},
      },
      principal.source.via === 'cookie',
      undefined,
    );
    if (!fetched.ok) {
      return {
        allowed: false,
        httpStatus: fetched.status,
        code: fetched.code,
        message: fetched.message,
        reason: fetched.code === 'FEISHU_NOT_CONFIGURED' ? 'not_configured' : 'unavailable',
        missingScopes: [...requiredScopes],
        operation,
        ...(fetched.retryable ? { retryable: true } : {}),
      };
    }
    linkStatus = fetched.status;
  }

  const evaluated = evaluateFeishuGateStatus(linkStatus, requiredScopes);
  if (evaluated.allowed) {
    return { allowed: true, operation, ...(linkStatus ? { status: linkStatus } : {}) };
  }
  return gateFailureFromStatus(evaluated, operation, requiredScopes);
}

function userPrincipalFromHubTarget(target: HubTarget, via: HubTargetOutcome & { ok: true } extends { principal: infer P } ? P : never): Principal {
  return {
    kind: 'user',
    hubUserId: target.hubUserId,
    user: { id: target.hubUserId, email: '' },
    identityKey: target.hubUserId,
    source: via.via === 'cookie' ? { via: 'cookie', sessionId: via.sessionId } : { via: 'bearer' },
    hubUrl: '',
    controlKey: target.controlKey,
    runtimeKey: null,
  };
}

/**
 * Express helper enforcing Feishu access for a request. Writes the typed 409
 * (`FEISHU_NOT_LINKED` / `FEISHU_NEEDS_AUTH` with `{ reason, missingScopes }`)
 * or auth/availability error and returns `false` when refused.
 */
export async function requireFeishuAccess(
  ctx: FeishuGateContext,
  req: Request,
  res: Response,
  requiredScopesOrOp: FeishuRequiredScopesInput = 'write',
): Promise<boolean> {
  const { operation, requiredScopes } = normalizeRequiredScopes(requiredScopesOrOp);
  if (operation === 'read' || requiredScopes.length === 0) return true;

  let resolvedCtx = ctx;
  let principal: Principal | null = requestPrincipal(req as { principal?: Principal });

  if (ctx.status === undefined && !ctx.fetchStatus && ctx.hubTargetFor) {
    if (!ctx.multiUser) {
      sendApiError(res, 404, 'NOT_AVAILABLE_IN_LOCAL_MODE', 'Feishu is available on a multi-user Design Loom server only');
      return false;
    }
    const outcome = ctx.hubTargetFor(req);
    if (!outcome.ok) {
      sendApiError(res, outcome.status, outcome.code, outcome.message);
      return false;
    }
    if (!outcome.target.hub.feishu) {
      sendApiError(res, 404, 'FEISHU_NOT_CONFIGURED', 'this hub has no Feishu integration');
      return false;
    }
    principal = userPrincipalFromHubTarget(outcome.target, outcome.principal);
    resolvedCtx = {
      ...ctx,
      fetchStatus: () => fetchStatusFromHubTarget(
        outcome.target,
        outcome.principal.via === 'cookie',
        ctx.clearSessionCookie,
        res,
      ),
    };
  }

  const check = await checkFeishuAccess(resolvedCtx, principal, requiredScopesOrOp);
  if (check.allowed) return true;

  sendApiError(res, check.httpStatus, check.code, check.message, {
    details: {
      reason: check.reason,
      missingScopes: check.missingScopes,
      operation: check.operation,
    },
    ...(check.retryable ? { retryable: true } : {}),
  });
  return false;
}

export function createRequireFeishuAccess(ctx: FeishuGateContext) {
  return (req: Request, res: Response, requiredScopesOrOp: FeishuRequiredScopesInput = 'write') =>
    requireFeishuAccess(ctx, req, res, requiredScopesOrOp);
}

/** Evaluates `GET /api/user/feishu/gate` into a `FeishuGateStatus` response or HTTP error. */
export async function probeFeishuGate(
  ctx: FeishuGateContext,
  req: Request,
  res: Response,
  operation: FeishuGateOperation,
): Promise<{ status: number; body: FeishuGateStatus } | null> {
  const requiredScopes = FEISHU_REQUIRED_SCOPES[operation];

  if (!ctx.multiUser) {
    if (operation === 'read') {
      return { status: 200, body: { allowed: true, operation: 'read' } };
    }
    return {
      status: 200,
      body: {
        allowed: false,
        operation,
        code: 'NOT_AVAILABLE_IN_LOCAL_MODE',
        reason: 'local_mode',
        missingScopes: [...requiredScopes],
      },
    };
  }

  let resolvedCtx = ctx;
  let principal: Principal | null = requestPrincipal(req as { principal?: Principal });
  if (ctx.status === undefined && !ctx.fetchStatus && ctx.hubTargetFor) {
    const outcome = ctx.hubTargetFor(req);
    if (!outcome.ok) {
      sendApiError(res, outcome.status, outcome.code, outcome.message);
      return null;
    }
    if (operation === 'read') {
      return { status: 200, body: { allowed: true, operation: 'read' } };
    }
    if (!outcome.target.hub.feishu) {
      return {
        status: 200,
        body: {
          allowed: false,
          operation,
          code: 'FEISHU_NOT_CONFIGURED',
          reason: 'not_configured',
          missingScopes: [...requiredScopes],
        },
      };
    }
    principal = userPrincipalFromHubTarget(outcome.target, outcome.principal);
    resolvedCtx = {
      ...ctx,
      fetchStatus: () => fetchStatusFromHubTarget(
        outcome.target,
        outcome.principal.via === 'cookie',
        ctx.clearSessionCookie,
        res,
      ),
    };
  } else if (operation === 'read') {
    return { status: 200, body: { allowed: true, operation: 'read' } };
  }

  const check = await checkFeishuAccess(resolvedCtx, principal, operation);
  if (check.allowed) {
    return { status: 200, body: { allowed: true, operation } };
  }
  if (
    check.code === 'FEISHU_NOT_LINKED'
    || check.code === 'FEISHU_NEEDS_AUTH'
    || check.code === 'FEISHU_NOT_CONFIGURED'
    || check.code === 'NOT_AVAILABLE_IN_LOCAL_MODE'
  ) {
    return {
      status: 200,
      body: {
        allowed: false,
        operation,
        code: check.code,
        reason: check.reason,
        missingScopes: check.missingScopes,
      },
    };
  }
  sendApiError(res, check.httpStatus, check.code, check.message, {
    ...(check.retryable ? { retryable: true } : {}),
  });
  return null;
}

// ---- Requirement Feishu references & section-level drift --------------------------------

export interface RequirementFeishuRefsDeps {
  projectsRoot: string;
  readFigRefs?: (projectId: string, reqId: string) => Promise<FeishuPageRefEntry[] | null>;
  readProjectFile?: typeof readProjectFile;
  listFiles?: (projectsRoot: string, projectId: string, opts: { metadata?: unknown; actor?: RunActor | null }) => Promise<Array<{ name: string; type?: string; artifactManifest?: { metadata?: Record<string, unknown> | null } | null }>>;
}

export interface RequirementFeishuRefsContext {
  projectId: string;
  metadata: unknown;
  actor: RunActor | null;
  reqId: string;
}

export class FeishuRefsError extends Error {
  constructor(readonly code: ApiErrorCode | RequirementsErrorCode, readonly status: number, message: string) {
    super(message);
  }
}

export async function readRequirementFeishuRefs(
  deps: RequirementFeishuRefsDeps,
  ctx: RequirementFeishuRefsContext,
): Promise<FeishuRequirementRefsResponse> {
  const { projectId, reqId } = ctx;
  if (!isValidRequirementId(reqId)) {
    throw new FeishuRefsError('REQ_INVALID_ID', 400, `invalid requirement id ${JSON.stringify(reqId)}`);
  }
  const readFile = deps.readProjectFile ?? readProjectFile;
  const list = deps.listFiles ?? listFiles;

  let rawMeta: Record<string, unknown> | null = null;
  let rawText: string | null = null;
  try {
    const file = await readFile(deps.projectsRoot, projectId, requirementsMetaPath(reqId), ctx.metadata, { actor: ctx.actor });
    rawText = file.buffer.toString('utf8');
  } catch (err) {
    const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
  }
  if (rawText !== null) {
    try {
      const parsed = JSON.parse(rawText);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        rawMeta = parsed as Record<string, unknown>;
      }
    } catch {
      rawMeta = null;
    }
  }

  const binding = rawMeta ? readFeishuRequirementBinding(rawMeta.feishu) : null;
  // A GitLab member's working copy may not contain this requirement. Never
  // disclose FIG names by probing the project database before checking it.
  if (deps.readFigRefs) {
    let visible = rawMeta !== null;
    if (!visible && reqId === REQUIREMENTS_MAIN_ID) {
      try {
        await readFile(deps.projectsRoot, projectId, requirementsDraftPath(reqId), ctx.metadata, { actor: ctx.actor });
        visible = true;
      } catch (error) {
        const code = (error as { code?: string } | null)?.code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
      }
    }
    if (visible) {
      const refs = await deps.readFigRefs(projectId, reqId);
      if (refs) return { projectId, reqId, feishu: binding, pages: refs };
    }
  }
  const files = await list(deps.projectsRoot, projectId, { metadata: ctx.metadata, actor: ctx.actor });

  const pages: FeishuPageRefEntry[] = [];
  let hasRequirementFiles = rawMeta !== null || reqId === REQUIREMENTS_MAIN_ID;
  const reqPrefix = `${requirementsDirPath(reqId)}/`;

  for (const file of files) {
    if (file.name.startsWith(reqPrefix)) hasRequirementFiles = true;
    if (file.type === 'dir' || !/\.html?$/i.test(file.name)) continue;
    const entry = extractPageFeishuRefEntry(file.name, file.artifactManifest?.metadata, reqId, binding?.docToken ?? null);
    if (entry) pages.push(entry);
  }
  pages.sort((a, b) => a.file.localeCompare(b.file));

  if (!hasRequirementFiles && pages.length === 0) {
    throw new FeishuRefsError('REQ_NOT_FOUND', 404, `requirement ${reqId} does not exist`);
  }

  return {
    projectId,
    reqId,
    feishu: binding,
    pages,
  };
}

export async function computeRequirementFeishuDrift(
  deps: RequirementFeishuRefsDeps,
  ctx: RequirementFeishuRefsContext,
  changedSectionIds: readonly string[],
): Promise<FeishuRequirementDriftResponse> {
  const refs = await readRequirementFeishuRefs(deps, ctx);
  const driftInputs: FeishuDriftPageInput[] = refs.pages.map((page) => ({
    file: page.file,
    reqId: ctx.reqId,
    feishuRef: page.feishuRef,
    feishuRefs: page.feishuRefs,
    sectionIds: [...page.sectionIds, ...page.blockIds],
  }));
  const report = computeAffectedPagesForFeishuDrift(driftInputs, changedSectionIds);
  return {
    projectId: ctx.projectId,
    reqId: ctx.reqId,
    ...report,
  };
}
