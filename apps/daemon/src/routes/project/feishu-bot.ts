/**
 * Project Feishu Bot configuration & notification delivery routes:
 *
 *   GET  /api/projects/:id/feishu-bot
 *   PUT  /api/projects/:id/feishu-bot
 *   POST /api/projects/:id/feishu-bot/notify
 *   GET  /api/projects/:id/feishu-bot/notifications
 */
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Express, Request, Response } from 'express';
import {
  requirementsPageLink,
  type FeishuBotConfigDto,
  type FeishuBotEventType,
  type FeishuNotificationDto,
  type FeishuNotificationListResponse,
  type IntegrationLocalizedText,
  type RequirementsConfirmResponse,
  type RequirementsPagesResponse,
  type SendFeishuBotNotificationRequest,
  type SendFeishuBotNotificationResponse,
  type UpdateFeishuBotConfigRequest,
} from '@open-design/contracts';

import type { HubHttpResult } from '../../auth/hub-client.js';
import type { HubTargetOutcome } from '../../auth/hub-target.js';
import type { RunActor } from '../../auth/principal.js';
import type { AuthorizeProjectRequest } from '../../collab/project-request-authority.js';
import {
  getFeishuBotConfig,
  insertFeishuNotification,
  listFeishuNotifications,
  upsertFeishuBotConfig,
  type FeishuBotConfigRow,
  type FeishuNotificationRow,
} from '../../db.js';
import { sendApiError } from '../../http/api-errors.js';
import { isSafeId } from '../../projects.js';

export interface ProjectFeishuBotRouteDeps {
  multiUser: boolean;
  db: Database.Database;
  getProject: (id: string) => { id: string; metadata?: Record<string, unknown> | null } | null | undefined;
  authorizeProjectRequest: AuthorizeProjectRequest;
  runActorForRequest: (req: Request) => RunActor | null;
  hubTargetFor: (req: Request) => HubTargetOutcome;
  clearSessionCookie: (res: Response) => void;
  emitProjectEvent?: (projectId: string, payload: Record<string, unknown>) => void;
  now?: () => number;
}

const VALID_EVENTS = new Set<FeishuBotEventType>([
  'review_ready',
  'prototype_outdated',
  'comment_mention',
  'bot_intake',
  'test',
]);
const CHAT_ID_PATTERN = /^oc_[A-Za-z0-9_-]{1,128}$/u;
const HOOK_PATH_PREFIX = '/open-apis/bot/v2/hook/';

function parseEvents(raw: string): FeishuBotEventType[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return ['review_ready', 'prototype_outdated', 'comment_mention'];
    return parsed.filter((e): e is FeishuBotEventType => typeof e === 'string' && VALID_EVENTS.has(e as FeishuBotEventType));
  } catch {
    return ['review_ready', 'prototype_outdated', 'comment_mention'];
  }
}

function defaultConfig(projectId: string): FeishuBotConfigDto {
  return {
    projectId,
    enabled: false,
    configured: false,
    webhookUrl: null,
    webhookSecretSet: false,
    chatId: null,
    events: ['review_ready', 'prototype_outdated', 'comment_mention'],
    notifyOnReviewReady: true,
    notifyOnPrototypeOutdated: true,
    notifyOnCommentMention: true,
    enableBotChatCommand: false,
    updatedAt: null,
  };
}

function toConfigDto(row: FeishuBotConfigRow | null, projectId: string): FeishuBotConfigDto {
  if (!row) return defaultConfig(projectId);
  return {
    projectId: row.projectId,
    enabled: row.enabled,
    configured: Boolean(row.webhookUrl || row.chatId),
    webhookUrl: null,
    webhookSecretSet: Boolean(row.webhookSecret),
    chatId: row.chatId,
    events: parseEvents(row.eventsJson),
    notifyOnReviewReady: row.notifyOnReviewReady,
    notifyOnPrototypeOutdated: row.notifyOnPrototypeOutdated,
    notifyOnCommentMention: row.notifyOnCommentMention,
    enableBotChatCommand: row.enableBotChatCommand,
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}

function parseLocalized(raw: string | null): IntegrationLocalizedText | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<IntegrationLocalizedText>;
    if (typeof parsed.zh === 'string' && typeof parsed.en === 'string') {
      return { zh: parsed.zh, en: parsed.en };
    }
  } catch {
    // ignore malformed json
  }
  return undefined;
}

function toNotificationDto(row: FeishuNotificationRow): FeishuNotificationDto {
  const titleI18n = parseLocalized(row.titleJson);
  const summaryI18n = parseLocalized(row.summaryJson);
  return {
    id: row.id,
    projectId: row.projectId,
    eventType: (VALID_EVENTS.has(row.eventType as FeishuBotEventType) ? row.eventType : 'test') as FeishuBotEventType,
    title: row.title,
    ...(titleI18n ? { titleI18n } : {}),
    body: row.body,
    ...(summaryI18n ? { summaryI18n } : {}),
    target: row.target,
    status: row.status,
    error: row.error,
    createdAt: new Date(row.createdAt).toISOString(),
  };
}

function validateWebhookUrl(raw: string): string | null {
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== 'https:') return null;
    if (!url.pathname.startsWith(HOOK_PATH_PREFIX) || url.pathname.length <= HOOK_PATH_PREFIX.length) {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

function isEventEnabled(config: FeishuBotConfigDto, eventType: FeishuBotEventType): boolean {
  if (!config.enabled) return false;
  switch (eventType) {
    case 'review_ready':
      return config.notifyOnReviewReady;
    case 'prototype_outdated':
      return config.notifyOnPrototypeOutdated;
    case 'comment_mention':
      return config.notifyOnCommentMention;
    case 'bot_intake':
      return config.enableBotChatCommand;
    case 'test':
      return true;
  }
}

export function feishuCommentSyncEnabled(db: Database.Database, projectId: string): boolean {
  const config = getFeishuBotConfig(db, projectId);
  return Boolean(config?.enabled && config.notifyOnCommentMention && parseEvents(config.eventsJson).includes('comment_mention'));
}

function extractHubError(result: HubHttpResult): string {
  if ('error' in result) return result.error === 'timeout' ? 'hub_timeout' : 'hub_network_error';
  const body = (result as { body: unknown }).body;
  if (body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string') {
    return (body as { error: string }).error;
  }
  return `hub_http_${result.status}`;
}

type FeishuBotDeliveryDeps = Pick<ProjectFeishuBotRouteDeps,
  'multiUser' | 'db' | 'hubTargetFor' | 'clearSessionCookie' | 'emitProjectEvent' | 'now'>;

async function deliverNotification(
  deps: FeishuBotDeliveryDeps, req: Request, res: Response | null, projectId: string, body: SendFeishuBotNotificationRequest,
): Promise<SendFeishuBotNotificationResponse> {
  const { eventType, title, body: textBody } = body;
  const row = getFeishuBotConfig(deps.db, projectId);
  const configDto = toConfigDto(row, projectId);
  const timestamp = deps.now?.() ?? Date.now();
  const targetDisplay = row?.chatId ?? (row?.webhookUrl ? 'webhook' : null);
  const titleJson =
    body.titleI18n && typeof body.titleI18n.zh === 'string' && typeof body.titleI18n.en === 'string'
      ? JSON.stringify({ zh: body.titleI18n.zh, en: body.titleI18n.en })
      : null;
  const summaryJson =
    body.summaryI18n && typeof body.summaryI18n.zh === 'string' && typeof body.summaryI18n.en === 'string'
      ? JSON.stringify({ zh: body.summaryI18n.zh, en: body.summaryI18n.en })
      : null;

  const record = (
    status: FeishuNotificationRow['status'],
    delivered: boolean,
    error: string | null,
    reason?: string,
  ): SendFeishuBotNotificationResponse => {
    const notif: FeishuNotificationRow = {
      id: `fn_${randomUUID()}`,
      projectId,
      eventType,
      title,
      titleJson,
      body: textBody,
      summaryJson,
      target: targetDisplay,
      status,
      error,
      createdAt: timestamp,
    };
    insertFeishuNotification(deps.db, notif);
    deps.emitProjectEvent?.(projectId, { type: 'project-metadata-changed', projectId, at: timestamp });
    return {
      notification: toNotificationDto(notif),
      delivered,
      ...(reason ? { reason } : {}),
    };
  };

  if (!isEventEnabled(configDto, eventType)) {
    return record('disabled', false, 'Feishu bot or event trigger is disabled', 'disabled');
  }

  const effectiveWebhook = row?.webhookUrl ?? null;
  const effectiveChatId = row?.chatId ?? null;
  if (!effectiveWebhook && !effectiveChatId) {
    return record('unconfigured', false, 'No Feishu webhook URL or chat ID configured', 'feishu_bot_unconfigured');
  }

  if (!deps.multiUser) {
    return record('unconfigured', false, 'Feishu bot delivery requires a multi-user Hub', 'not_available_in_local_mode');
  }
  const outcome = deps.hubTargetFor(req);
  if (!outcome.ok) {
    return record('unconfigured', false, outcome.message, outcome.code);
  }
  if (!outcome.target.hub.feishu) {
    return record('unconfigured', false, 'Hub has no Feishu bot integration configured', 'feishu_not_configured');
  }

  const result = await outcome.target.hub.feishu(outcome.target.controlKey, {
    method: 'POST',
    path: '/bot/notify',
    body: {
      channel: effectiveWebhook ? 'webhook' : 'app',
      ...(effectiveWebhook ? { webhookUrl: effectiveWebhook } : {}),
      ...(row?.webhookSecret ? { webhookSecret: row.webhookSecret } : {}),
      ...(effectiveChatId ? { chatId: effectiveChatId } : {}),
      eventType,
      title,
      summary: textBody,
      ...(typeof body.actionUrl === 'string' && body.actionUrl.trim() ? { actionUrl: body.actionUrl.trim() } : {}),
    },
  });

  if (result.status >= 200 && result.status < 300) {
    return record('sent', true, null);
  }
  if (result.status === 401) {
    outcome.target.onUnauthorized();
    if (outcome.principal.via === 'cookie' && res) deps.clearSessionCookie(res);
  }
  const errCode = extractHubError(result);
  const status = errCode === 'feishu_bot_unconfigured' || errCode === 'feishu_not_configured' ? 'unconfigured' : 'failed';
  return record(status, false, errCode, errCode);
}

export async function notifyWorkbenchRequirementOutcome(
  deps: FeishuBotDeliveryDeps & { publicOrigin?: string | null },
  req: Request,
  projectId: string,
  result: RequirementsConfirmResponse,
  readPages: () => Promise<RequirementsPagesResponse>,
): Promise<void> {
  if (!deps.multiUser || result.outcome === 'pending') return;
  const config = toConfigDto(getFeishuBotConfig(deps.db, projectId), projectId);
  const { version, status } = result;
  const comparePath = `/projects/${encodeURIComponent(projectId)}/req/${encodeURIComponent(status.reqId)}?mode=compare&version=${version}`;
  const actionUrl = deps.publicOrigin ? new URL(comparePath, deps.publicOrigin).href : null;
  const action = actionUrl ? { actionUrl } : {};
  const deliveries: Promise<unknown>[] = [];
  if (config.events.includes('review_ready') && isEventEnabled(config, 'review_ready')) {
    const titleI18n = { zh: `需求 v${version} · ${status.title}`, en: `Requirement v${version} · ${status.title}` };
    const summaryI18n = result.outcome === 'in_review'
      ? { zh: '需求版本已提交评审。', en: 'The requirement version was submitted for review.' }
      : { zh: '需求版本已确认。', en: 'The requirement version was confirmed.' };
    deliveries.push(deliverNotification(deps, req, null, projectId, {
      eventType: 'review_ready', title: titleI18n.zh, titleI18n, body: summaryI18n.zh, summaryI18n,
      ...action,
    }));
  }
  if (result.outcome === 'confirmed' && config.events.includes('prototype_outdated') && isEventEnabled(config, 'prototype_outdated')) {
    deliveries.push(readPages().then(({ pages }) => {
      const confirmed = status.versions.find((item) => item.version === version
        && (item.state === 'current' || item.state === 'superseded'));
      if (!confirmed) return;
      const previous = status.versions.find((item) => item.version < version && item.state === 'superseded') ?? null;
      const staleCount = pages.filter((page) => !page.archived
        && requirementsPageLink(page.file, page.designedFrom, confirmed).state === 'stale'
        && requirementsPageLink(page.file, page.designedFrom, previous).state !== 'stale').length;
      if (staleCount === 0) return;
      const titleI18n = { zh: `原型待更新 · ${status.title}`, en: `Prototypes need updates · ${status.title}` };
      const summaryI18n = {
        zh: `需求确认至 v${version} 后，有 ${staleCount} 个关联原型需要更新。`,
        en: `${staleCount} linked prototype ${staleCount === 1 ? 'page needs' : 'pages need'} updates after confirmation of v${version}.`,
      };
      return deliverNotification(deps, req, null, projectId, {
        eventType: 'prototype_outdated', title: titleI18n.zh, titleI18n, body: summaryI18n.zh, summaryI18n,
        ...action,
      });
    }));
  }
  await Promise.all(deliveries);
}

export function registerProjectFeishuBotRoutes(app: Express, deps: ProjectFeishuBotRouteDeps): void {
  const now = deps.now ?? (() => Date.now());

  async function requireProject(req: Request, res: Response, mode: 'read' | 'write') {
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
    const ok = await deps.authorizeProjectRequest(
      req,
      res,
      project.id,
      mode === 'read' ? { mode: 'read' } : { mode: 'write', capability: 'rename' },
    );
    if (!ok) return null;
    return project;
  }

  app.get('/api/projects/:id/feishu-bot', async (req, res) => {
    const project = await requireProject(req, res, 'read');
    if (!project) return;
    const row = getFeishuBotConfig(deps.db, project.id);
    res.json(toConfigDto(row, project.id));
  });

  app.put('/api/projects/:id/feishu-bot', async (req, res) => {
    const project = await requireProject(req, res, 'write');
    if (!project) return;
    const body = (req.body ?? {}) as UpdateFeishuBotConfigRequest;
    const existing = getFeishuBotConfig(deps.db, project.id);

    let webhookUrl = existing?.webhookUrl ?? null;
    if (body.webhookUrl !== undefined) {
      if (body.webhookUrl === null || body.webhookUrl === '') {
        webhookUrl = null;
      } else if (typeof body.webhookUrl === 'string') {
        const validated = validateWebhookUrl(body.webhookUrl);
        if (!validated) {
          return sendApiError(res, 400, 'FEISHU_BOT_INVALID_WEBHOOK', 'webhookUrl must be an https://.../open-apis/bot/v2/hook/... URL');
        }
        webhookUrl = validated;
      } else {
        return sendApiError(res, 400, 'VALIDATION_FAILED', 'invalid webhookUrl');
      }
    }

    let webhookSecret = existing?.webhookSecret ?? null;
    if (body.webhookSecret !== undefined) {
      if (body.webhookSecret === null || body.webhookSecret === '') {
        webhookSecret = null;
      } else if (typeof body.webhookSecret === 'string') {
        webhookSecret = body.webhookSecret.trim();
      } else {
        return sendApiError(res, 400, 'VALIDATION_FAILED', 'invalid webhookSecret');
      }
    }

    let chatId = existing?.chatId ?? null;
    if (body.chatId !== undefined) {
      if (body.chatId === null || body.chatId === '') {
        chatId = null;
      } else if (typeof body.chatId === 'string' && CHAT_ID_PATTERN.test(body.chatId.trim())) {
        chatId = body.chatId.trim();
      } else {
        return sendApiError(res, 400, 'VALIDATION_FAILED', 'chatId must match oc_...');
      }
    }

    const notifyOnReviewReady =
      typeof body.notifyOnReviewReady === 'boolean' ? body.notifyOnReviewReady : existing?.notifyOnReviewReady ?? true;
    const notifyOnPrototypeOutdated =
      typeof body.notifyOnPrototypeOutdated === 'boolean'
        ? body.notifyOnPrototypeOutdated
        : existing?.notifyOnPrototypeOutdated ?? true;
    const notifyOnCommentMention =
      typeof body.notifyOnCommentMention === 'boolean'
        ? body.notifyOnCommentMention
        : existing?.notifyOnCommentMention ?? true;
    const enableBotChatCommand =
      typeof body.enableBotChatCommand === 'boolean' ? body.enableBotChatCommand : existing?.enableBotChatCommand ?? false;

    const events = Array.isArray(body.events)
      ? body.events.filter((e): e is FeishuBotEventType => typeof e === 'string' && VALID_EVENTS.has(e as FeishuBotEventType))
      : existing
        ? parseEvents(existing.eventsJson)
        : (['review_ready', 'prototype_outdated', 'comment_mention'] as FeishuBotEventType[]);

    const actor = deps.runActorForRequest(req);
    const timestamp = now();
    try {
      const saved = upsertFeishuBotConfig(deps.db, {
        projectId: project.id,
        enabled: typeof body.enabled === 'boolean' ? body.enabled : existing?.enabled ?? false,
        webhookUrl,
        webhookSecret,
        chatId,
        eventsJson: JSON.stringify(events),
        notifyOnReviewReady,
        notifyOnPrototypeOutdated,
        notifyOnCommentMention,
        enableBotChatCommand,
        updatedBy: actor?.hubUserId ?? null,
        updatedAt: timestamp,
      });
      deps.emitProjectEvent?.(project.id, { type: 'project-metadata-changed', projectId: project.id, at: timestamp });
      res.json(toConfigDto(saved, project.id));
    } catch (error) {
      if ((error as { code?: string })?.code === 'SQLITE_CONSTRAINT_UNIQUE') {
        return sendApiError(res, 409, 'CONFLICT', 'This Feishu group is already bound to a project for intake.');
      }
      throw error;
    }
  });

  app.post('/api/projects/:id/feishu-bot/notify', async (req, res) => {
    const project = await requireProject(req, res, 'write');
    if (!project) return;
    const body = (req.body ?? {}) as Partial<SendFeishuBotNotificationRequest>;
    const eventType: FeishuBotEventType =
      body.eventType && VALID_EVENTS.has(body.eventType) ? body.eventType : 'test';
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    const textBody = typeof body.body === 'string' ? body.body.trim() : '';
    if (!title || !textBody) {
      return sendApiError(res, 400, 'VALIDATION_FAILED', 'title and body are required');
    }

    return res.json(await deliverNotification(deps, req, res, project.id, { ...body, eventType, title, body: textBody }));
  });

  app.get('/api/projects/:id/feishu-bot/notifications', async (req, res) => {
    const project = await requireProject(req, res, 'read');
    if (!project) return;
    const limitRaw = typeof req.query.limit === 'string' ? Number(req.query.limit) : 50;
    const limit = Number.isFinite(limitRaw) ? limitRaw : 50;
    const notifications = listFeishuNotifications(deps.db, project.id, limit).map(toNotificationDto);
    const body: FeishuNotificationListResponse = { notifications };
    res.json(body);
  });
}
