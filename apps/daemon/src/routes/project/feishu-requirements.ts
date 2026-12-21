/**
 * Product Feishu requirement routes (`specs/current/feishu-requirements.md` §3a, §4, §5, §7):
 *
 *   POST /api/projects/:id/requirements/:reqId/feishu/preview   dry-run plan + section diff (zero Feishu writes)
 *   POST /api/projects/:id/requirements/:reqId/feishu/write     explicit confirmed write (create + bind + write + status)
 *   GET  /api/projects/:id/requirements/:reqId/feishu/doc       read live Feishu doc + drift + lazy child snapshot drift
 *
 * Also exports `createRequirementsFeishuDeps` for `POST .../confirm` to freeze
 * Feishu-backed requirements into Git + child snapshot + confirmed status callout.
 */

import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import {
  FEISHU_DOC_ERROR_CODES,
  FEISHU_LINK_ERROR_CODES,
  REQUIREMENTS_LIMITS,
  diffRequirementSections,
  isValidRequirementId,
  normalizeRequirementsText,
  parseRequirementSections,
  requirementsContentSha,
  requirementTitleFromDraft,
  type ApiErrorCode,
  type FeishuDocHubErrorCode,
  type FeishuDocRead,
  type FeishuDocSection,
  type FeishuDocWriteResult,
  type FeishuDocsResults,
  type FeishuDryRunResult,
  type FeishuHubErrorCode,
  type FeishuPlanStep,
  type FeishuProjectTargetResponse,
  type FeishuRequirementDocResponse,
  type FeishuRequirementDrift,
  type FeishuRequirementDriftSection,
  type FeishuRequirementPreviewRequest,
  type FeishuRequirementPreviewResponse,
  type FeishuRequirementSnapshotDrift,
  type FeishuRequirementWriteRequest,
  type FeishuRequirementWriteResponse,
  type JsonValue,
  type RequirementFeishuBinding,
  type RequirementsSection,
} from '@open-design/contracts';

import { type HubHttpResult } from '../../auth/hub-client.js';
import type { HubTarget, HubTargetOutcome } from '../../auth/hub-target.js';
import { sendApiError } from '../../http/api-errors.js';
import { NativeWorkspaceAuthorityError } from '../../services/native-workspace-authority.js';
import {
  RequirementsDocError,
  type RequirementsDocContext,
  type RequirementsDocService,
  type RequirementsFeishuDeps,
} from '../../services/requirements-doc/index.js';
import { projectCaptureRouteContext, type ProjectCaptureRouteAuthorityDeps } from '../spec-snapshots.js';
import { mapHubFailure } from '../user-settings.js';

export interface FeishuTargetAuthDeps {
  multiUser: boolean;
  hubTargetFor: (req: Request) => HubTargetOutcome;
  clearSessionCookie: (res: Response) => void;
}

export interface RegisterFeishuRequirementsRoutesDeps extends ProjectCaptureRouteAuthorityDeps, FeishuTargetAuthDeps {
  requirementsDoc: RequirementsDocService;
  publicOrigin?: string | null;
  daemonUrl?: () => string;
  awaitGitLabCloneReady?: (req: Request, project: { id: string; metadata?: unknown }) => Promise<void>;
}

const WRITE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export const FEISHU_REQUIREMENT_WRITE_MAX_BODY_BYTES = 2 * 1024 * 1024;
export const FEISHU_REQUIREMENT_WRITE_PATH_RE =
  /^\/api\/projects\/[^/]+\/requirements\/[^/]+\/feishu\/(?:preview|write)\/?$/u;
const parseFeishuRequirementBody = express.json({ limit: FEISHU_REQUIREMENT_WRITE_MAX_BODY_BYTES });

/** Claims Feishu requirement preview/write bodies before the daemon's generic 4 MiB parser. */
export function feishuRequirementBodyParser(req: Request, res: Response, next: NextFunction): void {
  if (req.method !== 'POST' || !FEISHU_REQUIREMENT_WRITE_PATH_RE.test(req.path)) {
    next();
    return;
  }
  parseFeishuRequirementBody(req, res, (error?: unknown) => {
    if (!error) {
      next();
      return;
    }
    if ((error as { type?: unknown } | null)?.type === 'entity.too.large') {
      sendApiError(res, 413, 'PAYLOAD_TOO_LARGE', 'request body exceeds the 2 MiB limit');
      return;
    }
    next(error);
  });
}

interface CodedHubError extends Error {
  code: ApiErrorCode;
  status: number;
  details?: JsonValue;
  retryable?: boolean;
  retryAfterSec?: number;
}

function makeCodedError(
  status: number,
  code: ApiErrorCode,
  message: string,
  extra: { details?: JsonValue; retryable?: boolean; retryAfterSec?: number } = {},
): CodedHubError {
  return Object.assign(new Error(message), { status, code, ...extra });
}

function is2xx(result: HubHttpResult): boolean {
  return result.status >= 200 && result.status < 300;
}

function hubBody(result: HubHttpResult): unknown {
  return result.status === 0 ? null : (result as { body: unknown }).body;
}

function hubFailureToError(
  result: HubHttpResult,
  ctx: { target: HubTarget; viaCookie: boolean },
  deps: Pick<FeishuTargetAuthDeps, 'multiUser' | 'clearSessionCookie'>,
  res: Response,
): CodedHubError {
  if (result.status === 401) {
    ctx.target.onUnauthorized();
    if (ctx.viaCookie) deps.clearSessionCookie(res);
  }
  const b = hubBody(result) as { error?: unknown; reason?: unknown; missing?: unknown; retryAfterSec?: unknown; feishuCode?: unknown } | null;
  const rawCode = typeof b?.error === 'string' ? b.error : null;

  if (rawCode && result.status !== 401) {
    if (Object.prototype.hasOwnProperty.call(FEISHU_DOC_ERROR_CODES, rawCode)) {
      const spec = FEISHU_DOC_ERROR_CODES[rawCode as FeishuDocHubErrorCode];
      const details: Record<string, JsonValue> = {};
      if (typeof b?.reason === 'string') details.reason = b.reason.slice(0, 64);
      if (Array.isArray(b?.missing)) details.missing = b.missing.filter((m): m is string => typeof m === 'string').slice(0, 64);
      if (typeof b?.feishuCode === 'number') details.feishuCode = b.feishuCode;
      let retryAfterSec: number | undefined;
      if (typeof b?.retryAfterSec === 'number' && Number.isFinite(b.retryAfterSec) && b.retryAfterSec > 0) {
        const secs = Math.ceil(b.retryAfterSec);
        details.retryAfterSec = secs;
        retryAfterSec = secs;
      }
      return makeCodedError(spec.status, spec.code, `feishu: ${rawCode}`, {
        details,
        ...(spec.status === 503 || spec.status === 429 ? { retryable: true } : {}),
        ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
      });
    }
    if (Object.prototype.hasOwnProperty.call(FEISHU_LINK_ERROR_CODES, rawCode)) {
      const spec = FEISHU_LINK_ERROR_CODES[rawCode as FeishuHubErrorCode];
      return makeCodedError(spec.status, spec.code, `feishu: ${rawCode}`, spec.status === 503 ? { retryable: true } : {});
    }
  }

  const mapped = mapHubFailure(result, deps.multiUser ? 'multi-user' : 'local');
  return makeCodedError(mapped.status, mapped.code, mapped.message, {
    details: { ...mapped.details },
    ...(mapped.details.retryable ? { retryable: true } : {}),
  });
}

function resolveHubTargetOrThrow(req: Request, deps: FeishuTargetAuthDeps): { target: HubTarget; viaCookie: boolean } {
  if (!deps.multiUser) {
    throw makeCodedError(404, 'NOT_AVAILABLE_IN_LOCAL_MODE', 'Feishu is available on a multi-user Design Loom server only');
  }
  const outcome = deps.hubTargetFor(req);
  if (!outcome.ok) {
    throw makeCodedError(outcome.status, outcome.code, outcome.message);
  }
  if (!outcome.target.hub.feishu) {
    throw makeCodedError(404, 'FEISHU_NOT_CONFIGURED', 'this hub has no Feishu integration');
  }
  return { target: outcome.target, viaCookie: outcome.principal.via === 'cookie' };
}

async function callHubFeishu<T>(
  req: Request,
  res: Response,
  deps: FeishuTargetAuthDeps,
  request: Parameters<NonNullable<HubTarget['hub']['feishu']>>[1],
): Promise<T> {
  const ctx = resolveHubTargetOrThrow(req, deps);
  const result = await ctx.target.hub.feishu!(ctx.target.controlKey, request);
  if (!is2xx(result)) throw hubFailureToError(result, ctx, deps, res);
  return hubBody(result) as T;
}

/** Lazy per-request Feishu Hub adapter for `confirm()` (only hits the Hub if the requirement is Feishu-backed). */
export function createRequirementsFeishuDeps(req: Request, res: Response, deps: FeishuTargetAuthDeps): RequirementsFeishuDeps {
  return {
    readDoc: (doc) => callHubFeishu<FeishuDocRead>(req, res, deps, { method: 'POST', path: '/docs/read', body: { doc } }),
    snapshotDoc: (input) => callHubFeishu<FeishuDocsResults['snapshot']>(req, res, deps, {
      method: 'POST',
      path: '/docs/snapshot',
      body: { doc: input.doc, title: input.title, ...(input.lockedLine ? { lockedLine: input.lockedLine } : {}) },
    }),
    updateStatus: (input) => callHubFeishu<FeishuDocsResults['status']>(req, res, deps, {
      method: 'POST',
      path: '/docs/status',
      body: { doc: input.doc, state: input.state, ...(input.version !== undefined ? { version: input.version } : {}), ...(input.confirmUrl ? { confirmUrl: input.confirmUrl } : {}) },
    }),
  };
}

function resolveInputMarkdown(body: Record<string, unknown>, workingDraft: string | null): string {
  const markdown = body.markdown;
  const fromDraft = body.fromDraft;
  if (markdown !== undefined && typeof markdown !== 'string') {
    throw new RequirementsDocError('BAD_REQUEST', 400, 'markdown must be a string');
  }
  if (fromDraft !== undefined && typeof fromDraft !== 'boolean') {
    throw new RequirementsDocError('BAD_REQUEST', 400, 'fromDraft must be a boolean');
  }
  if (fromDraft === true && markdown !== undefined) {
    throw new RequirementsDocError('BAD_REQUEST', 400, 'pass either markdown or fromDraft, not both');
  }
  if (typeof markdown === 'string') {
    if (Buffer.byteLength(markdown, 'utf8') > REQUIREMENTS_LIMITS.maxBytes) {
      throw new RequirementsDocError('REQ_DOC_TOO_LARGE', 413, 'the requirements document is too large');
    }
    const normalized = normalizeRequirementsText(markdown);
    if (normalized.length === 0) {
      throw new RequirementsDocError('BAD_REQUEST', 400, 'markdown must not be empty');
    }
    return normalized;
  }
  const draft = workingDraft === null ? '' : normalizeRequirementsText(workingDraft);
  if (draft.length === 0) {
    throw new RequirementsDocError('REQ_DOC_NOT_FOUND', 404, 'requirements draft does not exist; pass markdown or write a draft first');
  }
  if (Buffer.byteLength(draft, 'utf8') > REQUIREMENTS_LIMITS.maxBytes) {
    throw new RequirementsDocError('REQ_DOC_TOO_LARGE', 413, 'the requirements document is too large');
  }
  return draft;
}

export function computeDocDrift(
  docSections: readonly FeishuDocSection[],
  confirmedVersion: number | null,
  confirmedSections: Record<string, string> | null,
): FeishuRequirementDrift {
  if (confirmedVersion === null || !confirmedSections) {
    return { checked: false, drifted: false, confirmedVersion, changedSections: [] };
  }
  const changedSections: FeishuRequirementDriftSection[] = [];
  const seen = new Set<string>();
  for (const sec of docSections) {
    seen.add(sec.key);
    const prevFp = confirmedSections[sec.key];
    if (prevFp === undefined) changedSections.push({ key: sec.key, heading: sec.heading, change: 'added' });
    else if (prevFp !== sec.fp) changedSections.push({ key: sec.key, heading: sec.heading, change: 'changed' });
  }
  for (const prevKey of Object.keys(confirmedSections)) {
    if (!seen.has(prevKey)) changedSections.push({ key: prevKey, heading: prevKey, change: 'removed' });
  }
  return { checked: true, drifted: changedSections.length > 0, confirmedVersion, changedSections };
}

function stripLockedLinePrefix(markdown: string): string {
  return markdown.replace(/^(?:\*\*此版本已锁定[^\n]*\*\*|此版本已锁定[^\n]*)\s*\n+/u, '');
}

export function computeSnapshotDrift(
  version: number,
  confirmedSections: readonly RequirementsSection[],
  confirmedFeishuSections: Record<string, string> | null,
  confirmedContent: string,
  childRead: FeishuDocRead,
): FeishuRequirementSnapshotDrift {
  const strippedChild = normalizeRequirementsText(stripLockedLinePrefix(childRead.markdown));
  const expected = normalizeRequirementsText(confirmedContent);
  if (childRead.markdown.length > 0 || expected.length === 0 || childRead.sections.length === 0) {
    if (strippedChild === expected) {
      return { version, checked: true, missing: false, drifted: false, changedSections: [] };
    }
    const diffs = diffRequirementSections(confirmedSections, parseRequirementSections(strippedChild));
    const changedSections: FeishuRequirementDriftSection[] = diffs.length > 0
      ? diffs.map((d) => ({ key: d.id, heading: d.title, change: d.change }))
      : [{ key: '_preamble', heading: '', change: 'changed' }];
    return { version, checked: true, missing: false, drifted: true, changedSections };
  }
  // Fallback only when a minimal mock provides sections without markdown.
  const fallback = computeDocDrift(childRead.sections, version, confirmedFeishuSections);
  return { version, checked: true, missing: false, drifted: fallback.drifted, changedSections: fallback.changedSections };
}

export function registerFeishuRequirementsRoutes(app: Express, deps: RegisterFeishuRequirementsRoutesDeps): void {
  const { authorize, contextFor } = projectCaptureRouteContext(deps);
  const { sendApiError: replyError } = deps.http;

  const sendCodedFailure = (res: Response, error: unknown) => {
    if (error instanceof RequirementsDocError) {
      res.status(error.status).json({ error: { code: error.code, message: error.message }, ...error.extra });
      return;
    }
    if (error instanceof NativeWorkspaceAuthorityError) {
      return replyError(res, error.status, error.code, error.message);
    }
    const coded = error as Partial<CodedHubError> | null;
    if (coded && typeof coded.code === 'string' && typeof coded.status === 'number' && coded.status >= 400 && coded.status < 600) {
      if (typeof coded.retryAfterSec === 'number' && Number.isFinite(coded.retryAfterSec) && coded.retryAfterSec > 0) {
        res.setHeader('Retry-After', String(Math.ceil(coded.retryAfterSec)));
      }
      return replyError(res, coded.status, coded.code as ApiErrorCode, typeof coded.message === 'string' ? coded.message : 'request refused', {
        ...(coded.details !== undefined ? { details: coded.details } : {}),
        ...(typeof coded.retryable === 'boolean' ? { retryable: coded.retryable } : {}),
      });
    }
    console.warn('[feishu-requirements] request failed:', error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    return replyError(res, 500, 'INTERNAL_ERROR', 'The Feishu requirements request could not be completed.');
  };

  type Project = { id: string; metadata?: Record<string, unknown> | null };
  const handle = (
    write: boolean,
    operation: (req: Request, res: Response, context: RequirementsDocContext, project: Project) => Promise<unknown>,
  ) => async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const id = String(req.params.id);
    const reqId = String(req.params.reqId ?? '');
    if (!isValidRequirementId(reqId)) return replyError(res, 400, 'REQ_INVALID_ID', 'invalid requirement id');
    const project = deps.projectStore.getProject(deps.db, id) as Project | null;
    if (!project) return replyError(res, 404, 'PROJECT_NOT_FOUND', 'project not found');
    try {
      const workspace = await authorize(req, res, id, write ? { mode: 'write', capability: 'writeFiles' } : { mode: 'read', allowNavigationQuery: true });
      if (workspace === false) return;
      if (project.metadata?.teamMirrorRevokedAt) return replyError(res, 404, 'PROJECT_NOT_FOUND', 'not found');
      await deps.awaitGitLabCloneReady?.(req, project);
      const context = contextFor(req, project, workspace) as RequirementsDocContext;
      return await operation(req, res, { ...context, reqId }, project);
    } catch (error) {
      return sendCodedFailure(res, error);
    }
  };

  const createLocks = new Map<string, Promise<void>>();
  const withCreateLock = async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const prev = createLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const tail = prev.then(() => gate);
    createLocks.set(key, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (createLocks.get(key) === tail) createLocks.delete(key);
    }
  };

  const confirmUrlFor = (projectId: string, reqId: string): string | undefined => {
    const origin = (deps.publicOrigin || deps.daemonUrl?.() || '').trim().replace(/\/$/, '');
    if (!/^https?:\/\//i.test(origin)) return undefined;
    return `${origin}/projects/${encodeURIComponent(projectId)}/req/${encodeURIComponent(reqId)}?mode=compare&version=draft`;
  };

  // ---- Preview before write (zero Feishu write mutations) --------------------------------
  app.post(
    '/api/projects/:id/requirements/:reqId/feishu/preview',
    feishuRequirementBodyParser,
    handle(true, async (req, res, context) => {
      resolveHubTargetOrThrow(req, deps);
      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : {};
      const info = await deps.requirementsDoc.feishuContext(context);
      const markdown = resolveInputMarkdown(body as FeishuRequirementPreviewRequest & Record<string, unknown>, info.working);
      const proposedSections = parseRequirementSections(markdown);

      if (!info.binding) {
        const targetRes = await callHubFeishu<FeishuProjectTargetResponse>(req, res, deps, {
          method: 'GET',
          path: `/projects/${encodeURIComponent(context.projectId)}/target`,
        });
        if (!targetRes.target) {
          throw makeCodedError(409, 'FEISHU_PROJECT_TARGET_MISSING', 'This project has no Feishu target location configured');
        }
        const title = info.meta?.title || requirementTitleFromDraft(info.reqId, markdown);
        const createDry = await callHubFeishu<FeishuDryRunResult>(req, res, deps, {
          method: 'POST',
          path: '/docs/create',
          body: { project: context.projectId, req: info.reqId, title, dryRun: true },
        });
        const plan: FeishuPlanStep[] = [
          ...(Array.isArray(createDry.plan) && createDry.plan.length > 0
            ? createDry.plan
            : [{ action: 'create_node' as const, spaceId: targetRes.target.spaceId, parentNodeToken: targetRes.target.parentNodeToken, title }]),
          ...(proposedSections.length > 0 ? [{ action: 'insert_blocks' as const, blocks: proposedSections.length }] : []),
          { action: 'create_status' as const },
        ];
        const response: FeishuRequirementPreviewResponse = {
          willCreateDoc: true,
          doc: null,
          target: { spaceId: targetRes.target.spaceId, parentNodeToken: targetRes.target.parentNodeToken },
          revision: null,
          plan,
          outcomes: proposedSections.map((s) => ({ key: s.id, heading: s.title, action: 'inserted' })),
          conflicts: [],
          warnings: [],
          proposedSections,
          currentSections: [],
        };
        return res.json(response);
      }

      const writeDry = await callHubFeishu<FeishuDocWriteResult>(req, res, deps, {
        method: 'POST',
        path: '/docs/write',
        body: { doc: info.binding.nodeToken || info.binding.docToken, markdown, dryRun: true },
      });
      const response: FeishuRequirementPreviewResponse = {
        willCreateDoc: false,
        doc: writeDry.doc ?? null,
        target: null,
        revision: writeDry.revision ?? null,
        plan: writeDry.plan ?? [],
        outcomes: writeDry.outcomes ?? [],
        conflicts: writeDry.conflicts ?? [],
        warnings: writeDry.warnings ?? [],
        proposedSections,
        currentSections: writeDry.sections ?? [],
      };
      return res.json(response);
    }),
  );

  // ---- Explicit confirmed write to Feishu ------------------------------------------------
  app.post(
    '/api/projects/:id/requirements/:reqId/feishu/write',
    feishuRequirementBodyParser,
    handle(true, async (req, res, context) => {
      resolveHubTargetOrThrow(req, deps);
      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : {};
      if (body.writeId !== undefined && (typeof body.writeId !== 'string' || !WRITE_ID_RE.test(body.writeId))) {
        throw new RequirementsDocError('BAD_REQUEST', 400, 'writeId must be 1–128 alphanumeric, underscore, or hyphen characters');
      }
      const reqBody = body as FeishuRequirementWriteRequest & Record<string, unknown>;
      const info = await deps.requirementsDoc.feishuContext(context);
      const markdown = resolveInputMarkdown(reqBody, info.working);

      let binding: RequirementFeishuBinding | null = info.binding;
      let created = false;

      if (!binding) {
        await withCreateLock(`${context.projectId}\u0000${info.reqId}`, async () => {
          const latest = await deps.requirementsDoc.feishuContext(context);
          if (latest.binding) {
            binding = latest.binding;
            return;
          }
          await context.assertAuthorized?.();
          const targetRes = await callHubFeishu<FeishuProjectTargetResponse>(req, res, deps, {
            method: 'GET',
            path: `/projects/${encodeURIComponent(context.projectId)}/target`,
          });
          if (!targetRes.target) {
            throw makeCodedError(409, 'FEISHU_PROJECT_TARGET_MISSING', 'This project has no Feishu target location configured');
          }
          const title = latest.meta?.title || requirementTitleFromDraft(latest.reqId, markdown);
          const createdDoc = await callHubFeishu<FeishuDocsResults['create']>(req, res, deps, {
            method: 'POST',
            path: '/docs/create',
            body: { project: context.projectId, req: latest.reqId, title },
          });
          binding = await deps.requirementsDoc.saveFeishuBinding(context, {
            spaceId: createdDoc.spaceId ?? targetRes.target.spaceId,
            nodeToken: createdDoc.nodeToken || createdDoc.docToken,
            docToken: createdDoc.docToken,
            url: createdDoc.url ?? null,
            title: createdDoc.title || title,
            versions: [],
          }, title);
          created = true;
        });
      }

      const activeBinding = binding!;
      const writeResult = await callHubFeishu<FeishuDocWriteResult>(req, res, deps, {
        method: 'POST',
        path: '/docs/write',
        body: {
          doc: activeBinding.nodeToken || activeBinding.docToken,
          markdown,
          ...(reqBody.writeId ? { writeId: reqBody.writeId } : {}),
        },
      });

      if (writeResult.doc && (
        (writeResult.doc.spaceId && writeResult.doc.spaceId !== activeBinding.spaceId)
        || Boolean(writeResult.doc.url && writeResult.doc.url !== activeBinding.url)
        || (writeResult.doc.title && writeResult.doc.title !== activeBinding.title)
      )) {
        binding = await deps.requirementsDoc.saveFeishuBinding(context, {
          spaceId: writeResult.doc.spaceId ?? activeBinding.spaceId,
          nodeToken: writeResult.doc.nodeToken || activeBinding.nodeToken,
          docToken: writeResult.doc.docToken || activeBinding.docToken,
          url: writeResult.doc.url ?? activeBinding.url,
          title: writeResult.doc.title || activeBinding.title,
          versions: activeBinding.versions,
        });
      }

      const warnings = [...(writeResult.warnings ?? [])];
      let statusBlockId: string | null = null;
      let finalRevision: number | null = writeResult.revision ?? null;
      const confirmUrl = confirmUrlFor(context.projectId, info.reqId);
      const currentBinding = binding!;
      try {
        const statusRes = await callHubFeishu<FeishuDocsResults['status']>(req, res, deps, {
          method: 'POST',
          path: '/docs/status',
          body: {
            doc: currentBinding.nodeToken || currentBinding.docToken,
            state: 'draft',
            ...(confirmUrl ? { confirmUrl } : {}),
          },
        });
        statusBlockId = statusRes.statusBlockId ?? null;
        if (statusRes.revision !== null && statusRes.revision !== undefined) finalRevision = statusRes.revision;
      } catch (error) {
        const coded = error as { code?: unknown };
        warnings.push(`status_callout_failed:${typeof coded?.code === 'string' ? coded.code : 'UNKNOWN'}`);
      }

      const response: FeishuRequirementWriteResponse = {
        created,
        feishu: currentBinding,
        doc: writeResult.doc,
        revision: finalRevision,
        sections: writeResult.sections ?? [],
        outcomes: writeResult.outcomes ?? [],
        conflicts: writeResult.conflicts ?? [],
        warnings,
        partial: Boolean(writeResult.partial),
        error: writeResult.error ?? null,
        statusBlockId,
        contentSha256: requirementsContentSha(markdown),
      };
      return res.json(response);
    }),
  );

  // ---- Read live Feishu doc + drift + lazy child snapshot drift -------------------------
  app.get(
    '/api/projects/:id/requirements/:reqId/feishu/doc',
    handle(false, async (req, res, context) => {
      const local = !deps.multiUser ? deps.requirementsDoc.readLocalFeishu : undefined;
      if (!local) resolveHubTargetOrThrow(req, deps);
      const info = await deps.requirementsDoc.feishuContext(context);
      if (!info.binding) {
        throw makeCodedError(404, 'FEISHU_DOC_NOT_FOUND', `requirement ${info.reqId} is not linked to a Feishu document`);
      }

      const docRead = local ? await local(context.projectId, info.reqId, info.binding, true) : await callHubFeishu<FeishuDocRead>(req, res, deps, {
        method: 'POST',
        path: '/docs/read',
        body: { doc: info.binding.nodeToken || info.binding.docToken },
      });

      const confirmedVersion = info.status.current;
      const confirmedDecoded = confirmedVersion !== null ? info.loaded.versions.get(confirmedVersion) : undefined;
      const confirmedFeishuSections = confirmedDecoded?.record.feishu?.sections ?? null;
      const drift = computeDocDrift(docRead.sections, confirmedVersion, confirmedFeishuSections);

      let snapshotDrift: FeishuRequirementSnapshotDrift | null = null;
      const versionBinding = confirmedVersion !== null
        ? info.binding.versions.find((v) => v.version === confirmedVersion) ?? null
        : null;
      if (!local && versionBinding && confirmedDecoded) {
        try {
          const childRead = await callHubFeishu<FeishuDocRead>(req, res, deps, {
            method: 'POST',
            path: '/docs/read',
            body: { doc: versionBinding.nodeToken || versionBinding.docToken },
          });
          snapshotDrift = computeSnapshotDrift(
            versionBinding.version,
            confirmedDecoded.record.sections,
            confirmedFeishuSections,
            confirmedDecoded.content,
            childRead,
          );
        } catch (error) {
          const coded = error as Partial<CodedHubError> | null;
          if (coded?.code === 'FEISHU_DOC_NOT_FOUND') {
            snapshotDrift = { version: versionBinding.version, checked: true, missing: true, drifted: true, changedSections: [] };
          } else {
            snapshotDrift = {
              version: versionBinding.version,
              checked: false,
              missing: false,
              drifted: false,
              changedSections: [],
              error: typeof coded?.code === 'string' ? coded.code : 'FEISHU_UNAVAILABLE',
            };
          }
        }
      }

      const response: FeishuRequirementDocResponse = {
        ...(local ? { localConfirmationOnly: true as const } : {}),
        feishu: info.binding,
        doc: docRead.doc,
        revision: docRead.revision,
        markdown: docRead.markdown,
        contentSha256: requirementsContentSha(normalizeRequirementsText(docRead.markdown)),
        sections: docRead.sections,
        statusBlockId: docRead.statusBlockId,
        blockCount: docRead.blockCount,
        drift,
        snapshotDrift,
      };
      return res.json(response);
    }),
  );
}
