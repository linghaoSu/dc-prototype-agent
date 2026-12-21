/**
 * Project Dev Tickets & Intake Import routes:
 *
 *   GET  /api/projects/:id/dev-tickets
 *   POST /api/projects/:id/dev-tickets
 *   POST /api/projects/:id/dev-tickets/:ticketId/sync
 *   POST /api/projects/:id/dev-tickets/import
 */
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Express, Request, Response } from 'express';
import {
  FEISHU_LINK_ERROR_CODES,
  FEISHU_TICKET_ERROR_CODES,
  normalizeDevTicketProvider,
  parseGitLabReference,
  type ApiErrorCode,
  type CreateDevTicketRequest,
  type ProjectRepoMapping,
  type DevTicketDto,
  type DevTicketImportResponse,
  type DevTicketListResponse,
  type DevTicketModuleTag,
  type DevTicketProvider,
  type DevTicketResponse,
  type DevTicketStatus,
  type FeishuHubErrorCode,
  type FeishuTicketHubErrorCode,
  type IntegrationLocalizedText,
  type JsonValue,
  type SyncDevTicketRequest,
} from '@open-design/contracts';

import type { RequireGitLabScope } from '../../auth/gitlab-scope.js';
import { isHubUnavailable, type HubHttpResult } from '../../auth/hub-client.js';
import type { HubTarget, HubTargetOutcome } from '../../auth/hub-target.js';
import type { RunActor } from '../../auth/principal.js';
import type { AuthorizeProjectRequest } from '../../collab/project-request-authority.js';
import {
  getDevTicket,
  insertDevTicket,
  listDevTickets,
  updateDevTicketSync,
  type DevTicketRow,
} from '../../db.js';
import { sendApiError } from '../../http/api-errors.js';
import { isGitLabBacked, isSafeId } from '../../projects.js';
import type { GitLabApi, GitLabIssue } from '../../services/gitlab/gitlab-api.js';
import type { TokenLeaseService } from '../../services/gitlab/token-lease.js';
import { ProjectHistoryError } from '../../services/project-history/git.js';
import { mapHubFailure } from '../user-settings.js';

export interface ProjectDevTicketRouteDeps {
  multiUser: boolean;
  db: Database.Database;
  getProject: (id: string) => { id: string; metadata?: Record<string, unknown> | null } | null | undefined;
  authorizeProjectRequest: AuthorizeProjectRequest;
  enforceWriteFiles?: (req: Request, res: Response, projectId: string) => Promise<boolean>;
  runActorForRequest: (req: Request) => RunActor | null;
  requireGitLabScope?: RequireGitLabScope | null;
  gitlabLease: Pick<TokenLeaseService, 'withGitLabToken'>;
  gitlabApi: Pick<GitLabApi, 'getIssue' | 'createIssue' | 'updateIssue'>;
  gitlabUrl: () => string | null;
  hubTargetFor: (req: Request) => HubTargetOutcome;
  clearSessionCookie: (res: Response) => void;
  emitProjectEvent?: (projectId: string, payload: Record<string, unknown>) => void;
  now?: () => number;
}

function boundGitLabProjectId(metadata: Record<string, unknown> | null | undefined): number | null {
  const gitlab = metadata?.gitlab;
  if (!isGitLabBacked(metadata) || !gitlab || typeof gitlab !== 'object' || !('projectId' in gitlab)) return null;
  return typeof gitlab.projectId === 'number' && Number.isSafeInteger(gitlab.projectId) && gitlab.projectId > 0
    ? gitlab.projectId
    : null;
}

const VALID_STATUSES = new Set<DevTicketStatus>(['todo', 'in_progress', 'in_review', 'done']);
const VALID_MODULE_TAGS = new Set<DevTicketModuleTag>(['frontend', 'backend', 'qa']);

function parseVersionLabel(raw: unknown): 'draft' | number {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0) return raw;
  if (typeof raw === 'string' && /^\d+$/u.test(raw)) return Number(raw);
  return 'draft';
}

function toDto(row: DevTicketRow): DevTicketDto {
  let titleI18n: IntegrationLocalizedText | undefined;
  if (row.titleJson) {
    try {
      const parsed = JSON.parse(row.titleJson) as Partial<IntegrationLocalizedText>;
      if (typeof parsed.zh === 'string' && typeof parsed.en === 'string') {
        titleI18n = { zh: parsed.zh, en: parsed.en };
      }
    } catch {
      // ignore malformed historical titleJson
    }
  }
  return {
    id: row.id,
    projectId: row.projectId,
    reqId: row.reqId,
    version: parseVersionLabel(row.versionLabel),
    provider: row.provider,
    moduleTag: row.moduleTag,
    key: row.key,
    externalId: row.externalId,
    title: row.title,
    ...(titleI18n ? { titleI18n } : {}),
    ...(row.description !== null ? { description: row.description } : {}),
    url: row.url,
    status: row.status,
    externalStatus: row.externalStatus,
    syncDirection: row.syncDirection,
    gitlabProjectId: row.gitlabProjectId,
    gitlabIssueIid: row.gitlabIssueIid,
    createdAt: new Date(row.createdAt).toISOString(),
    syncedAt: new Date(row.syncedAt).toISOString(),
  };
}

function statusLabelFor(status: DevTicketStatus): string {
  switch (status) {
    case 'todo':
      return 'status::todo';
    case 'in_progress':
      return 'status::in-progress';
    case 'in_review':
      return 'status::in-review';
    case 'done':
      return 'status::done';
  }
}

function externalStatusFor(provider: DevTicketProvider, status: DevTicketStatus): string {
  if (provider === 'gitlab_issue') {
    switch (status) {
      case 'todo':
        return 'gitlab::Open';
      case 'in_progress':
        return 'gitlab::Doing';
      case 'in_review':
        return 'gitlab::Review';
      case 'done':
        return 'gitlab::Closed';
    }
  }
  switch (status) {
    case 'todo':
      return '飞书任务 · 待处理';
    case 'in_progress':
      return '飞书任务 · 进行中';
    case 'in_review':
      return '飞书任务 · 验收中';
    case 'done':
      return '飞书任务 · 已完成';
  }
}

function statusFromGitLabIssue(issue: GitLabIssue): DevTicketStatus {
  if (issue.state === 'closed') return 'done';
  const labels = Array.isArray(issue.labels) ? issue.labels.map((l) => l.toLowerCase()) : [];
  if (labels.some((l) => l === 'status::in-review' || l === 'review' || l === 'status::review')) {
    return 'in_review';
  }
  if (labels.some((l) => l === 'status::in-progress' || l === 'doing' || l === 'status::doing')) {
    return 'in_progress';
  }
  return 'todo';
}

function is2xx(result: HubHttpResult): boolean {
  return result.status >= 200 && result.status < 300;
}

function hubBody(result: HubHttpResult): unknown {
  return result.status === 0 ? null : (result as { body: unknown }).body;
}

function distillGitLabIssue(input: {
  sourceRef: string;
  sourceUrl?: string;
  title: string;
  body: string;
  labels: string[];
  fetchedFromRemote: boolean;
}): DevTicketImportResponse {
  const cleanTitle = input.title.trim();
  const cleanBody = input.body.trim();
  const labels = input.labels.map((s) => s.trim()).filter(Boolean);
  const distilledPrompt = [
    `[来自 ${input.sourceRef}] ${cleanTitle}`,
    cleanBody,
    labels.length > 0 ? `标签：${labels.join(', ')}` : '',
  ]
    .filter(Boolean)
    .join('\n');
  return {
    sourceKind: 'gitlab_issue',
    sourceRef: input.sourceRef,
    ...(input.sourceUrl ? { sourceUrl: input.sourceUrl } : {}),
    title: cleanTitle,
    summary: cleanBody.slice(0, 240) || cleanTitle,
    participants: [],
    labels,
    distilledPrompt,
    fetchedFromRemote: input.fetchedFromRemote,
  };
}

function distillFeishuGroupMessages(input: {
  groupName: string;
  lines: string[];
  topicHint?: string;
  fetchedFromRemote: boolean;
}): DevTicketImportResponse {
  const participants = new Set<string>();
  const normalizedMessages: string[] = [];
  for (const rawLine of input.lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const colonMatch = line.match(/^([^:：\n]{1,24})[:：]\s*(.+)$/u);
    if (colonMatch) {
      participants.add(colonMatch[1]!.trim());
      normalizedMessages.push(colonMatch[2]!.trim());
    } else {
      normalizedMessages.push(line);
    }
  }
  const joined = normalizedMessages.join('；');
  const title = input.topicHint?.trim() || (normalizedMessages[0]?.slice(0, 48) || `${input.groupName} 讨论需求`);
  const distilledPrompt = [
    `[来自飞书群聊 · ${input.groupName}] ${title}`,
    joined ? `群内讨论要点：${joined}` : '',
    participants.size > 0 ? `参与人：${Array.from(participants).join('、')}` : '',
  ]
    .filter(Boolean)
    .join('\n');
  return {
    sourceKind: 'feishu_group',
    sourceRef: input.groupName,
    title,
    summary: joined.slice(0, 240) || title,
    participants: Array.from(participants),
    labels: ['feishu-group'],
    distilledPrompt,
    fetchedFromRemote: input.fetchedFromRemote,
  };
}

export function registerProjectDevTicketRoutes(app: Express, deps: ProjectDevTicketRouteDeps): void {
  const now = deps.now ?? (() => Date.now());
  const mode = deps.multiUser ? 'multi-user' : 'local';

  async function requireProjectRead(req: Request, res: Response) {
    res.setHeader('Cache-Control', 'no-store');
    const id = String(req.params.id ?? '');
    if (!isSafeId(id)) {
      sendApiError(res, 400, 'BAD_REQUEST', 'invalid project id');
      return null;
    }
    const project = deps.getProject(id);
    if (!project) {
      sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found');
      return null;
    }
    if (!(await deps.authorizeProjectRequest(req, res, project.id, { mode: 'read' }))) {
      return null;
    }
    return project;
  }

  async function requireProjectWrite(req: Request, res: Response) {
    res.setHeader('Cache-Control', 'no-store');
    const id = String(req.params.id ?? '');
    if (!isSafeId(id)) {
      sendApiError(res, 400, 'BAD_REQUEST', 'invalid project id');
      return null;
    }
    const project = deps.getProject(id);
    if (!project) {
      sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found');
      return null;
    }
    if (!(await deps.authorizeProjectRequest(req, res, project.id, { mode: 'write', capability: 'writeFiles' }))) {
      return null;
    }
    if (deps.enforceWriteFiles && !(await deps.enforceWriteFiles(req, res, project.id))) {
      return null;
    }
    return project;
  }

  function sendGitLabError(res: Response, err: unknown): void {
    if (err instanceof ProjectHistoryError) {
      sendApiError(
        res,
        err.status,
        err.code as ApiErrorCode,
        err.message,
        err.details ? { details: err.details as JsonValue, ...(err.details.retryable ? { retryable: true } : {}) } : undefined,
      );
      return;
    }
    sendApiError(res, 500, 'INTERNAL_ERROR', err instanceof Error ? err.message : 'GitLab operation failed');
  }

  function resolveHubFeishu(req: Request, res: Response): { target: HubTarget; viaCookie: boolean } | null {
    if (!deps.multiUser) {
      sendApiError(res, 404, 'NOT_AVAILABLE_IN_LOCAL_MODE', 'Feishu integration is available on a multi-user Design Loom server only');
      return null;
    }
    const outcome = deps.hubTargetFor(req);
    if (!outcome.ok) {
      sendApiError(res, outcome.status, outcome.code, outcome.message);
      return null;
    }
    if (!outcome.target.hub.feishu) {
      sendApiError(res, 404, 'FEISHU_NOT_CONFIGURED', 'this hub has no Feishu integration');
      return null;
    }
    return { target: outcome.target, viaCookie: outcome.principal.via === 'cookie' };
  }

  function sendHubFeishuError(res: Response, ctx: { target: HubTarget; viaCookie: boolean }, result: HubHttpResult): void {
    if (result.status === 401) {
      ctx.target.onUnauthorized();
      if (ctx.viaCookie) deps.clearSessionCookie(res);
    }
    const b = hubBody(result) as {
      error?: unknown;
      reason?: unknown;
      missing?: unknown;
      feishuCode?: unknown;
      retryAfterSec?: unknown;
    } | null;
    const rawCode = typeof b?.error === 'string' ? b.error : null;

    if (rawCode && !isHubUnavailable(result) && result.status !== 401) {
      if (Object.prototype.hasOwnProperty.call(FEISHU_TICKET_ERROR_CODES, rawCode)) {
        const spec = FEISHU_TICKET_ERROR_CODES[rawCode as FeishuTicketHubErrorCode];
        const details: Record<string, JsonValue> = {};
        if (typeof b?.reason === 'string') details.reason = b.reason.slice(0, 64);
        if (Array.isArray(b?.missing)) details.missing = b.missing.filter((m): m is string => typeof m === 'string').slice(0, 64);
        if (typeof b?.feishuCode === 'number') details.feishuCode = b.feishuCode;
        if (typeof b?.retryAfterSec === 'number' && Number.isFinite(b.retryAfterSec) && b.retryAfterSec > 0) {
          const secs = Math.ceil(b.retryAfterSec);
          details.retryAfterSec = secs;
          res.setHeader('Retry-After', String(secs));
        }
        sendApiError(res, spec.status, spec.code, `feishu: ${rawCode}`, {
          details,
          ...(spec.status === 503 || spec.status === 429 ? { retryable: true } : {}),
        });
        return;
      }
      if (Object.prototype.hasOwnProperty.call(FEISHU_LINK_ERROR_CODES, rawCode)) {
        const spec = FEISHU_LINK_ERROR_CODES[rawCode as FeishuHubErrorCode];
        sendApiError(res, spec.status, spec.code, `feishu: ${rawCode}`, spec.status === 503 ? { retryable: true } : {});
        return;
      }
    }

    const mapped = mapHubFailure(result, mode);
    sendApiError(res, mapped.status, mapped.code, mapped.message, {
      details: { ...mapped.details },
      ...(mapped.details.retryable ? { retryable: true } : {}),
    });
  }

  async function requireGitLabMutationContext(
    req: Request,
    res: Response,
    project: { id: string; metadata?: Record<string, unknown> | null },
    explicitProjectId?: number,
  ): Promise<{ actor: RunActor; gitlabProjectId: number } | null> {
    if (!deps.multiUser) {
      sendApiError(res, 409, 'GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE', 'GitLab issues require a multi-user Design Loom server');
      return null;
    }
    const boundId = boundGitLabProjectId(project.metadata);
    const gitlabProjectId =
      typeof explicitProjectId === 'number' && Number.isInteger(explicitProjectId) && explicitProjectId > 0
        ? explicitProjectId
        : boundId;
    if (!gitlabProjectId) {
      sendApiError(res, 404, 'PROJECT_NOT_GITLAB', 'this project is not linked to a GitLab repository');
      return null;
    }
    const actor = deps.runActorForRequest(req);
    if (!actor || !actor.gitlab) {
      sendApiError(res, 403, 'GITLAB_ACTOR_REQUIRED', 'a signed-in user with a GitLab identity is required');
      return null;
    }
    if (deps.requireGitLabScope && !(await deps.requireGitLabScope(req, res))) {
      return null;
    }
    return { actor, gitlabProjectId };
  }

  app.get('/api/projects/:id/dev-tickets', async (req, res) => {
    const project = await requireProjectRead(req, res);
    if (!project) return;
    const reqId = typeof req.query.reqId === 'string' && req.query.reqId.trim() ? req.query.reqId.trim() : undefined;
    const tickets = listDevTickets(deps.db, project.id, reqId).map(toDto);
    const body: DevTicketListResponse = { tickets };
    res.json(body);
  });

  app.post('/api/projects/:id/dev-tickets', async (req, res) => {
    const project = await requireProjectWrite(req, res);
    if (!project) return;
    const body = (req.body ?? {}) as Partial<CreateDevTicketRequest>;
    const provider = normalizeDevTicketProvider(body.provider);
    if (!provider) {
      return sendApiError(res, 400, 'VALIDATION_FAILED', 'provider must be gitlab_issue or feishu_project');
    }
    const reqId = typeof body.reqId === 'string' ? body.reqId.trim() : '';
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (!reqId || !title) {
      return sendApiError(res, 400, 'VALIDATION_FAILED', 'reqId and title are required');
    }
    const moduleTag: DevTicketModuleTag =
      body.moduleTag && VALID_MODULE_TAGS.has(body.moduleTag) ? body.moduleTag : 'backend';
    const versionLabel = String(parseVersionLabel(body.version));
    const description = typeof body.description === 'string' ? body.description.trim() : null;
    const titleI18n =
      body.titleI18n && typeof body.titleI18n.zh === 'string' && typeof body.titleI18n.en === 'string'
        ? JSON.stringify({ zh: body.titleI18n.zh, en: body.titleI18n.en })
        : null;
    const timestamp = now();

    if (provider === 'gitlab_issue') {
      const ctx = await requireGitLabMutationContext(req, res, project, body.gitlabProjectId);
      if (!ctx) return;
      const inputLabels = Array.isArray(body.labels)
        ? body.labels.map((l) => String(l).trim()).filter(Boolean)
        : [];
      const labels = Array.from(new Set([...inputLabels, moduleTag, 'status::todo'])).join(',');
      try {
        const issue = await deps.gitlabLease.withGitLabToken(
          ctx.actor,
          { operation: 'api', projectId: project.id },
          (lease, retry) =>
            deps.gitlabApi.createIssue(
              lease.token,
              ctx.gitlabProjectId,
              { title, ...(description ? { description } : {}), labels },
              retry,
            ),
        );
        const status = statusFromGitLabIssue(issue);
        const row: DevTicketRow = {
          id: `dt_${randomUUID()}`,
          projectId: project.id,
          reqId,
          versionLabel,
          provider: 'gitlab_issue',
          moduleTag,
          key: `#${issue.iid}`,
          externalId: String(issue.iid),
          title: issue.title || title,
          titleJson: titleI18n,
          description: issue.description ?? description,
          url: issue.web_url,
          status,
          externalStatus: externalStatusFor('gitlab_issue', status),
          syncDirection: 'pushed',
          gitlabProjectId: ctx.gitlabProjectId,
          gitlabIssueIid: issue.iid,
          createdBy: ctx.actor.hubUserId,
          createdAt: timestamp,
          syncedAt: timestamp,
        };
        insertDevTicket(deps.db, row);
        deps.emitProjectEvent?.(project.id, { type: 'project-metadata-changed', projectId: project.id, at: timestamp });
        const resp: DevTicketResponse = { ticket: toDto(row) };
        res.status(201).json(resp);
        return;
      } catch (err) {
        sendGitLabError(res, err);
        return;
      }
    }

    const hubCtx = resolveHubFeishu(req, res);
    if (!hubCtx) return;
    const result = await hubCtx.target.hub.feishu!(hubCtx.target.controlKey, {
      method: 'POST',
      path: '/tickets',
      body: {
        summary: title,
        ...(description ? { description } : {}),
      },
    });
    if (!is2xx(result)) {
      sendHubFeishuError(res, hubCtx, result);
      return;
    }
    const created = hubBody(result) as {
      externalId?: unknown;
      key?: unknown;
      title?: unknown;
      url?: unknown;
      status?: unknown;
    } | null;
    const externalId = typeof created?.externalId === 'string' && created.externalId ? created.externalId : '';
    if (!externalId) {
      return sendApiError(res, 502, 'FEISHU_UNAVAILABLE', 'Hub returned no Feishu ticket identifier');
    }
    const status: DevTicketStatus = created?.status === 'done' ? 'done' : 'todo';
    const row: DevTicketRow = {
      id: `dt_${randomUUID()}`,
      projectId: project.id,
      reqId,
      versionLabel,
      provider: 'feishu_project',
      moduleTag,
      key: typeof created?.key === 'string' && created.key ? created.key : externalId,
      externalId,
      title: typeof created?.title === 'string' && created.title ? created.title : title,
      titleJson: titleI18n,
      description,
      url: typeof created?.url === 'string' ? created.url : null,
      status,
      externalStatus: externalStatusFor('feishu_project', status),
      syncDirection: 'pushed',
      gitlabProjectId: null,
      gitlabIssueIid: null,
      createdBy: hubCtx.target.hubUserId,
      createdAt: timestamp,
      syncedAt: timestamp,
    };
    insertDevTicket(deps.db, row);
    deps.emitProjectEvent?.(project.id, { type: 'project-metadata-changed', projectId: project.id, at: timestamp });
    const resp: DevTicketResponse = { ticket: toDto(row) };
    res.status(201).json(resp);
  });

  app.post('/api/projects/:id/dev-tickets/:ticketId/sync', async (req, res) => {
    const project = await requireProjectWrite(req, res);
    if (!project) return;
    const ticketId = String(req.params.ticketId ?? '').trim();
    if (!ticketId) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'invalid ticket id');
    }
    const existing = getDevTicket(deps.db, project.id, ticketId);
    if (!existing) {
      return sendApiError(res, 404, 'DEV_TICKET_NOT_FOUND', 'dev ticket not found');
    }
    const body = (req.body ?? {}) as Partial<SyncDevTicketRequest>;
    if (body.direction !== 'push' && body.direction !== 'pull') {
      return sendApiError(res, 400, 'VALIDATION_FAILED', 'direction must be push or pull');
    }
    if (body.direction === 'push' && (!body.status || !VALID_STATUSES.has(body.status))) {
      return sendApiError(res, 400, 'VALIDATION_FAILED', 'status is required when direction is push');
    }
    const timestamp = now();

    if (existing.provider === 'gitlab_issue') {
      const ctx = await requireGitLabMutationContext(req, res, project, existing.gitlabProjectId ?? undefined);
      if (!ctx) return;
      if (!existing.gitlabIssueIid) {
        return sendApiError(res, 409, 'PROJECT_NOT_GITLAB', 'ticket has no GitLab issue iid');
      }
      try {
        let issue: GitLabIssue | null;
        if (body.direction === 'pull') {
          issue = await deps.gitlabLease.withGitLabToken(
            ctx.actor,
            { operation: 'api', projectId: project.id },
            (lease, retry) => deps.gitlabApi.getIssue(lease.token, ctx.gitlabProjectId, existing.gitlabIssueIid!, retry),
          );
          if (!issue) {
            return sendApiError(res, 404, 'GITLAB_ISSUE_NOT_FOUND', 'GitLab issue no longer exists');
          }
          const pulledStatus = statusFromGitLabIssue(issue);
          const updated = updateDevTicketSync(deps.db, project.id, existing.id, {
            status: pulledStatus,
            externalStatus: externalStatusFor('gitlab_issue', pulledStatus),
            syncDirection: 'pulled',
            title: issue.title || existing.title,
            url: issue.web_url || existing.url,
            syncedAt: timestamp,
          })!;
          deps.emitProjectEvent?.(project.id, { type: 'project-metadata-changed', projectId: project.id, at: timestamp });
          const resp: DevTicketResponse = { ticket: toDto(updated) };
          res.json(resp);
          return;
        }

        const nextStatus = body.status!;
        const current = await deps.gitlabLease.withGitLabToken(
          ctx.actor,
          { operation: 'api', projectId: project.id },
          (lease, retry) => deps.gitlabApi.getIssue(lease.token, ctx.gitlabProjectId, existing.gitlabIssueIid!, retry),
        );
        if (!current) {
          return sendApiError(res, 404, 'GITLAB_ISSUE_NOT_FOUND', 'GitLab issue no longer exists');
        }
        const preservedLabels = (current.labels ?? []).filter((l) => !l.toLowerCase().startsWith('status::'));
        const nextLabels = Array.from(new Set([...preservedLabels, statusLabelFor(nextStatus)])).join(',');
        const pushed = await deps.gitlabLease.withGitLabToken(
          ctx.actor,
          { operation: 'api', projectId: project.id },
          (lease, retry) =>
            deps.gitlabApi.updateIssue(
              lease.token,
              ctx.gitlabProjectId,
              existing.gitlabIssueIid!,
              {
                labels: nextLabels,
                state_event: nextStatus === 'done' ? 'close' : 'reopen',
              },
              retry,
            ),
        );
        const updated = updateDevTicketSync(deps.db, project.id, existing.id, {
          status: nextStatus,
          externalStatus: externalStatusFor('gitlab_issue', nextStatus),
          syncDirection: 'pushed',
          url: pushed.web_url || existing.url,
          syncedAt: timestamp,
        })!;
        deps.emitProjectEvent?.(project.id, { type: 'project-metadata-changed', projectId: project.id, at: timestamp });
        const resp: DevTicketResponse = { ticket: toDto(updated) };
        res.json(resp);
        return;
      } catch (err) {
        sendGitLabError(res, err);
        return;
      }
    }

    const hubCtx = resolveHubFeishu(req, res);
    if (!hubCtx) return;
    const result =
      body.direction === 'pull'
        ? await hubCtx.target.hub.feishu!(hubCtx.target.controlKey, {
            method: 'GET',
            path: `/tickets/${encodeURIComponent(existing.externalId)}`,
          })
        : await hubCtx.target.hub.feishu!(hubCtx.target.controlKey, {
            method: 'PATCH',
            path: `/tickets/${encodeURIComponent(existing.externalId)}`,
            body: { status: body.status },
          });
    if (!is2xx(result)) {
      sendHubFeishuError(res, hubCtx, result);
      return;
    }
    const remote = hubBody(result) as { status?: unknown; title?: unknown; url?: unknown } | null;
    const nextStatus: DevTicketStatus =
      body.direction === 'push'
        ? body.status!
        : remote?.status === 'done'
          ? 'done'
          : existing.status === 'done'
            ? 'todo'
            : existing.status;
    const updated = updateDevTicketSync(deps.db, project.id, existing.id, {
      status: nextStatus,
      externalStatus: externalStatusFor('feishu_project', nextStatus),
      syncDirection: body.direction === 'pull' ? 'pulled' : 'pushed',
      ...(typeof remote?.title === 'string' && remote.title ? { title: remote.title } : {}),
      ...(typeof remote?.url === 'string' ? { url: remote.url } : {}),
      syncedAt: timestamp,
    })!;
    deps.emitProjectEvent?.(project.id, { type: 'project-metadata-changed', projectId: project.id, at: timestamp });
    const resp: DevTicketResponse = { ticket: toDto(updated) };
    res.json(resp);
  });

  app.post('/api/projects/:id/dev-tickets/import', async (req, res) => {
    const project = await requireProjectRead(req, res);
    if (!project) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const sourceKind = body.sourceKind;

    if (sourceKind === 'gitlab_issue') {
      const rawRef = typeof body.issueRefOrUrl === 'string' ? body.issueRefOrUrl.trim() : '';
      if (!rawRef) {
        return sendApiError(res, 400, 'VALIDATION_FAILED', 'issueRefOrUrl is required');
      }
      const gitlabUrl = deps.gitlabUrl();
      const parsed = parseGitLabReference(rawRef, { gitlabUrl });
      let targetRepo: number | string | null = null;
      let iid: number | null = null;

      if (parsed.ok && parsed.target.kind === 'issue') {
        targetRepo = parsed.repo.by === 'id' ? parsed.repo.id : parsed.repo.by === 'path' ? parsed.repo.path : null;
        iid = parsed.target.iid;
      } else {
        const bareIssue = /^#?(\d{1,9})$/u.exec(rawRef);
        if (bareIssue) {
          iid = Number(bareIssue[1]);
          const explicitProj =
            typeof body.gitlabProjectId === 'number' && Number.isInteger(body.gitlabProjectId) && body.gitlabProjectId > 0
              ? body.gitlabProjectId
              : null;
          targetRepo = explicitProj ?? (boundGitLabProjectId(project.metadata));
        } else if (!parsed.ok && parsed.reason === 'host') {
          if (!gitlabUrl) {
            return sendApiError(res, 409, 'GITLAB_HOST_NOT_CONFIGURED', 'no GitLab instance URL is configured');
          }
          return sendApiError(res, 400, 'BAD_REQUEST', 'issue URL host does not match the configured GitLab instance');
        }
      }

      const actor = deps.runActorForRequest(req);
      const canFetchRemote = Boolean(deps.multiUser && actor?.gitlab && targetRepo !== null && iid !== null);
      if (canFetchRemote) {
        if (deps.requireGitLabScope && !(await deps.requireGitLabScope(req, res))) return;
        try {
          const issue = await deps.gitlabLease.withGitLabToken(
            actor!,
            { operation: 'api', projectId: project.id },
            (lease, retry) => deps.gitlabApi.getIssue(lease.token, targetRepo!, iid!, retry),
          );
          if (!issue) {
            return sendApiError(res, 404, 'GITLAB_ISSUE_NOT_FOUND', `GitLab issue #${iid} was not found`);
          }
          res.json(
            distillGitLabIssue({
              sourceRef: `GitLab Issue #${issue.iid}`,
              sourceUrl: issue.web_url,
              title: issue.title,
              body: issue.description ?? '',
              labels: Array.isArray(issue.labels) ? issue.labels : [],
              fetchedFromRemote: true,
            }),
          );
          return;
        } catch (err) {
          sendGitLabError(res, err);
          return;
        }
      }

      const suppliedTitle = typeof body.title === 'string' ? body.title.trim() : '';
      const suppliedBody = typeof body.body === 'string' ? body.body.trim() : '';
      if (suppliedTitle || suppliedBody) {
        const labels = Array.isArray(body.labels) ? body.labels.map((l) => String(l)) : [];
        res.json(
          distillGitLabIssue({
            sourceRef: iid ? `GitLab Issue #${iid}` : rawRef,
            title: suppliedTitle || (iid ? `GitLab Issue #${iid}` : rawRef),
            body: suppliedBody || suppliedTitle,
            labels,
            fetchedFromRemote: false,
          }),
        );
        return;
      }

      if (!deps.multiUser) {
        return sendApiError(res, 409, 'GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE', 'fetching remote GitLab issues requires a multi-user server or supplied issue text');
      }
      if (!actor || !actor.gitlab) {
        return sendApiError(res, 403, 'GITLAB_ACTOR_REQUIRED', 'a signed-in GitLab user is required to fetch issues');
      }
      if (targetRepo === null || iid === null) {
        return sendApiError(res, 400, 'VALIDATION_FAILED', 'provide a valid GitLab issue URL, group/project#iid, or #iid on a GitLab-backed project');
      }
      return sendApiError(res, 404, 'PROJECT_NOT_GITLAB', 'project is not linked to GitLab');
    }

    if (sourceKind === 'feishu_group') {
      const groupName = typeof body.groupName === 'string' ? body.groupName.trim() : '';
      const chatId = typeof body.chatId === 'string' ? body.chatId.trim() : '';
      const topicHint = typeof body.topicHint === 'string' ? body.topicHint.trim() : undefined;
      const messagesText = typeof body.messagesText === 'string' ? body.messagesText.trim() : '';

      if (chatId) {
        const hubCtx = resolveHubFeishu(req, res);
        if (!hubCtx) return;
        const result = await hubCtx.target.hub.feishu!(hubCtx.target.controlKey, {
          method: 'POST',
          path: '/im/messages',
          body: { chatId, pageSize: 30 },
        });
        if (!is2xx(result)) {
          sendHubFeishuError(res, hubCtx, result);
          return;
        }
        const b = hubBody(result) as { items?: Array<{ senderId?: string | null; text?: string }> } | null;
        const items = Array.isArray(b?.items) ? b!.items : [];
        const lines = items
          .map((item) => {
            const text = typeof item.text === 'string' ? item.text.trim() : '';
            if (!text) return '';
            return item.senderId && !text.includes(':') && !text.includes('：') ? `${item.senderId}: ${text}` : text;
          })
          .filter(Boolean);
        res.json(
          distillFeishuGroupMessages({
            groupName: groupName || chatId,
            lines,
            ...(topicHint === undefined ? {} : { topicHint }),
            fetchedFromRemote: true,
          }),
        );
        return;
      }

      if (!groupName || !messagesText) {
        return sendApiError(res, 400, 'VALIDATION_FAILED', 'provide either chatId or both groupName and messagesText');
      }
      res.json(
        distillFeishuGroupMessages({
          groupName,
          lines: messagesText.split(/\r?\n/u),
          ...(topicHint === undefined ? {} : { topicHint }),
          fetchedFromRemote: false,
        }),
      );
      return;
    }

    return sendApiError(res, 400, 'VALIDATION_FAILED', 'sourceKind must be gitlab_issue or feishu_group');
  });

  // Ensure server-persisted project repo mapping table exists (shared across team members).
  deps.db.exec(`
    CREATE TABLE IF NOT EXISTS project_repo_mappings (
      project_id TEXT PRIMARY KEY,
      mapping_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);

  app.get('/api/projects/:id/repo-mapping', async (req, res) => {
    const project = await requireProjectRead(req, res);
    if (!project) return;
    const row = deps.db
      .prepare('SELECT mapping_json FROM project_repo_mappings WHERE project_id = ?')
      .get(project.id) as { mapping_json?: string } | undefined;
    if (!row?.mapping_json) {
      res.json({ mapping: null });
      return;
    }
    try {
      res.json({ mapping: JSON.parse(row.mapping_json) });
    } catch {
      res.json({ mapping: null });
    }
  });

  app.put('/api/projects/:id/repo-mapping', async (req, res) => {
    const project = await requireProjectWrite(req, res);
    if (!project) return;
    const body = (req.body ?? {}) as { mapping?: unknown };
    const raw = body.mapping;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return sendApiError(res, 400, 'VALIDATION_FAILED', 'mapping object is required');
    }
    const candidate = raw as Record<string, unknown>;
    const normalizeEntry = (entry: unknown): { projectId: number; label: string } | null => {
      if (!entry || typeof entry !== 'object') return null;
      const rec = entry as Record<string, unknown>;
      const pid = typeof rec.projectId === 'number' && Number.isSafeInteger(rec.projectId) && rec.projectId > 0
        ? rec.projectId
        : null;
      if (!pid) return null;
      const label = typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim().slice(0, 160) : `#${pid}`;
      return { projectId: pid, label };
    };
    const qaMode =
      candidate.qaMode === 'custom' || candidate.qaMode === 'reuse_frontend' || candidate.qaMode === 'reuse_backend'
        ? candidate.qaMode
        : 'reuse_frontend';
    const normalized: ProjectRepoMapping = {
      frontend: normalizeEntry(candidate.frontend),
      backend: normalizeEntry(candidate.backend),
      qaMode,
      qa: normalizeEntry(candidate.qa),
    };
    const timestamp = now();
    deps.db
      .prepare(
        `INSERT INTO project_repo_mappings (project_id, mapping_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET mapping_json = excluded.mapping_json, updated_at = excluded.updated_at`,
      )
      .run(project.id, JSON.stringify(normalized), timestamp);
    deps.emitProjectEvent?.(project.id, { type: 'project-metadata-changed', projectId: project.id, at: timestamp });
    res.json({ mapping: normalized });
  });

  // Server-persisted project memory application preferences (shared across team members).
  deps.db.exec(`
    CREATE TABLE IF NOT EXISTS project_memory_preferences (
      project_id TEXT PRIMARY KEY,
      disabled_ids_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);

  app.get('/api/projects/:id/memory-preferences', async (req, res) => {
    const project = await requireProjectRead(req, res);
    if (!project) return;
    const row = deps.db
      .prepare('SELECT disabled_ids_json FROM project_memory_preferences WHERE project_id = ?')
      .get(project.id) as { disabled_ids_json?: string } | undefined;
    if (!row?.disabled_ids_json) {
      res.json({ disabledIds: [] });
      return;
    }
    try {
      const parsed = JSON.parse(row.disabled_ids_json);
      const disabledIds = Array.isArray(parsed)
        ? parsed.filter((x): x is string => typeof x === 'string')
        : [];
      res.json({ disabledIds });
    } catch {
      res.json({ disabledIds: [] });
    }
  });

  app.put('/api/projects/:id/memory-preferences', async (req, res) => {
    const project = await requireProjectWrite(req, res);
    if (!project) return;
    const body = (req.body ?? {}) as { disabledIds?: unknown };
    if (!Array.isArray(body.disabledIds)) {
      return sendApiError(res, 400, 'VALIDATION_FAILED', 'disabledIds array is required');
    }
    const disabledIds = Array.from(
      new Set(body.disabledIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 500)),
    );
    const timestamp = now();
    deps.db
      .prepare(
        `INSERT INTO project_memory_preferences (project_id, disabled_ids_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET disabled_ids_json = excluded.disabled_ids_json, updated_at = excluded.updated_at`,
      )
      .run(project.id, JSON.stringify(disabledIds), timestamp);
    deps.emitProjectEvent?.(project.id, { type: 'project-metadata-changed', projectId: project.id, at: timestamp });
    res.json({ disabledIds });
  });
}
