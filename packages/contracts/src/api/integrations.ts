// ---------------------------------------------------------------------------
// External Integrations: GitLab / Feishu Dev Tickets, Intake Import,
// Feishu Bot Configuration & Notifications, and Browser-Safe Feishu Spaces.
// ---------------------------------------------------------------------------

import type { ApiErrorCode } from '../errors.js';
import type { FeishuWikiNode, FeishuWikiSpace } from './feishu-docs.js';

export type DevTicketProvider = 'gitlab_issue' | 'feishu_project';
export type DevTicketProviderInput = DevTicketProvider | 'gitlab' | 'feishu';
export type DevTicketModuleTag = 'frontend' | 'backend' | 'qa';
export type DevTicketStatus = 'todo' | 'in_progress' | 'in_review' | 'done';
export type DevTicketSyncDirection = 'pushed' | 'pulled' | 'synced';

export interface IntegrationLocalizedText {
  zh: string;
  en: string;
}

export function normalizeDevTicketProvider(input: unknown): DevTicketProvider | null {
  if (input === 'gitlab_issue' || input === 'gitlab') return 'gitlab_issue';
  if (input === 'feishu_project' || input === 'feishu') return 'feishu_project';
  return null;
}

export interface DevTicketDto {
  id: string;
  projectId: string;
  reqId: string;
  version: 'draft' | number;
  provider: DevTicketProvider;
  moduleTag: DevTicketModuleTag;
  key: string;
  externalId: string;
  title: string;
  titleI18n?: IntegrationLocalizedText;
  description?: string;
  url: string | null;
  status: DevTicketStatus;
  externalStatus: string;
  syncDirection: DevTicketSyncDirection;
  gitlabProjectId?: number | null;
  gitlabIssueIid?: number | null;
  createdAt: string;
  syncedAt: string;
}

export interface CreateDevTicketRequest {
  reqId: string;
  version?: 'draft' | number;
  provider: DevTicketProviderInput;
  moduleTag?: DevTicketModuleTag;
  title: string;
  titleI18n?: IntegrationLocalizedText;
  description?: string;
  labels?: string[];
  gitlabProjectId?: number;
}

export interface SyncDevTicketRequest {
  direction: 'push' | 'pull';
  status?: DevTicketStatus;
}

export interface DevTicketListResponse {
  tickets: DevTicketDto[];
}

export interface DevTicketResponse {
  ticket: DevTicketDto;
}

// ---------------------------------------------------------------------------
// Intake Import (GitLab Issue / Feishu Group)
// ---------------------------------------------------------------------------

export type IntakeImportSourceKind = 'gitlab_issue' | 'feishu_group';

export interface GitLabIssueImportRequest {
  sourceKind: 'gitlab_issue';
  issueRefOrUrl: string;
  gitlabProjectId?: number;
  title?: string;
  body?: string;
  labels?: string[];
}

export interface FeishuGroupImportRequest {
  sourceKind: 'feishu_group';
  groupName: string;
  chatId?: string;
  messagesText?: string;
  topicHint?: string;
}

export type DevTicketImportRequest = GitLabIssueImportRequest | FeishuGroupImportRequest;

export interface DevTicketImportResponse {
  sourceKind: IntakeImportSourceKind;
  sourceRef: string;
  sourceUrl?: string;
  title: string;
  summary: string;
  participants: string[];
  labels: string[];
  distilledPrompt: string;
  fetchedFromRemote: boolean;
}

export type GitLabIssueImportResponse = DevTicketImportResponse;

// ---------------------------------------------------------------------------
// Feishu Bot & Notifications
// ---------------------------------------------------------------------------

export type FeishuBotEventType =
  | 'review_ready'
  | 'prototype_outdated'
  | 'comment_mention'
  | 'bot_intake'
  | 'test';

export type FeishuNotificationStatus = 'sent' | 'failed' | 'unconfigured' | 'disabled';

export interface FeishuBotConfigDto {
  projectId: string;
  enabled: boolean;
  configured: boolean;
  webhookUrl: string | null;
  webhookSecretSet: boolean;
  chatId: string | null;
  events: FeishuBotEventType[];
  notifyOnReviewReady: boolean;
  notifyOnPrototypeOutdated: boolean;
  notifyOnCommentMention: boolean;
  enableBotChatCommand: boolean;
  updatedAt: string | null;
}

export interface UpdateFeishuBotConfigRequest {
  enabled?: boolean;
  webhookUrl?: string | null;
  webhookSecret?: string | null;
  chatId?: string | null;
  events?: FeishuBotEventType[];
  notifyOnReviewReady?: boolean;
  notifyOnPrototypeOutdated?: boolean;
  notifyOnCommentMention?: boolean;
  enableBotChatCommand?: boolean;
}

export interface FeishuNotificationDto {
  id: string;
  projectId: string;
  eventType: FeishuBotEventType;
  title: string;
  titleI18n?: IntegrationLocalizedText;
  body: string;
  summaryI18n?: IntegrationLocalizedText;
  target: string | null;
  status: FeishuNotificationStatus;
  error?: string | null;
  createdAt: string;
}

export interface SendFeishuBotNotificationRequest {
  eventType: FeishuBotEventType;
  title: string;
  titleI18n?: IntegrationLocalizedText;
  body: string;
  summaryI18n?: IntegrationLocalizedText;
  target?: string;
  reqId?: string;
  actionUrl?: string;
}

export interface SendFeishuBotNotificationResponse {
  notification: FeishuNotificationDto;
  delivered: boolean;
  reason?: string;
}

export interface FeishuNotificationListResponse {
  notifications: FeishuNotificationDto[];
}

// ---------------------------------------------------------------------------
// Browser-Safe Feishu Spaces / Nodes Proxy
// ---------------------------------------------------------------------------

export interface FeishuSpacesResponse {
  items: FeishuWikiSpace[];
  pageToken: string | null;
}

export interface FeishuSpaceNodesResponse {
  spaceId: string;
  parentNodeToken: string | null;
  items: FeishuWikiNode[];
  pageToken: string | null;
}

// ---------------------------------------------------------------------------
// Route Path Builders
// ---------------------------------------------------------------------------

export const USER_FEISHU_SPACES_PATH = '/api/user/feishu/spaces';

export function userFeishuSpaceNodesPath(spaceId: string): string {
  return `/api/user/feishu/spaces/${encodeURIComponent(spaceId)}/nodes`;
}

export function projectDevTicketsPath(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/dev-tickets`;
}

export function projectDevTicketSyncPath(projectId: string, ticketId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/dev-tickets/${encodeURIComponent(ticketId)}/sync`;
}

export function projectDevTicketsImportPath(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/dev-tickets/import`;
}

export function projectFeishuBotPath(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/feishu-bot`;
}

export function projectFeishuBotNotifyPath(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/feishu-bot/notify`;
}

export function projectFeishuBotNotificationsPath(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/feishu-bot/notifications`;
}

// ---------------------------------------------------------------------------
// Hub Error Code Maps
// ---------------------------------------------------------------------------

export const FEISHU_BOT_ERROR_CODES = {
  feishu_not_configured: { status: 404, code: 'FEISHU_NOT_CONFIGURED' },
  feishu_not_linked: { status: 409, code: 'FEISHU_NOT_LINKED' },
  feishu_needs_auth: { status: 409, code: 'FEISHU_NEEDS_AUTH' },
  feishu_not_app_link: { status: 409, code: 'FEISHU_NOT_APP_LINK' },
  feishu_link_needs_reauth: { status: 409, code: 'FEISHU_NEEDS_AUTH' },
  feishu_bot_unconfigured: { status: 409, code: 'FEISHU_BOT_UNCONFIGURED' },
  feishu_bot_invalid_webhook: { status: 400, code: 'FEISHU_BOT_INVALID_WEBHOOK' },
  feishu_bot_invalid_target: { status: 400, code: 'FEISHU_INVALID_REQUEST' },
  feishu_bot_missing_scope: { status: 403, code: 'FEISHU_BOT_MISSING_SCOPE' },
  feishu_rate_limited: { status: 429, code: 'FEISHU_RATE_LIMITED' },
  rate_limited: { status: 429, code: 'FEISHU_RATE_LIMITED' },
  feishu_unavailable: { status: 503, code: 'FEISHU_UNAVAILABLE' },
  feishu_invalid_request: { status: 400, code: 'FEISHU_INVALID_REQUEST' },
  control_key_required: { status: 403, code: 'FORBIDDEN' },
} as const satisfies Record<string, { status: number; code: ApiErrorCode }>;

export type FeishuBotHubErrorCode = keyof typeof FEISHU_BOT_ERROR_CODES;

export const FEISHU_TICKET_ERROR_CODES = {
  feishu_not_configured: { status: 404, code: 'FEISHU_NOT_CONFIGURED' },
  feishu_not_linked: { status: 409, code: 'FEISHU_NOT_LINKED' },
  feishu_needs_auth: { status: 409, code: 'FEISHU_NEEDS_AUTH' },
  feishu_not_app_link: { status: 409, code: 'FEISHU_NOT_APP_LINK' },
  feishu_link_needs_reauth: { status: 409, code: 'FEISHU_NEEDS_AUTH' },
  feishu_ticket_unconfigured: { status: 409, code: 'FEISHU_TICKET_UNCONFIGURED' },
  feishu_ticket_not_found: { status: 404, code: 'NOT_FOUND' },
  feishu_ticket_forbidden: { status: 403, code: 'FORBIDDEN' },
  feishu_rate_limited: { status: 429, code: 'FEISHU_RATE_LIMITED' },
  rate_limited: { status: 429, code: 'FEISHU_RATE_LIMITED' },
  feishu_unavailable: { status: 503, code: 'FEISHU_UNAVAILABLE' },
  feishu_invalid_request: { status: 400, code: 'FEISHU_INVALID_REQUEST' },
  control_key_required: { status: 403, code: 'FORBIDDEN' },
} as const satisfies Record<string, { status: number; code: ApiErrorCode }>;

export type FeishuTicketHubErrorCode = keyof typeof FEISHU_TICKET_ERROR_CODES;
