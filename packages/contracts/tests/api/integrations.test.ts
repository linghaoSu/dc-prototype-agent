import { describe, expect, it } from 'vitest';

import {
  API_ERROR_CODES,
  FEISHU_BOT_ERROR_CODES,
  FEISHU_TICKET_ERROR_CODES,
  USER_FEISHU_SPACES_PATH,
  normalizeDevTicketProvider,
  projectDevTicketSyncPath,
  projectDevTicketsImportPath,
  projectDevTicketsPath,
  projectFeishuBotNotificationsPath,
  projectFeishuBotNotifyPath,
  projectFeishuBotPath,
  userFeishuSpaceNodesPath,
  type DevTicketDto,
  type DevTicketImportResponse,
  type FeishuBotConfigDto,
  type FeishuNotificationDto,
} from '../../src/index.js';

describe('integrations contracts', () => {
  it('normalizes GitLab and Feishu ticket provider inputs cleanly', () => {
    expect(normalizeDevTicketProvider('gitlab_issue')).toBe('gitlab_issue');
    expect(normalizeDevTicketProvider('gitlab')).toBe('gitlab_issue');
    expect(normalizeDevTicketProvider('feishu_project')).toBe('feishu_project');
    expect(normalizeDevTicketProvider('feishu')).toBe('feishu_project');
    expect(normalizeDevTicketProvider('linear')).toBeNull();
    expect(normalizeDevTicketProvider('jira')).toBeNull();
    expect(normalizeDevTicketProvider('')).toBeNull();
  });

  it('builds encoded route paths for dev tickets, feishu bot, and spaces proxy', () => {
    expect(projectDevTicketsPath('proj/1')).toBe('/api/projects/proj%2F1/dev-tickets');
    expect(projectDevTicketSyncPath('proj 1', 't/1')).toBe('/api/projects/proj%201/dev-tickets/t%2F1/sync');
    expect(projectDevTicketsImportPath('proj-1')).toBe('/api/projects/proj-1/dev-tickets/import');
    expect(projectFeishuBotPath('proj-1')).toBe('/api/projects/proj-1/feishu-bot');
    expect(projectFeishuBotNotifyPath('proj-1')).toBe('/api/projects/proj-1/feishu-bot/notify');
    expect(projectFeishuBotNotificationsPath('proj-1')).toBe('/api/projects/proj-1/feishu-bot/notifications');
    expect(USER_FEISHU_SPACES_PATH).toBe('/api/user/feishu/spaces');
    expect(userFeishuSpaceNodesPath('spc 1')).toBe('/api/user/feishu/spaces/spc%201/nodes');
  });

  it('maps every FEISHU_BOT_ERROR_CODES and FEISHU_TICKET_ERROR_CODES entry to a valid ApiErrorCode', () => {
    for (const spec of Object.values(FEISHU_BOT_ERROR_CODES)) {
      expect(API_ERROR_CODES).toContain(spec.code);
      expect(spec.status).toBeGreaterThanOrEqual(400);
    }
    for (const spec of Object.values(FEISHU_TICKET_ERROR_CODES)) {
      expect(API_ERROR_CODES).toContain(spec.code);
      expect(spec.status).toBeGreaterThanOrEqual(400);
    }
  });

  it('exposes DevTicketDto, FeishuBotConfigDto, FeishuNotificationDto, and DevTicketImportResponse types', () => {
    const ticket: DevTicketDto = {
      id: 't1',
      projectId: 'p1',
      reqId: 'req-1',
      version: 'draft',
      provider: 'gitlab_issue',
      moduleTag: 'backend',
      key: '#42',
      externalId: '42',
      title: 'Implement health check',
      url: 'https://git.example.test/team/app/-/issues/42',
      status: 'todo',
      externalStatus: 'opened',
      syncDirection: 'pushed',
      gitlabProjectId: 10,
      gitlabIssueIid: 42,
      createdAt: '2026-12-03T00:00:00.000Z',
      syncedAt: '2026-12-03T00:00:00.000Z',
    };
    const config: FeishuBotConfigDto = {
      projectId: 'p1',
      enabled: true,
      configured: false,
      webhookUrl: null,
      webhookSecretSet: false,
      chatId: null,
      events: ['review_ready'],
      notifyOnReviewReady: true,
      notifyOnPrototypeOutdated: true,
      notifyOnCommentMention: true,
      enableBotChatCommand: false,
      updatedAt: null,
    };
    const notification: FeishuNotificationDto = {
      id: 'n1',
      projectId: 'p1',
      eventType: 'review_ready',
      title: 'Ready',
      body: 'Check review',
      target: null,
      status: 'unconfigured',
      error: 'missing target',
      createdAt: '2026-12-03T00:00:00.000Z',
    };
    const imported: DevTicketImportResponse = {
      sourceKind: 'gitlab_issue',
      sourceRef: 'GitLab Issue #42',
      title: 'Health check',
      summary: 'Summary',
      participants: [],
      labels: ['backend'],
      distilledPrompt: '[来自 GitLab Issue #42] Health check',
      fetchedFromRemote: true,
    };
    expect(ticket.provider).toBe('gitlab_issue');
    expect(config.configured).toBe(false);
    expect(notification.status).toBe('unconfigured');
    expect(imported.fetchedFromRemote).toBe(true);
  });
});
