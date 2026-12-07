import { createHmac } from 'node:crypto';

import type { FeishuConfig } from './config.js';
import { createFeishuHttp, FeishuUnavailableError, type FeishuHttp, type FeishuHttpMethod } from './feishu-client.js';
import { FEISHU_IM_CHAT_SCOPE, type FeishuLinkService } from './feishu-link-service.js';
import type { FeishuTenantBrand } from './feishu-link-store.js';
import { feishuHostsFor } from './feishu-user-auth.js';
import type { AuditInput } from './store.js';

export type FeishuBotErrorCode =
  | 'feishu_not_configured'
  | 'feishu_not_linked'
  | 'feishu_needs_auth'
  | 'feishu_bot_unconfigured'
  | 'feishu_bot_invalid_webhook'
  | 'feishu_bot_invalid_target'
  | 'feishu_bot_missing_scope'
  | 'feishu_ticket_unconfigured'
  | 'feishu_ticket_not_found'
  | 'feishu_ticket_forbidden'
  | 'feishu_rate_limited'
  | 'feishu_unavailable'
  | 'feishu_invalid_request';

const ERROR_STATUS: Record<FeishuBotErrorCode, number> = {
  feishu_not_configured: 404,
  feishu_not_linked: 409,
  feishu_needs_auth: 409,
  feishu_bot_unconfigured: 409,
  feishu_bot_invalid_webhook: 400,
  feishu_bot_invalid_target: 400,
  feishu_bot_missing_scope: 403,
  feishu_ticket_unconfigured: 409,
  feishu_ticket_not_found: 404,
  feishu_ticket_forbidden: 403,
  feishu_rate_limited: 429,
  feishu_unavailable: 503,
  feishu_invalid_request: 400,
};

export class FeishuBotError extends Error {
  readonly status: number;
  constructor(
    readonly code: FeishuBotErrorCode,
    readonly detail: { feishuCode?: number | null; reason?: string; missing?: string[]; retryAfterSec?: number } = {},
  ) {
    super(code);
    this.name = 'FeishuBotError';
    this.status = ERROR_STATUS[code];
  }
}

const BOT_TIMEOUT_MS = 10_000;
const CHAT_ID_PATTERN = /^oc_[A-Za-z0-9_-]{1,128}$/u;
const TASK_GUID_PATTERN = /^[A-Za-z0-9_-]{4,128}$/u;
const HOOK_PREFIX = '/open-apis/bot/v2/hook/';

const RATE_LIMIT_CODES = new Set([99991400, 1770031]);
const TOKEN_INVALID_CODES = new Set([99991663, 99991668, 99991677, 99991661]);
const MISSING_SCOPE_CODES = new Set([99991672, 99991679, 99991676]);
const FORBIDDEN_CODES = new Set([1770032, 131006, 1063002, 1069902, 230002]);
const NOT_FOUND_CODES = new Set([1770002, 131005, 1063005, 1061007, 1470404]);
const INVALID_TARGET_CODES = new Set([230001, 230013]);

export type FeishuBotAuditBase = Omit<AuditInput, 'workspaceId' | 'action' | 'target' | 'details'>;

export interface FeishuBotServiceDeps {
  config: FeishuConfig;
  links: FeishuLinkService;
  http?: FeishuHttp;
  appendAudit: (entry: AuditInput) => Promise<void>;
  now: () => Date;
  log: (line: string) => void;
}

export interface BotNotifyInput {
  channel?: 'webhook' | 'app' | 'auto';
  webhookUrl?: string;
  webhookSecret?: string;
  chatId?: string;
  eventType: string;
  title: string;
  summary: string;
  actionUrl?: string;
}

export interface BotNotifyResult {
  delivered: true;
  channel: 'webhook' | 'app';
  messageId: string | null;
  sentAt: string;
}

export interface ImChatItem {
  chatId: string;
  name: string;
  description: string;
  chatMode: string | null;
}

export interface ImMessageItem {
  messageId: string;
  senderId: string | null;
  senderType: string | null;
  createTime: string | null;
  msgType: string;
  text: string;
}

export interface FeishuTaskTicket {
  externalId: string;
  key: string;
  title: string;
  description: string | null;
  url: string | null;
  status: 'todo' | 'done';
  externalStatus: 'open' | 'completed';
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function extractMessageText(msgType: string, contentRaw: string): string {
  try {
    const parsed = JSON.parse(contentRaw) as Record<string, unknown>;
    if (msgType === 'text' && typeof parsed.text === 'string') return parsed.text;
    if (typeof parsed.title === 'string' && parsed.title) return parsed.title;
    if (typeof parsed.text === 'string') return parsed.text;
  } catch {
    // plain text fallback
  }
  return contentRaw;
}

export class FeishuBotService {
  private readonly http: FeishuHttp;
  private readonly tenantTokens = new Map<string, { token: string; expiresAtMs: number }>();
  private deploymentBotIdentity: Promise<string> | null = null;

  constructor(private readonly deps: FeishuBotServiceDeps) {
    this.http = deps.http ?? createFeishuHttp(deps.config.httpsProxy, deps.config.proxyToken);
  }

  private assertEgressReady(): void {
    if (this.deps.config.setupIssue === 'egress_credential_missing') {
      throw new FeishuBotError('feishu_unavailable', { reason: 'egress_credential_missing' });
    }
  }

  private async userSession(
    userId: string,
    scopes: readonly string[],
  ): Promise<{ token: string; openUrl: string; brand: FeishuTenantBrand }> {
    const result = await this.deps.links.userAccessToken(userId, scopes);
    switch (result.kind) {
      case 'ok':
        return {
          token: result.accessToken,
          brand: result.tenantBrand,
          openUrl: feishuHostsFor(this.deps.config, result.tenantBrand).openUrl,
        };
      case 'not_configured':
        throw new FeishuBotError('feishu_not_configured');
      case 'not_linked':
        throw new FeishuBotError('feishu_not_linked');
      case 'no_user_authorization':
        throw new FeishuBotError('feishu_needs_auth', { reason: 'not_authorized' });
      case 'needs_reauth':
        throw new FeishuBotError('feishu_needs_auth', { reason: result.reason ?? 'needs_reauth' });
      case 'missing_scope':
        throw new FeishuBotError('feishu_needs_auth', { reason: 'missing_scope', missing: result.missing });
      case 'unavailable':
        throw new FeishuBotError('feishu_unavailable');
    }
  }

  private async groupNotificationToken(userId: string, chatId: string, openUrl: string): Promise<string | null> {
    const creds = await this.deps.links.appCredentials(userId);
    if (creds.kind === 'ok') return this.appTenantToken(creds, openUrl);

    const { oauth } = this.deps.config;
    if (!oauth || (creds.kind !== 'not_app_link' && creds.kind !== 'not_linked')) return null;

    // Authorize the destination with the caller's user token before loading
    // the shared app's tenant token.
    const { token } = await this.userSession(userId, [FEISHU_IM_CHAT_SCOPE]);
    const membership = await this.callOpenApi(
      openUrl, token, 'GET', `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members/is_in_chat`,
      { userIdForRefresh: userId, requireDataEnvelope: true },
    );
    if (membership.is_in_chat === false) {
      throw new FeishuBotError('feishu_bot_invalid_target', { reason: 'not_group_member' });
    }
    if (membership.is_in_chat !== true) {
      throw new FeishuBotError('feishu_unavailable', { reason: 'invalid_membership_response' });
    }
    return this.appTenantToken(oauth, openUrl);
  }

  deploymentBotOpenId(): Promise<string> {
    this.deploymentBotIdentity ??= this.loadDeploymentBotOpenId().catch((error: unknown) => {
      this.deploymentBotIdentity = null;
      throw error;
    });
    return this.deploymentBotIdentity;
  }

  private async loadDeploymentBotOpenId(): Promise<string> {
    this.assertEgressReady();
    const { oauth, openUrl } = this.deps.config;
    if (!oauth) throw new FeishuBotError('feishu_not_configured');
    const token = await this.appTenantToken(oauth, openUrl);
    if (!token) throw new FeishuBotError('feishu_unavailable');
    const result = await this.callOpenApi(openUrl, token, 'GET', '/open-apis/bot/v3/info', { scopeMode: 'bot' });
    const id = str(asRecord(result.bot)?.open_id);
    if (!id || !/^ou_[A-Za-z0-9_-]{1,128}$/u.test(id)) throw new FeishuBotError('feishu_unavailable');
    return id;
  }

  private async appTenantToken(app: { appId: string; appSecret: string }, openUrl: string): Promise<string | null> {
    const cached = this.tenantTokens.get(app.appId);
    if (cached && cached.expiresAtMs - this.deps.now().getTime() > 5 * 60_000) return cached.token;
    try {
      const response = await this.http(new URL('/open-apis/auth/v3/tenant_access_token/internal', openUrl).toString(), {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8', accept: 'application/json' },
        body: JSON.stringify({ app_id: app.appId, app_secret: app.appSecret }),
        timeoutMs: BOT_TIMEOUT_MS,
      });
      const body = asRecord(response.body);
      const token = str(body?.tenant_access_token);
      if (!token || body?.code !== 0) return null;
      const expire = typeof body.expire === 'number' && body.expire > 0 ? body.expire : 7200;
      this.tenantTokens.set(app.appId, { token, expiresAtMs: this.deps.now().getTime() + expire * 1000 });
      return token;
    } catch {
      return null;
    }
  }

  private async callOpenApi(
    openUrl: string,
    token: string,
    method: FeishuHttpMethod,
    path: string,
    options: {
      query?: Record<string, string | number | undefined>;
      body?: unknown;
      userIdForRefresh?: string;
      scopeMode?: 'bot' | 'ticket';
      requireDataEnvelope?: boolean;
    } = {},
  ): Promise<Record<string, unknown>> {
    this.assertEgressReady();
    const url = new URL(path, openUrl);
    for (const [k, v] of Object.entries(options.query ?? {})) {
      if (v !== undefined && v !== '') url.searchParams.set(k, String(v));
    }
    let response;
    try {
      response = await this.http(url.toString(), {
        method,
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${token}`,
          ...(options.body !== undefined ? { 'content-type': 'application/json; charset=utf-8' } : {}),
        },
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        timeoutMs: BOT_TIMEOUT_MS,
      });
    } catch (error) {
      if (error instanceof FeishuUnavailableError) {
        throw new FeishuBotError('feishu_unavailable', { reason: error.reason });
      }
      throw new FeishuBotError('feishu_unavailable');
    }

    const body = asRecord(response.body);
    const code = num(body?.code);
    if (response.status >= 200 && response.status < 300 && (code === null || code === 0)) {
      const data = asRecord(body?.data);
      if (options.requireDataEnvelope && (code !== 0 || data === null)) {
        throw new FeishuBotError('feishu_unavailable', { reason: 'invalid_response' });
      }
      return data ?? body ?? {};
    }

    if (response.status === 429 || (code !== null && RATE_LIMIT_CODES.has(code))) {
      throw new FeishuBotError('feishu_rate_limited', { feishuCode: code, retryAfterSec: 2 });
    }
    if (code !== null && TOKEN_INVALID_CODES.has(code)) {
      if (options.userIdForRefresh) this.deps.links.rejectAccessToken(options.userIdForRefresh, token);
      throw new FeishuBotError('feishu_needs_auth', { feishuCode: code, reason: 'token_rejected' });
    }
    if (code !== null && MISSING_SCOPE_CODES.has(code)) {
      throw new FeishuBotError(options.scopeMode === 'bot' ? 'feishu_bot_missing_scope' : 'feishu_needs_auth', {
        feishuCode: code,
        reason: 'missing_scope',
      });
    }
    if (code !== null && INVALID_TARGET_CODES.has(code)) {
      throw new FeishuBotError('feishu_bot_invalid_target', { feishuCode: code });
    }
    if (response.status === 404 || (code !== null && NOT_FOUND_CODES.has(code))) {
      throw new FeishuBotError(options.scopeMode === 'ticket' ? 'feishu_ticket_not_found' : 'feishu_bot_invalid_target', { feishuCode: code });
    }
    if (response.status === 403 || (code !== null && FORBIDDEN_CODES.has(code))) {
      throw new FeishuBotError(options.scopeMode === 'ticket' ? 'feishu_ticket_forbidden' : 'feishu_bot_missing_scope', { feishuCode: code });
    }
    if (response.status >= 500) {
      throw new FeishuBotError('feishu_unavailable', { feishuCode: code });
    }
    throw new FeishuBotError('feishu_invalid_request', { feishuCode: code });
  }

  private buildCard(input: BotNotifyInput): Record<string, unknown> {
    const title = input.title.trim().slice(0, 200) || 'Design Loom Notification';
    const summary = input.summary.trim().slice(0, 4000) || '-';
    return {
      config: { wide_screen_mode: true },
      header: {
        title: { tag: 'plain_text', content: title },
        template: 'blue',
      },
      elements: [
        { tag: 'markdown', content: summary },
        ...(input.actionUrl
          ? [
              {
                tag: 'action',
                actions: [
                  {
                    tag: 'button',
                    text: { tag: 'plain_text', content: 'Open in Design Loom' },
                    type: 'primary',
                    url: input.actionUrl,
                  },
                ],
              },
            ]
          : []),
      ],
    };
  }

  private validateWebhookUrl(rawUrl: string): URL {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl.trim());
    } catch {
      throw new FeishuBotError('feishu_bot_invalid_webhook', { reason: 'malformed_url' });
    }
    const configuredOpen = new URL(this.deps.config.openUrl);
    const isTestOrigin = parsed.origin === configuredOpen.origin;
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isTestOrigin)) {
      throw new FeishuBotError('feishu_bot_invalid_webhook', { reason: 'https_required' });
    }
    const allowedHosts = new Set(['open.feishu.cn', 'open.larksuite.com', configuredOpen.hostname]);
    if (!allowedHosts.has(parsed.hostname.toLowerCase())) {
      throw new FeishuBotError('feishu_bot_invalid_webhook', { reason: 'unsupported_host' });
    }
    if (!parsed.pathname.startsWith(HOOK_PREFIX) || parsed.pathname.length <= HOOK_PREFIX.length) {
      throw new FeishuBotError('feishu_bot_invalid_webhook', { reason: 'invalid_hook_path' });
    }
    return parsed;
  }

  async notifyBot(userId: string, input: BotNotifyInput, audit: FeishuBotAuditBase): Promise<BotNotifyResult> {
    this.assertEgressReady();
    const webhookUrl = typeof input.webhookUrl === 'string' && input.webhookUrl.trim() ? input.webhookUrl.trim() : null;
    const chatId = typeof input.chatId === 'string' && input.chatId.trim() ? input.chatId.trim() : null;
    if (!webhookUrl && !chatId) {
      throw new FeishuBotError('feishu_bot_unconfigured', { reason: 'missing_target' });
    }

    const useWebhook = input.channel === 'webhook' || (input.channel !== 'app' && webhookUrl !== null);
    const card = this.buildCard(input);

    if (useWebhook) {
      if (!webhookUrl) throw new FeishuBotError('feishu_bot_unconfigured', { reason: 'missing_webhook_url' });
      const parsed = this.validateWebhookUrl(webhookUrl);
      const payload: Record<string, unknown> = { msg_type: 'interactive', card };
      if (typeof input.webhookSecret === 'string' && input.webhookSecret.trim().length > 0) {
        const timestamp = String(Math.floor(this.deps.now().getTime() / 1000));
        const sign = createHmac('sha256', `${timestamp}\n${input.webhookSecret.trim()}`).digest('base64');
        payload.timestamp = timestamp;
        payload.sign = sign;
      }
      let response;
      try {
        response = await this.http(parsed.toString(), {
          method: 'POST',
          headers: { 'content-type': 'application/json; charset=utf-8', accept: 'application/json' },
          body: JSON.stringify(payload),
          timeoutMs: BOT_TIMEOUT_MS,
        });
      } catch (error) {
        if (error instanceof FeishuUnavailableError) {
          throw new FeishuBotError('feishu_unavailable', { reason: error.reason });
        }
        throw new FeishuBotError('feishu_unavailable');
      }
      const body = asRecord(response.body);
      const code = num(body?.code) ?? num(body?.StatusCode);
      if (response.status >= 500) {
        throw new FeishuBotError('feishu_unavailable', { feishuCode: code });
      }
      if (response.status === 429 || (code !== null && RATE_LIMIT_CODES.has(code))) {
        throw new FeishuBotError('feishu_rate_limited', { feishuCode: code, retryAfterSec: 2 });
      }
      if (response.status >= 400 || (code !== null && code !== 0)) {
        if (code === 19021 || code === 19024) {
          throw new FeishuBotError('feishu_bot_invalid_webhook', { feishuCode: code, reason: 'webhook_rejected' });
        }
        throw new FeishuBotError('feishu_bot_invalid_target', { feishuCode: code });
      }
      await this.deps.appendAudit({
        ...audit,
        workspaceId: null,
        action: 'feishu_bot_notify',
        target: 'webhook',
        details: { channel: 'webhook', eventType: input.eventType, status: 'sent' },
      });
      return { delivered: true, channel: 'webhook', messageId: null, sentAt: this.deps.now().toISOString() };
    }

    if (!chatId || !CHAT_ID_PATTERN.test(chatId)) {
      throw new FeishuBotError('feishu_bot_invalid_target', { reason: 'invalid_chat_id' });
    }
    const openUrl = this.deps.config.openUrl;
    const token = await this.groupNotificationToken(userId, chatId, openUrl);
    if (!token) {
      throw new FeishuBotError('feishu_bot_unconfigured', { reason: 'missing_app_credentials' });
    }
    const data = await this.callOpenApi(openUrl, token, 'POST', '/open-apis/im/v1/messages', {
      query: { receive_id_type: 'chat_id' },
      body: { receive_id: chatId, msg_type: 'interactive', content: JSON.stringify(card) },
      scopeMode: 'bot',
    });
    const messageId = str(data.message_id);
    await this.deps.appendAudit({
      ...audit,
      workspaceId: null,
      action: 'feishu_bot_notify',
      target: chatId,
      details: { channel: 'app', eventType: input.eventType, status: 'sent' },
    });
    return { delivered: true, channel: 'app', messageId, sentAt: this.deps.now().toISOString() };
  }

  async listImChats(
    userId: string,
    input: { pageSize?: number; pageToken?: string } = {},
  ): Promise<{ items: ImChatItem[]; pageToken: string | null }> {
    const s = await this.userSession(userId, [FEISHU_IM_CHAT_SCOPE]);
    const data = await this.callOpenApi(s.openUrl, s.token, 'GET', '/open-apis/im/v1/chats', {
      query: { page_size: input.pageSize ?? 50, page_token: input.pageToken },
      userIdForRefresh: userId,
    });
    const rawItems = Array.isArray(data.items) ? data.items : [];
    const items: ImChatItem[] = [];
    for (const raw of rawItems) {
      const rec = asRecord(raw);
      const chatId = str(rec?.chat_id);
      if (!chatId) continue;
      items.push({
        chatId,
        name: str(rec?.name) ?? chatId,
        description: str(rec?.description) ?? '',
        chatMode: str(rec?.chat_mode),
      });
    }
    return { items, pageToken: data.has_more === true ? str(data.page_token) : null };
  }

  async listImMessages(
    userId: string,
    input: { chatId: string; pageSize?: number; pageToken?: string },
  ): Promise<{ items: ImMessageItem[]; pageToken: string | null }> {
    if (!CHAT_ID_PATTERN.test(input.chatId)) {
      throw new FeishuBotError('feishu_bot_invalid_target', { reason: 'invalid_chat_id' });
    }
    const s = await this.userSession(userId, ['im:message:readonly']);
    const data = await this.callOpenApi(s.openUrl, s.token, 'GET', '/open-apis/im/v1/messages', {
      query: {
        container_id_type: 'chat',
        container_id: input.chatId,
        sort_type: 'ByCreateTimeDesc',
        page_size: input.pageSize ?? 30,
        page_token: input.pageToken,
      },
      userIdForRefresh: userId,
    });
    const rawItems = Array.isArray(data.items) ? data.items : [];
    const items: ImMessageItem[] = [];
    for (const raw of rawItems) {
      const rec = asRecord(raw);
      const messageId = str(rec?.message_id);
      if (!messageId) continue;
      const sender = asRecord(rec?.sender);
      const body = asRecord(rec?.body);
      const msgType = str(rec?.msg_type) ?? 'text';
      const contentRaw = str(body?.content) ?? '';
      items.push({
        messageId,
        senderId: str(sender?.id),
        senderType: str(sender?.sender_type),
        createTime: str(rec?.create_time),
        msgType,
        text: extractMessageText(msgType, contentRaw),
      });
    }
    return { items, pageToken: data.has_more === true ? str(data.page_token) : null };
  }

  private normalizeTaskTicket(task: Record<string, unknown>, fallbackSummary = ''): FeishuTaskTicket {
    const guid = str(task.guid) ?? '';
    const taskId = str(task.task_id) ?? guid;
    const completedAt = str(task.completed_at);
    const isDone = completedAt !== null && completedAt !== '0';
    return {
      externalId: guid,
      key: taskId,
      title: str(task.summary) ?? fallbackSummary,
      description: str(task.description),
      url: str(task.url),
      status: isDone ? 'done' : 'todo',
      externalStatus: isDone ? 'completed' : 'open',
    };
  }

  async createTicket(
    userId: string,
    input: { summary: string; description?: string; actionUrl?: string; backend?: string },
    audit: FeishuBotAuditBase,
  ): Promise<FeishuTaskTicket> {
    if (input.backend === 'meego') {
      throw new FeishuBotError('feishu_ticket_unconfigured', { reason: 'feishu_project_credentials_missing' });
    }
    const summary = input.summary.trim();
    if (!summary) throw new FeishuBotError('feishu_invalid_request', { reason: 'summary_required' });
    const s = await this.userSession(userId, ['task:task:write', 'task:task:read']);
    const data = await this.callOpenApi(s.openUrl, s.token, 'POST', '/open-apis/task/v2/tasks', {
      body: {
        summary,
        ...(input.description ? { description: input.description } : {}),
        origin: {
          platform_i18n_name: { zh_cn: 'Design Loom', en_us: 'Design Loom' },
          ...(input.actionUrl ? { href: { url: input.actionUrl, title: summary.slice(0, 64) } } : {}),
        },
      },
      userIdForRefresh: userId,
      scopeMode: 'ticket',
    });
    const task = asRecord(data.task) ?? data;
    const ticket = this.normalizeTaskTicket(task, summary);
    if (!ticket.externalId) throw new FeishuBotError('feishu_unavailable', { reason: 'missing_task_guid' });
    await this.deps.appendAudit({
      ...audit,
      workspaceId: null,
      action: 'feishu_ticket_create',
      target: ticket.externalId,
      details: { key: ticket.key },
    });
    return ticket;
  }

  async getTicket(userId: string, guid: string): Promise<FeishuTaskTicket> {
    if (!TASK_GUID_PATTERN.test(guid)) throw new FeishuBotError('feishu_invalid_request', { reason: 'invalid_ticket_id' });
    const s = await this.userSession(userId, ['task:task:read']);
    const data = await this.callOpenApi(s.openUrl, s.token, 'GET', `/open-apis/task/v2/tasks/${encodeURIComponent(guid)}`, {
      userIdForRefresh: userId,
      scopeMode: 'ticket',
    });
    const task = asRecord(data.task) ?? data;
    const ticket = this.normalizeTaskTicket(task);
    if (!ticket.externalId) throw new FeishuBotError('feishu_ticket_not_found');
    return ticket;
  }

  async updateTicket(
    userId: string,
    guid: string,
    input: { status?: 'todo' | 'in_progress' | 'in_review' | 'done'; summary?: string; description?: string },
  ): Promise<FeishuTaskTicket> {
    if (!TASK_GUID_PATTERN.test(guid)) throw new FeishuBotError('feishu_invalid_request', { reason: 'invalid_ticket_id' });
    const s = await this.userSession(userId, ['task:task:write', 'task:task:read']);
    const taskPatch: Record<string, unknown> = {};
    const updateFields: string[] = [];
    if (input.status !== undefined) {
      taskPatch.completed_at = input.status === 'done' ? String(this.deps.now().getTime()) : '0';
      updateFields.push('completed_at');
    }
    if (typeof input.summary === 'string' && input.summary.trim()) {
      taskPatch.summary = input.summary.trim();
      updateFields.push('summary');
    }
    if (typeof input.description === 'string') {
      taskPatch.description = input.description;
      updateFields.push('description');
    }
    if (updateFields.length === 0) {
      return this.getTicket(userId, guid);
    }
    const data = await this.callOpenApi(s.openUrl, s.token, 'PATCH', `/open-apis/task/v2/tasks/${encodeURIComponent(guid)}`, {
      body: { task: taskPatch, update_fields: updateFields },
      userIdForRefresh: userId,
      scopeMode: 'ticket',
    });
    const task = asRecord(data.task) ?? data;
    return this.normalizeTaskTicket(task);
  }
}
