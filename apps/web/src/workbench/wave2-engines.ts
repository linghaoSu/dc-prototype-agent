import type {
  DevTicketDraft,
  DevTicketItem,
  DevTicketProvider,
  DevTicketStatus,
  FeishuNotificationChannel,
  FeishuNotificationEvent,
  ImportedRequirementDraft,
  ProjectSummary,
  PrototypeScreen,
  RequirementItem,
} from './types';

export interface FeishuBotSettingsLike {
  notifyOnReviewReady: boolean;
  notifyOnPrototypeOutdated: boolean;
  notifyOnCommentMention: boolean;
  enableBotChatCommand: boolean;
}

export interface GitLabIssueImportInput {
  issueRefOrUrl: string;
  title?: string;
  body?: string;
  labels?: string[];
}

export interface FeishuGroupImportInput {
  groupName: string;
  messagesText: string;
  topicHint?: string;
}

function formatTimeNow(): string {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  return `今天 ${hh}:${mm}`;
}

/**
 * Distills a GitLab Issue URL/ID + body into a structured conversational intake draft.
 */
export function parseGitLabIssueImport(input: GitLabIssueImportInput): ImportedRequirementDraft {
  const rawRef = input.issueRefOrUrl.trim() || '#1042';
  const urlMatch = rawRef.match(/https?:\/\/[^\s]+/i);
  const issueNumMatch = rawRef.match(/(?:#|issues\/)(\d+)/i);
  const sourceRef = issueNumMatch ? `GitLab Issue #${issueNumMatch[1]}` : rawRef;

  const cleanTitle =
    input.title?.trim() ||
    (issueNumMatch
      ? `Issue #${issueNumMatch[1]} 模型服务异常隔离与自动摘除`
      : '从 GitLab Issue 导入的需求梳理');

  const rawBody =
    input.body?.trim() ||
    '当推理实例连续 3 次健康检查失败时自动从路由摘除并触发飞书告警，恢复后支持一键重新纳管。';

  const labels = (input.labels && input.labels.length > 0
    ? input.labels
    : ['type::feature', 'area::serving']
  ).map((item) => item.trim()).filter(Boolean);

  const distilledPrompt = [
    `[来自 ${sourceRef}] ${cleanTitle}`,
    rawBody,
    labels.length > 0 ? `标签：${labels.join(', ')}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  return {
    sourceKind: 'gitlab_issue',
    sourceRef,
    ...(urlMatch ? { sourceUrl: urlMatch[0] } : {}),
    title: cleanTitle,
    summary: rawBody.slice(0, 160),
    participants: [],
    labels,
    distilledPrompt,
  };
}

/**
 * Distills Feishu group conversation messages into participants and a clean intake prompt.
 */
export function parseFeishuGroupImport(input: FeishuGroupImportInput): ImportedRequirementDraft {
  const groupName = input.groupName.trim() || '产研需求对齐群';
  const lines = input.messagesText
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);

  const participants = new Set<string>();
  const normalizedMessages: string[] = [];

  for (const line of lines) {
    const colonMatch = line.match(/^([^:：\n]{1,18})[:：]\s*(.+)$/u);
    if (colonMatch) {
      participants.add(colonMatch[1]!.trim());
      normalizedMessages.push(colonMatch[2]!.trim());
    } else {
      normalizedMessages.push(line);
    }
  }

  const joined =
    normalizedMessages.join('；') ||
    '新增灰度切流百分比配置与异常回滚开关，变更前需保留审计日志。';
  const title =
    input.topicHint?.trim() ||
    (normalizedMessages[0]?.slice(0, 24) || `${groupName} 讨论需求`);

  const distilledPrompt = [
    `[来自飞书群聊 · ${groupName}] ${title}`,
    `群内讨论要点：${joined}`,
    participants.size > 0 ? `参与人：${Array.from(participants).join('、')}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  return {
    sourceKind: 'feishu_group',
    sourceRef: groupName,
    title,
    summary: joined.slice(0, 160),
    participants: Array.from(participants),
    labels: ['feishu-group'],
    distilledPrompt,
  };
}

/**
 * Builds module-split R&D ticket drafts for human review after lock (never auto-submits).
 */
export function draftDevTicketsForRequirement(
  req: RequirementItem,
  screens: readonly PrototypeScreen[],
  version: 'draft' | number,
): DevTicketDraft[] {
  const verLabel = version === 'draft' ? '当前草稿' : `v${version}`;
  const verEn = version === 'draft' ? 'Draft' : `v${version}`;
  const linkedScreenNames = screens
    .filter((s) => s.reqId === req.id || s.dependencies.some((d) => d.reqId === req.id))
    .map((s) => s.name.zh);
  const screenSummary = linkedScreenNames.length > 0 ? linkedScreenNames.join('、') : req.title.zh;

  return [
    {
      id: `draft-${req.id}-fe`,
      reqId: req.id,
      version,
      moduleTag: 'frontend',
      title: {
        zh: `[前端] ${req.title.zh} 界面与数据驱动绑定 (${verLabel})`,
        en: `[FE] ${req.title.en} UI & Data Binding (${verEn})`,
      },
      description: {
        zh: `复用 ${screenSummary} Mock JSON 与 dce6 Token 实现交互视图及表单校验。`,
        en: `Implement UI views with reusable Mock JSON and dce6 tokens.`,
      },
    },
    {
      id: `draft-${req.id}-be`,
      reqId: req.id,
      version,
      moduleTag: 'backend',
      title: {
        zh: `[后端] ${req.title.zh} 规则引擎与持久化接口 (${verLabel})`,
        en: `[BE] ${req.title.en} API & Rules (${verEn})`,
      },
      description: {
        zh: `按 PRD 第 ${req.draftSections.length} 章节规则完成校验接口、权限拦截与审计日志。`,
        en: `Implement backend validation, permissions, and audit APIs per PRD rules.`,
      },
    },
    {
      id: `draft-${req.id}-qa`,
      reqId: req.id,
      version,
      moduleTag: 'qa',
      title: {
        zh: `[测试] ${req.title.zh} 验收用例与边界回归 (${verLabel})`,
        en: `[QA] ${req.title.en} Verification Suite (${verEn})`,
      },
      description: {
        zh: `覆盖核心规则阈值、异常兜底与全链路端到端验收标准。`,
        en: `Cover threshold rules, edge fallbacks, and E2E acceptance criteria.`,
      },
    },
  ];
}

export function mapDevTicketExternalStatus(
  provider: DevTicketProvider,
  status: DevTicketStatus,
): string {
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
      return '飞书项目 · 待处理';
    case 'in_progress':
      return '飞书项目 · 进行中';
    case 'in_review':
      return '飞书项目 · 验收中';
    case 'done':
      return '飞书项目 · 已完成';
  }
}

/**
 * Materializes a manual R&D ticket record with external tracking metadata.
 */
export function createDevTicketFromDraft(
  draft: DevTicketDraft,
  provider: DevTicketProvider,
  project: ProjectSummary,
  sequenceNum: number,
): DevTicketItem {
  const num = 200 + sequenceNum;
  const repoSlug = project.repoSlug || 'team/open-design';
  const externalId =
    provider === 'gitlab_issue' ? `GL-${num}` : `FS-TASK-${num}`;
  const externalUrl =
    provider === 'gitlab_issue'
      ? `https://gitlab.example.test/${repoSlug}/-/issues/${num}`
      : `https://project.feishu.cn/${project.id}/story/detail/${num}`;

  return {
    id: `tkt-${Date.now().toString(36)}-${sequenceNum}`,
    reqId: draft.reqId,
    projectId: project.id,
    version: draft.version,
    provider,
    moduleTag: draft.moduleTag,
    title: draft.title,
    externalId,
    externalUrl,
    status: 'todo',
    externalStatus: mapDevTicketExternalStatus(provider, 'todo'),
    syncDirection: 'pushed',
    lastSyncedAt: formatTimeNow(),
  };
}

/**
 * Updates ticket state in either push (local -> external) or pull (external -> local) mode.
 */
export function syncDevTicketStatus(
  ticket: DevTicketItem,
  nextStatus: DevTicketStatus,
  direction: 'pushed' | 'pulled',
): DevTicketItem {
  return {
    ...ticket,
    status: nextStatus,
    externalStatus: mapDevTicketExternalStatus(ticket.provider, nextStatus),
    syncDirection: direction,
    lastSyncedAt: formatTimeNow(),
  };
}

export function buildFeishuBotNotification(
  channel: FeishuNotificationChannel,
  botSettings: FeishuBotSettingsLike,
  payload: { titleZh: string; titleEn: string; summaryZh: string; summaryEn: string },
): FeishuNotificationEvent {
  const enabled =
    (channel === 'review_ready' && botSettings.notifyOnReviewReady) ||
    (channel === 'prototype_outdated' && botSettings.notifyOnPrototypeOutdated) ||
    (channel === 'comment_mention' && botSettings.notifyOnCommentMention) ||
    (channel === 'bot_intake' && botSettings.enableBotChatCommand);

  return {
    id: `fbot-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    channel,
    title: { zh: payload.titleZh, en: payload.titleEn },
    summary: { zh: payload.summaryZh, en: payload.summaryEn },
    status: enabled ? 'sent' : 'disabled',
    createdAt: formatTimeNow(),
  };
}
