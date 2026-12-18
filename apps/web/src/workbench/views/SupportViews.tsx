import type { FeishuBotConfigDto, FeishuLinkStatus, UpdateFeishuBotConfigRequest } from '@open-design/contracts';
import { FeishuLinkBlock } from '../../components/settings/account/FeishuLinkBlock';
import { FeishuWriteAllowlistAdmin } from '../components/FeishuWriteAllowlistAdmin';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AgentIcon } from '../../components/AgentIcon';
import { SettingsSelectPresentation } from '../../components/settings/SettingsSelect';
import { I18nProvider } from '../../i18n';
import { WorkbenchDropdown } from '../components/WorkbenchDropdown';
import type {
  AgentConnectionStatus,
  AgentProviderId,
  AutomationRule,
  FeishuGateSummary,
  FeishuNotificationEvent,
  LocalizedText,
  MemoryEntry,
  ProjectSummary,
  PromotedDesignComponent,
  WorkbenchLocale,
} from '../types';

export interface MemoryViewProps {
  locale: WorkbenchLocale;
  projects: ProjectSummary[];
  selectedProjectId?: string;
  memories: MemoryEntry[];
  accountMemory?: ReactNode;
  onSelectProject?: (id: string) => void;
  busy?: boolean;
  disabledMemoryIds?: readonly string[];
  onToggleApplyMemory?: (projectId: string, memoryId: string) => void;
  onAddMemory: (entry: {
    projectId: string;
    title: LocalizedText;
    description: LocalizedText;
  }) => boolean | void | Promise<boolean | void>;
  onDeleteMemory?: (id: string) => void;
}

export function MemoryView({
  locale,
  projects,
  selectedProjectId,
  memories,
  accountMemory,
  onSelectProject,
  busy = false,
  disabledMemoryIds = [],
  onToggleApplyMemory,
  onAddMemory,
  onDeleteMemory,
}: MemoryViewProps) {
  const isZh = locale === 'zh';
  const [showAccountMemory, setShowAccountMemory] = useState(false);
  const [localProjectFilter, setProjectFilter] = useState<string>(selectedProjectId ?? 'all');
  const projectFilter = onSelectProject ? selectedProjectId ?? '' : localProjectFilter;
  const [sourceFilter, setSourceFilter] = useState<'all' | 'implicit_chat' | 'manual'>(
    'all',
  );
  const [titleInput, setTitleInput] = useState('');
  const [descInput, setDescInput] = useState('');
  const [targetProjectId, setTargetProjectId] = useState<string>(
    selectedProjectId ?? projects[0]?.id ?? '',
  );

  const projectById = useMemo(() => {
    const map = new Map<string, ProjectSummary>();
    for (const p of projects) {
      map.set(p.id, p);
    }
    return map;
  }, [projects]);

  const filteredMemories = useMemo(() => {
    return memories.filter((item) => {
      if (projectFilter !== 'all' && item.projectId !== projectFilter) return false;
      if (sourceFilter !== 'all' && item.source !== sourceFilter) return false;
      return true;
    });
  }, [memories, projectFilter, sourceFilter]);

  const handleAdd = async () => {
    const t = titleInput.trim();
    const d = descInput.trim();
    const pid = onSelectProject ? selectedProjectId : targetProjectId || projects[0]?.id;
    if (!t || !d || !pid) return;
    const result = await onAddMemory({
      projectId: pid,
      title: { zh: t, en: t },
      description: { zh: d, en: d },
    });
    if (result !== false) {
      setTitleInput('');
      setDescInput('');
    }
  };

  const accountVisible = showAccountMemory && Boolean(accountMemory);
  const memoryScope = accountMemory ? (
    <div className="wb-tabs" role="group" aria-label={isZh ? '记忆范围' : 'Memory scope'}>
      <button type="button" className={`wb-tab${accountVisible ? '' : ' is-active'}`} aria-pressed={!accountVisible}
        onClick={() => setShowAccountMemory(false)}>
        {isZh ? '项目记忆' : 'Project memory'}
      </button>
      <button type="button" className={`wb-tab${accountVisible ? ' is-active' : ''}`} aria-pressed={accountVisible}
        onClick={() => setShowAccountMemory(true)}>
        {isZh ? '账户记忆' : 'Account memory'}
      </button>
    </div>
  ) : null;

  if (accountVisible) {
    return (
      <div className="wb-page">
        <header className="wb-page-header">
          <h1 className="wb-page-title">{isZh ? '账户记忆库' : 'Account Memory'}</h1>
          {memoryScope}
        </header>
        {accountMemory}
      </div>
    );
  }

  return (
    <div className="wb-page">
      <header className="wb-page-header">
        <div>
          <h1 className="wb-page-title">
            {isZh ? '项目记忆库' : 'Project Memory'}
          </h1>
          {onSelectProject ? null : (
            <p className="wb-home-subtitle" style={{ marginTop: 4 }}>
              {isZh ? '沉淀对话隐式偏好与显式产品规范，在需求拆解与原型生成时自动注入上下文。'
                : 'Captures implicit chat preferences and explicit product rules for requirement & prototype generation.'}
            </p>
          )}
        </div>

        <div className="wb-header-actions">
          {memoryScope}
          <WorkbenchDropdown
            ariaLabel={isZh ? '筛选项目记忆' : 'Filter memory by project'}
            size="sm"
            value={projectFilter}
            options={[
              ...(!onSelectProject ? [{ value: 'all', label: isZh ? '全部项目' : 'All Projects' }] : []),
              ...projects.map((proj) => ({ value: proj.id, label: proj.name[locale] })),
            ]}
            onChange={onSelectProject ?? setProjectFilter}
          />

          {onSelectProject ? null : <div className="wb-tabs">
            {(['all', 'implicit_chat', 'manual'] as const).map((src) => (
              <button
                key={src}
                type="button"
                className={`wb-tab ${sourceFilter === src ? 'is-active' : ''}`}
                onClick={() => setSourceFilter(src)}
              >
                {src === 'all'
                  ? isZh
                    ? '全部'
                    : 'All'
                  : src === 'implicit_chat'
                    ? isZh
                      ? '对话隐式沉淀'
                      : 'Implicit Chat'
                    : isZh
                      ? '手动规范'
                      : 'Manual'}
              </button>
            ))}
          </div>}
        </div>
      </header>

      <div className="wb-panel-card">
        <div className="wb-section-head">
          <span className="wb-section-title">
            {isZh ? '新增长期记忆条目' : 'Add Memory Rule'}
          </span>
          {onSelectProject ? null : <WorkbenchDropdown
            ariaLabel={isZh ? '选择记忆归属项目' : 'Target project for memory'}
            size="sm"
            align="right"
            value={targetProjectId}
            options={projects.map((proj) => ({ value: proj.id, label: proj.name[locale] }))}
            onChange={setTargetProjectId}
          />}
        </div>

        <div className="wb-agent-fields">
          <input
            className="wb-input"
            value={titleInput}
            onChange={(event) => setTitleInput(event.target.value)}
            placeholder={isZh ? '记忆标题（如：告警抽屉默认宽度 520px）' : 'Memory title'}
          />
          <input
            className="wb-input"
            value={descInput}
            onChange={(event) => setDescInput(event.target.value)}
            placeholder={
              isZh
                ? '详细约束或领域约定描述…'
                : 'Constraint or domain convention detail…'
            }
          />
        </div>

        <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
          <button
            type="button"
            className="wb-btn-primary wb-btn-sm"
            disabled={busy || !titleInput.trim() || !descInput.trim() || !(onSelectProject ? selectedProjectId : targetProjectId)}
            onClick={() => void handleAdd()}
          >
            {isZh ? '写入记忆库' : 'Save Memory'}
          </button>
        </div>
      </div>

      <div className="wb-list-card">
        {filteredMemories.length === 0 ? (
          <div style={{ padding: 24, textAlign: 'center', fontSize: 13 }} className="wb-muted">
            {isZh ? '暂无匹配的记忆条目' : 'No matching memory entries'}
          </div>
        ) : (
          filteredMemories.map((item) => {
            const proj = projectById.get(item.projectId);
            return (
              <div key={item.id} className="wb-row-item" style={{ cursor: 'default' }}>
                <div className="wb-row-main">
                  <div className="wb-row-title">
                    <span>{item.title[locale]}</span>
                    <span
                      className={`wb-badge ${
                        item.source === 'implicit_chat' ? 'is-brand' : ''
                      }`}
                    >
                      {item.source === 'implicit_chat'
                        ? isZh
                          ? '对话隐式沉淀'
                          : 'Implicit Chat'
                        : isZh
                          ? '手动添加'
                          : 'Manual'}
                    </span>
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.5 }}>
                    {item.description[locale]}
                  </div>
                  <div className="wb-row-meta">
                    <span>{proj ? proj.name[locale] : item.projectId}</span>
                    <span>·</span>
                    <span>{item.updatedAt}</span>
                  </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                  {onToggleApplyMemory ? (() => {
                    const isApplied = !disabledMemoryIds.includes(item.id);
                    return (
                      <button
                        type="button"
                        className={`wb-btn wb-btn-sm ${isApplied ? 'wb-btn-primary' : ''}`}
                        aria-pressed={isApplied}
                        disabled={busy}
                        onClick={() => onToggleApplyMemory(item.projectId, item.id)}
                      >
                        {isApplied
                          ? isZh
                            ? '已应用'
                            : 'Applied'
                          : isZh
                            ? '未应用（点击启用）'
                            : 'Paused'}
                      </button>
                    );
                  })() : null}
                  {onDeleteMemory ? (
                    <button
                      type="button"
                      className="wb-btn-ghost wb-btn-sm"
                      disabled={busy}
                      onClick={() => {
                        if (window.confirm(isZh ? `移除记忆「${item.title[locale]}」？` : `Remove memory “${item.title[locale]}”?`)) {
                          onDeleteMemory(item.id);
                        }
                      }}
                    >
                      {isZh ? '移除' : 'Remove'}
                    </button>
                  ) : null}
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

export interface AutomationViewProps {
  locale: WorkbenchLocale;
  projects: ProjectSummary[];
  selectedProjectId?: string;
  rules: AutomationRule[];
  scheduled?: boolean;
  busy?: boolean;
  onCreateRuleFromPrompt: (projectId: string, prompt: string, time?: string) => void | Promise<boolean>;
  onToggleRule: (id: string) => void;
  onRunRule?: (id: string) => void;
  onDeleteRule?: (id: string) => void;
  children?: ReactNode;
}

export function AutomationView({
  locale,
  projects,
  selectedProjectId,
  rules,
  scheduled = false,
  busy = false,
  onCreateRuleFromPrompt,
  onToggleRule,
  onRunRule,
  onDeleteRule,
  children,
}: AutomationViewProps) {
  const isZh = locale === 'zh';
  const [promptInput, setPromptInput] = useState('');
  const [scheduleTime, setScheduleTime] = useState('');
  const [targetProjectId, setTargetProjectId] = useState<string>(
    selectedProjectId ?? projects[0]?.id ?? '',
  );

  const projectById = useMemo(() => {
    const map = new Map<string, ProjectSummary>();
    for (const p of projects) {
      map.set(p.id, p);
    }
    return map;
  }, [projects]);

  useEffect(() => {
    if (selectedProjectId && projectById.has(selectedProjectId)) {
      setTargetProjectId(selectedProjectId);
      return;
    }
    setTargetProjectId((previous) => projectById.has(previous) ? previous : projects[0]?.id ?? '');
  }, [projectById, projects, selectedProjectId]);

  const handleCreate = async () => {
    const trimmed = promptInput.trim();
    const pid = targetProjectId || projects[0]?.id || '';
    if (!trimmed || !pid || busy || (scheduled && !scheduleTime)) return;
    const created = await (scheduled
      ? onCreateRuleFromPrompt(pid, trimmed, scheduleTime)
      : onCreateRuleFromPrompt(pid, trimmed));
    if (created !== false) setPromptInput('');
  };

  return (
    <div className="wb-page">
      <header className="wb-page-header">
        <div>
          <h1 className="wb-page-title">
            {isZh ? '需求与原型自动化' : 'Workflow Automation'}
          </h1>
          <p className="wb-home-subtitle" style={{ marginTop: 4 }}>
            {scheduled
              ? isZh ? '为项目设定每天执行的自动化任务。' : 'Schedule daily automation for a project.'
              : isZh ? '用自然语言配置飞书文档同步、原型漂移检测与版本确认后的自动通知规则。'
                : 'Describe triggers in natural language to automate Feishu sync, prototype checks, and alerts.'}
          </p>
        </div>
      </header>

      <div className="wb-composer">
        <div className="wb-composer-top">
          <span className="wb-section-title">
            {isZh ? '自然语言创建自动化规则' : 'Create Rule from Prompt'}
          </span>
          <WorkbenchDropdown
            ariaLabel={isZh ? '自动化所属项目' : 'Automation target project'}
            size="sm"
            align="right"
            value={targetProjectId}
            options={projects.map((proj) => ({ value: proj.id, label: proj.name[locale] }))}
            onChange={setTargetProjectId}
          />
        </div>

        <textarea
          className="wb-composer-textarea"
          style={{ minHeight: 56 }}
          value={promptInput}
          onChange={(event) => setPromptInput(event.target.value)}
          placeholder={
            scheduled
              ? isZh ? '例如：检查本项目的需求和原型是否一致，并列出差异。'
                : 'For example, check this project’s requirements and prototypes and list any differences.'
              : isZh ? '例如：当需求确认锁定新版本时，自动检测关联原型是否漂移并向飞书群发送摘要…'
                : 'e.g., When a requirement version is confirmed, check linked prototypes for drift and notify Feishu…'
          }
        />

        <div className="wb-composer-actions">
          {scheduled ? (
            <label className="wb-soft">
              {isZh ? '每日执行时间' : 'Daily run time'}{' '}
              <input type="time" value={scheduleTime} onChange={(event) => setScheduleTime(event.target.value)} />
              {' '}{Intl.DateTimeFormat().resolvedOptions().timeZone}
            </label>
          ) : (
            <span className="wb-soft" style={{ fontSize: 12 }}>
              {isZh ? '支持触发器：版本确认 / 飞书评论 / 原型漂移 / 定时巡检'
                : 'Triggers: Version Confirm / Feishu Comment / Drift / Schedule'}
            </span>
          )}
          <button
            type="button"
            className="wb-btn-primary wb-btn-sm"
            disabled={busy || !promptInput.trim() || !targetProjectId || (scheduled && !scheduleTime)}
            onClick={handleCreate}
          >
            {isZh ? '创建规则' : 'Create Rule'}
          </button>
        </div>
        {scheduled && <p className="wb-muted">{isZh ? '新规则默认停用，核对后再启用。' : 'New rules are paused. Review a rule before enabling it.'}</p>}
      </div>

      <div className="wb-list-card">
        {rules.length === 0 ? (
          <div style={{ padding: 24, textAlign: 'center', fontSize: 13 }} className="wb-muted">
            {isZh ? '暂无自动化规则' : 'No automation rules yet'}
          </div>
        ) : (
          rules.map((rule) => {
            const proj = projectById.get(rule.projectId);
            return (
              <div key={rule.id} className="wb-row-item" style={{ cursor: 'default' }}>
                <div className="wb-row-main">
                  <div className="wb-row-title">
                    <span>{rule.name[locale]}</span>
                    <span className={`wb-badge ${rule.active ? 'is-success' : ''}`}>
                      {rule.triggerLabel[locale]}
                    </span>
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.5 }}>
                    {rule.description[locale]}
                  </div>
                  <div className="wb-row-meta">
                    <span>{proj ? proj.name[locale] : rule.projectId}</span>
                    <span>·</span>
                    <span>
                      {rule.lastRunAt
                        ? `${isZh ? '上次运行：' : 'Last run: '}${rule.lastRunAt}`
                        : isZh
                          ? '尚未运行'
                          : 'Never run'}
                    </span>
                    {rule.lastRunResult && <span>{rule.lastRunResult[locale]}</span>}
                  </div>
                </div>

                <div className="wb-row-metrics">
                  {onRunRule ? (
                    <button
                      type="button"
                      className="wb-btn wb-btn-sm"
                      disabled={busy}
                    onClick={() => onRunRule(rule.id)}
                    >
                      {isZh ? '立即运行' : 'Run Now'}
                    </button>
                  ) : null}

                  <button
                    type="button"
                    role="switch"
                    aria-checked={rule.active}
                    aria-label={rule.active
                      ? isZh ? `暂停 ${rule.name[locale]}` : `Pause ${rule.name[locale]}`
                      : isZh ? `启用 ${rule.name[locale]}` : `Enable ${rule.name[locale]}`}
                    className={`wb-switch ${rule.active ? 'is-on' : ''}`}
                    disabled={busy}
                    onClick={() => onToggleRule(rule.id)}
                  >
                    <span className="wb-switch-thumb" />
                  </button>

                  {onDeleteRule ? (
                    <button
                      type="button"
                      className="wb-btn-ghost wb-btn-sm"
                      disabled={busy}
                      onClick={() => {
                        if (window.confirm(isZh ? `删除规则「${rule.name[locale]}」？` : `Delete rule “${rule.name[locale]}”?`)) {
                          onDeleteRule(rule.id);
                        }
                      }}
                    >
                      {isZh ? '删除' : 'Delete'}
                    </button>
                  ) : null}
                </div>
              </div>
            );
          })
        )}
      </div>
      {children}
    </div>
  );
}

export interface WorkbenchAgentConfig {
  id: AgentProviderId;
  name: string;
  status: AgentConnectionStatus;
  authUnverified?: boolean;
  accountLabel?: string;
  apiKeyMasked?: string;
  loginFileName?: string;
}

export interface FeishuBotToggleConfig {
  notifyOnReviewReady: boolean;
  notifyOnPrototypeOutdated: boolean;
  notifyOnCommentMention: boolean;
  enableBotChatCommand: boolean;
}

interface FeishuBotSettingsProps {
  projects: readonly ProjectSummary[];
  projectId?: string;
  returnProjectId?: string;
  projectNotice?: ReactNode;
  config: FeishuBotConfigDto | null;
  busy: boolean;
  onSelectProject: (id: string) => void;
  onSave: (input: UpdateFeishuBotConfigRequest) => Promise<boolean>;
}

export interface SettingsViewProps {
  locale: WorkbenchLocale;
  initialSection?: 'agents' | 'feishu' | 'design-system';
  onSelectSection?: (section: NonNullable<SettingsViewProps['initialSection']>) => void;
  agents: WorkbenchAgentConfig[];
  feishuGate: FeishuGateSummary;
  botSettings: FeishuBotToggleConfig;
  liveAgentSettings?: ReactNode;
  liveDesignSystemSettings?: ReactNode;
  liveBot?: FeishuBotSettingsProps;
  notifications?: readonly FeishuNotificationEvent[];
  promotedComponents?: readonly PromotedDesignComponent[];
  importedDesignSystems?: string[];
  onConnectAgent?: (
    id: AgentProviderId,
    payload: { apiKey?: string; loginFileName?: string },
  ) => void;
  onReauthAgent?: (id: AgentProviderId) => void;
  onDisconnectAgent?: (id: AgentProviderId) => void;
  onFeishuStatusChange?: (status: FeishuLinkStatus) => void;
  onFeishuQrBind?: () => void;
  onFeishuGrantScopes?: () => void;
  onFeishuDisconnect?: () => void;
  onUpdateBotSettings?: (next: FeishuBotToggleConfig) => void;
  onTriggerTestNotification?: () => void;
  onImportDesignSystem?: (fileName: string) => void;
  onResetLocalDraft?: () => void;
}

const ALLOWED_AGENT_IDS: readonly AgentProviderId[] = ['codex', 'claude', 'cursor', 'antigravity'];

const AGENT_DISPLAY_META: Record<
  AgentProviderId,
  { label: string; iconId: string; hintZh: string; hintEn: string }
> = {
  codex: {
    label: 'Codex',
    iconId: 'codex',
    hintZh: '支持 API Key 或本地 Codex 登录态文件接入',
    hintEn: 'Connect via API key or local Codex auth file',
  },
  claude: {
    label: 'Claude',
    iconId: 'claude',
    hintZh: '支持 Anthropic API Key 或 Claude 登录凭证接入',
    hintEn: 'Connect via Anthropic API key or Claude login file',
  },
  cursor: {
    label: 'Cursor',
    iconId: 'cursor-agent',
    hintZh: '支持 Cursor Agent 登录凭证或令牌接入',
    hintEn: 'Connect via Cursor Agent login credentials or token',
  },
  antigravity: {
    label: 'Antigravity',
    iconId: 'antigravity',
    hintZh: '支持 Antigravity CLI (agy) 交互登录或 OAuth 凭证文件接入',
    hintEn: 'Connect via Antigravity CLI (agy) interactive login or OAuth token file',
  },
};

function agentStatusBadge(
  status: AgentConnectionStatus,
  isZh: boolean,
): { label: string; className: string } {
  switch (status) {
    case 'connected':
      return {
        label: isZh ? '已连接' : 'Connected',
        className: 'is-success',
      };
    case 'expired':
      return {
        label: isZh ? '凭证已过期' : 'Expired',
        className: 'is-danger',
      };
    case 'unconnected':
    default:
      return {
        label: isZh ? '未连接' : 'Unconnected',
        className: '',
      };
  }
}

function FeishuBotTargetForm({ config, busy, onSave, isZh }: {
  config: FeishuBotConfigDto;
  busy: boolean;
  onSave: FeishuBotSettingsProps['onSave'];
  isZh: boolean;
}) {
  const [chatId, setChatId] = useState(config.chatId ?? '');
  const [webhook, setWebhook] = useState('');
  const [webhookSecret, setWebhookSecret] = useState('');

  return (
    <form className="wb-card" onSubmit={(event) => {
      event.preventDefault();
      void onSave({
        chatId: chatId.trim() || null,
        ...(webhook.trim() ? { webhookUrl: webhook.trim() } : {}),
        ...(webhookSecret.trim() ? { webhookSecret: webhookSecret.trim() } : {}),
      }).then((saved) => {
        if (saved) {
          setWebhook('');
          setWebhookSecret('');
        }
      });
    }}>
      <label className="wb-field">
        <span>{isZh ? '飞书群 ID' : 'Feishu chat ID'}</span>
        <input className="wb-input" value={chatId} onChange={(event) => setChatId(event.target.value)} placeholder="oc_…" />
      </label>
      <label className="wb-field">
        <span>{isZh ? '机器人 Webhook 地址' : 'Bot webhook URL'}</span>
        <input className="wb-input" type="password" autoComplete="off" value={webhook} onChange={(event) => setWebhook(event.target.value)} />
      </label>
      <label className="wb-field">
        <span>{isZh ? 'Webhook 签名密钥' : 'Webhook signing secret'}</span>
        <input className="wb-input" type="password" autoComplete="off" value={webhookSecret} onChange={(event) => setWebhookSecret(event.target.value)} />
      </label>
      <button className="wb-btn" type="submit" disabled={busy}>{isZh ? '保存投递目标' : 'Save destination'}</button>
    </form>
  );
}

export function SettingsView({
  locale,
  initialSection = 'agents',
  onSelectSection,
  agents,
  feishuGate,
  botSettings,
  liveAgentSettings,
  liveDesignSystemSettings,
  liveBot,
  notifications = [],
  promotedComponents = [],
  importedDesignSystems = [],
  onConnectAgent,
  onReauthAgent,
  onDisconnectAgent,
  onFeishuStatusChange,
  onFeishuQrBind,
  onFeishuGrantScopes,
  onFeishuDisconnect,
  onUpdateBotSettings,
  onTriggerTestNotification,
  onImportDesignSystem,
  onResetLocalDraft,
}: SettingsViewProps) {
  const isZh = locale === 'zh';
  const [section, setSection] = useState<'agents' | 'feishu' | 'design-system'>(
    initialSection,
  );
  const [apiKeys, setApiKeys] = useState<Partial<Record<AgentProviderId, string>>>({});
  const [loginFiles, setLoginFiles] = useState<Partial<Record<AgentProviderId, string>>>({});
  const dsFileInputRef = useRef<HTMLInputElement | null>(null);
  const agentFileInputRefs = useRef<Partial<Record<AgentProviderId, HTMLInputElement | null>>>({});

  useEffect(() => {
    setSection(initialSection);
  }, [initialSection]);

  const strictAgents = useMemo(() => {
    const byId = new Map<AgentProviderId, WorkbenchAgentConfig>();
    for (const item of agents) {
      if (ALLOWED_AGENT_IDS.includes(item.id)) {
        byId.set(item.id, item);
      }
    }
    return ALLOWED_AGENT_IDS.map((id) => {
      const existing = byId.get(id);
      if (existing) return existing;
      return {
        id,
        name: AGENT_DISPLAY_META[id].label,
        status: 'unconnected' as const,
      };
    });
  }, [agents]);

  const toggleBotField = (key: keyof FeishuBotToggleConfig) => {
    onUpdateBotSettings?.({
      ...botSettings,
      [key]: !botSettings[key],
    });
  };

  const settingsTabs = [
    { id: 'agents', label: isZh ? 'AI 代理' : 'AI Agents' },
    { id: 'feishu', label: isZh ? '飞书授权与机器人' : 'Feishu & Bot' },
    { id: 'design-system', label: isZh ? '设计体系' : 'Design System' },
  ] as const;
  const selectSection = (id: typeof section) => {
    setSection(id);
    onSelectSection?.(id);
  };

  const content = (
    <div className="wb-page">
      <header className="wb-page-header">
        <div>
          <h1 className="wb-page-title">
            {isZh ? '工作台设置' : 'Workbench Settings'}
          </h1>
          <p className="wb-home-subtitle" style={{ marginTop: 4 }}>
            {isZh
              ? '管理 AI 代理连接、飞书账号与文档权限，以及团队默认设计体系。'
              : 'Configure AI agents, Feishu binding & bot notifications, and team design system.'}
          </p>
        </div>

        <div className="wb-tabs" role="tablist" aria-label={isZh ? '设置分类' : 'Settings sections'}>
          {settingsTabs.map((tab, index) => (
            <button key={tab.id} id={`wb-settings-tab-${tab.id}`} type="button" role="tab"
              tabIndex={section === tab.id ? 0 : -1}
              aria-selected={section === tab.id} aria-controls="wb-settings-panel"
              className={`wb-tab ${section === tab.id ? 'is-active' : ''}`}
              onClick={() => selectSection(tab.id)}
              onKeyDown={(event) => {
                const last = settingsTabs.length - 1;
                const nextIndex = event.key === 'ArrowRight' ? (index + 1) % settingsTabs.length
                  : event.key === 'ArrowLeft' ? (index + last) % settingsTabs.length
                    : event.key === 'Home' ? 0 : event.key === 'End' ? last : -1;
                const next = settingsTabs[nextIndex];
                if (!next) return;
                event.preventDefault();
                selectSection(next.id);
                document.getElementById(`wb-settings-tab-${next.id}`)?.focus();
              }}
            >{tab.label}</button>
          ))}
        </div>
      </header>

      <div role="tabpanel" id="wb-settings-panel" aria-labelledby={`wb-settings-tab-${section}`}>
      {section === 'agents' ? (
        liveAgentSettings ?? <section className="wb-settings-grid">
          {strictAgents.map((agent) => {
            const meta = AGENT_DISPLAY_META[agent.id];
            const badge = agentStatusBadge(agent.status, isZh);
            const apiKeyDraft = apiKeys[agent.id] ?? '';
            const loginFileDraft = loginFiles[agent.id] ?? agent.loginFileName ?? '';

            return (
              <div key={agent.id} className="wb-agent-card">
                <div className="wb-agent-head">
                  <div className="wb-agent-identity">
                    <AgentIcon id={meta.iconId} size={28} />
                    <div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span style={{ fontSize: 14, fontWeight: 700, color: 'var(--text-strong)' }}>
                          {meta.label}
                        </span>
                        <span className={`wb-badge ${badge.className}`}>
                          {badge.label}
                        </span>
                      </div>
                      <div className="wb-muted" style={{ fontSize: 12 }}>
                        {isZh ? meta.hintZh : meta.hintEn}
                      </div>
                    </div>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    {agent.status === 'expired' ? (
                      <button
                        type="button"
                        className="wb-btn-primary wb-btn-sm"
                        onClick={() => onReauthAgent?.(agent.id)}
                      >
                        {isZh ? '重新授权' : 'Re-auth'}
                      </button>
                    ) : null}

                    {agent.status === 'connected' ? (
                      <>
                        <button
                          type="button"
                          className="wb-btn wb-btn-sm"
                          onClick={() => onReauthAgent?.(agent.id)}
                        >
                          {isZh ? '刷新连接' : 'Refresh'}
                        </button>
                        <button
                          type="button"
                          className="wb-btn-ghost wb-btn-sm"
                          onClick={() => onDisconnectAgent?.(agent.id)}
                        >
                          {isZh ? '断开' : 'Disconnect'}
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="wb-btn-primary wb-btn-sm"
                        onClick={() =>
                          onConnectAgent?.(agent.id, {
                            apiKey: apiKeyDraft.trim() || undefined,
                            loginFileName: loginFileDraft || undefined,
                          })
                        }
                      >
                        {isZh ? '连接代理' : 'Connect'}
                      </button>
                    )}
                  </div>
                </div>

                <div className="wb-agent-fields">
                  <label className="wb-field">
                    <span className="wb-field-label">API Key</span>
                    <input
                      type="password"
                      className="wb-input wb-mono"
                      value={apiKeyDraft}
                      placeholder={agent.apiKeyMasked ?? 'sk-••••••••••••••••'}
                      onChange={(event) =>
                        setApiKeys((prev) => ({
                          ...prev,
                          [agent.id]: event.target.value,
                        }))
                      }
                    />
                  </label>

                  <div className="wb-field">
                    <span className="wb-field-label">
                      {isZh ? '登录凭证文件' : 'Login Credential File'}
                    </span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <input
                        className="wb-input wb-mono"
                        value={loginFileDraft}
                        placeholder={isZh ? '未选择 auth.json' : 'No auth.json selected'}
                        onChange={(event) =>
                          setLoginFiles((prev) => ({
                            ...prev,
                            [agent.id]: event.target.value,
                          }))
                        }
                      />
                      <button
                        type="button"
                        className="wb-btn"
                        style={{ flexShrink: 0 }}
                        onClick={() => agentFileInputRefs.current[agent.id]?.click()}
                      >
                        {isZh ? '选择文件' : 'Browse'}
                      </button>
                      <input
                        ref={(node) => {
                          agentFileInputRefs.current[agent.id] = node;
                        }}
                        type="file"
                        hidden
                        onChange={(event) => {
                          const file = event.target.files?.[0];
                          if (file) {
                            setLoginFiles((prev) => ({
                              ...prev,
                              [agent.id]: file.name,
                            }));
                          }
                          event.target.value = '';
                        }}
                      />
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </section>
      ) : null}

      {section === 'feishu' ? (
        <section className="wb-settings-grid">
          {liveBot ? (
            <div className="wb-feishu-steps">
              <FeishuLinkBlock onStatusChange={onFeishuStatusChange} returnProjectId={liveBot.returnProjectId} />
            </div>
          ) : <div className="wb-feishu-steps">
            <div className="wb-card">
              <div className="wb-section-head">
                <span className="wb-section-title">
                  {isZh ? '步骤 1：飞书扫码绑定账号' : 'Step 1: Feishu QR Account Bind'}
                </span>
                <span
                  className={`wb-badge ${feishuGate.step >= 1 ? 'is-success' : 'is-warning'}`}
                >
                  {feishuGate.step >= 1
                    ? isZh
                      ? '已绑定'
                      : 'Bound'
                    : isZh
                      ? '待扫码'
                      : 'Pending QR'}
                </span>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
                <div className="wb-qr-box">
                  {feishuGate.step >= 1 ? 'QR OK' : 'FEISHU QR'}
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8, flex: 1 }}>
                  <div style={{ fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.5 }}>
                    {feishuGate.accountName
                      ? isZh
                        ? `当前绑定账号：${feishuGate.accountName}`
                        : `Bound account: ${feishuGate.accountName}`
                      : isZh
                        ? '使用飞书移动端扫码登录，以个人身份读取和回写团队需求文档。'
                        : 'Scan with Feishu mobile to bind your identity for doc sync.'}
                  </div>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    {feishuGate.step === 0 ? (
                      <button
                        type="button"
                        className="wb-btn-primary wb-btn-sm"
                        onClick={() => onFeishuQrBind?.()}
                      >
                        {isZh ? '完成扫码绑定' : 'Complete QR Bind'}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="wb-btn wb-btn-sm"
                        onClick={() => onFeishuDisconnect?.()}
                      >
                        {isZh ? '解除绑定' : 'Unbind'}
                      </button>
                    )}
                  </div>
                </div>
              </div>
            </div>

            <div className="wb-card">
              <div className="wb-section-head">
                <span className="wb-section-title">
                  {isZh ? '步骤 2：飞书文档读写授权' : 'Step 2: Document Scope Authorization'}
                </span>
                <span
                  className={`wb-badge ${
                    feishuGate.allowedWrite && feishuGate.allowedConfirm
                      ? 'is-success'
                      : 'is-danger'
                  }`}
                >
                  {feishuGate.allowedWrite && feishuGate.allowedConfirm
                    ? isZh
                      ? '权限完整'
                      : 'Authorized'
                    : isZh
                      ? '缺少权限'
                      : 'Scope Needed'}
                </span>
              </div>

              <div style={{ fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.5 }}>
                {feishuGate.reauthReason
                  ? feishuGate.reauthReason
                  : feishuGate.missingScopes.length > 0
                    ? `${isZh ? '待授予权限：' : 'Missing scopes: '}${feishuGate.missingScopes.join(', ')}`
                    : isZh
                      ? '已具备写入飞书文档、锁定版本快照与读取评论权限。'
                      : 'Granted write, version confirm, and comment read scopes.'}
              </div>

              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="wb-btn-primary wb-btn-sm"
                  disabled={feishuGate.step === 0}
                  onClick={() => onFeishuGrantScopes?.()}
                >
                  {feishuGate.allowedWrite
                    ? isZh
                      ? '重新校验文档权限'
                      : 'Re-verify Doc Scopes'
                    : isZh
                      ? '授予文档读写权限'
                      : 'Grant Doc Scopes'}
                </button>
              </div>
            </div>
          </div>}

          {liveBot ? <FeishuWriteAllowlistAdmin locale={locale} /> : null}

          <div className="wb-card">
            <div className="wb-section-head">
              <span className="wb-section-title">
                {isZh ? '飞书应用内机器人通知与指令' : 'In-Product Feishu Bot Notifications & Chat'}
              </span>
              <span className="wb-badge">
                {isZh ? '应用内消息通道' : 'Feishu Bot'}
              </span>
            </div>

            {liveBot ? (
              <>
                <WorkbenchDropdown
                  ariaLabel={isZh ? '机器人所属项目' : 'Bot project'}
                  value={liveBot.projectId ?? ''}
                  options={[
                    ...(!liveBot.projectId ? [{ value: '', label: isZh ? '选择项目' : 'Select a project', disabled: true }] : []),
                    ...liveBot.projects.map((project) => ({ value: project.id, label: project.name[locale] })),
                  ]}
                  onChange={liveBot.onSelectProject}
                />
                {liveBot.projectNotice}
                {liveBot.config ? (
                  <>
                    <div className="wb-toggle-row">
                      <span>{liveBot.config.configured ? (isZh ? '投递目标已配置' : 'Destination configured') : (isZh ? '待配置投递目标' : 'Destination required')}</span>
                      <button type="button" className="wb-btn wb-btn-sm" disabled={liveBot.busy}
                        aria-pressed={liveBot.config.enabled}
                        onClick={() => void liveBot.onSave({ enabled: !liveBot.config?.enabled })}>
                        {liveBot.config.enabled ? (isZh ? '停用机器人' : 'Disable bot') : (isZh ? '启用机器人' : 'Enable bot')}
                      </button>
                    </div>
                    <FeishuBotTargetForm key={liveBot.config.projectId} config={liveBot.config}
                      busy={liveBot.busy} onSave={liveBot.onSave} isZh={isZh} />
                  </>
                ) : null}
              </>
            ) : null}

            <div className="wb-toggle-row">
              <div>
                <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-strong)' }}>
                  {isZh ? '需求进入评审时推送飞书卡片' : 'Notify Feishu on Review Ready'}
                </div>
                <div style={{ fontSize: 12 }} className="wb-muted">
                  {isZh
                    ? '向对应项目飞书群发送结构化评审摘要与对比链接'
                    : 'Post review summary and compare link to project Feishu chat'}
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={botSettings.notifyOnReviewReady}
                disabled={Boolean(liveBot && (!liveBot.config || liveBot.busy))}
                className={`wb-switch ${botSettings.notifyOnReviewReady ? 'is-on' : ''}`}
                onClick={() => toggleBotField('notifyOnReviewReady')}
              >
                <span className="wb-switch-thumb" />
              </button>
            </div>

            <div className="wb-toggle-row">
              <div>
                <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-strong)' }}>
                  {isZh ? '原型相对 PRD 过期提醒' : 'Notify on Prototype Outdated'}
                </div>
                <div style={{ fontSize: 12 }} className="wb-muted">
                  {isZh
                    ? '确认新版 PRD 使关联原型过期时，推送到项目配置的飞书通知目标'
                    : 'Notify the configured Feishu destination when confirmation makes linked prototypes outdated'}
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-label={isZh ? '原型相对 PRD 过期提醒' : 'Notify on Prototype Outdated'}
                aria-checked={botSettings.notifyOnPrototypeOutdated}
                disabled={Boolean(liveBot && (!liveBot.config || liveBot.busy))}
                className={`wb-switch ${botSettings.notifyOnPrototypeOutdated ? 'is-on' : ''}`}
                onClick={() => toggleBotField('notifyOnPrototypeOutdated')}
              >
                <span className="wb-switch-thumb" />
              </button>
            </div>

            <div className="wb-toggle-row">
              <div>
                <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-strong)' }}>
                  {isZh ? '飞书文档新评论同步提醒' : 'Notify on Feishu Doc Comments'}
                </div>
                <div style={{ fontSize: 12 }} className="wb-muted">
                  {isZh
                    ? '文档中出现 @ 提及或新批注时同步回工作台'
                    : 'Mirror @mentions and new Feishu doc comments into the workbench'}
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={botSettings.notifyOnCommentMention}
                disabled={Boolean(liveBot && (!liveBot.config || liveBot.busy))}
                className={`wb-switch ${botSettings.notifyOnCommentMention ? 'is-on' : ''}`}
                onClick={() => toggleBotField('notifyOnCommentMention')}
              >
                <span className="wb-switch-thumb" />
              </button>
            </div>

            <div className="wb-toggle-row">
              <div>
                <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-strong)' }}>
                  {isZh ? '启用飞书机器人对话入库' : 'Enable Feishu Bot Chat Intake'}
                </div>
                <div style={{ fontSize: 12 }} className="wb-muted">
                  {isZh
                    ? '在飞书群聊中 @Design Loom 机器人即可直接发起需求梳理'
                    : 'Mention @Design Loom in Feishu chat to start conversational intake'}
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={botSettings.enableBotChatCommand}
                disabled={Boolean(liveBot && (!liveBot.config || liveBot.busy))}
                className={`wb-switch ${botSettings.enableBotChatCommand ? 'is-on' : ''}`}
                onClick={() => toggleBotField('enableBotChatCommand')}
              >
                <span className="wb-switch-thumb" />
              </button>
            </div>

            <div className="wb-section-head" style={{ marginTop: 8 }}>
              <span className="wb-section-title" style={{ fontSize: 12 }}>
                {isZh ? '最近飞书通知投递记录' : 'Recent Feishu Notification Log'}
              </span>
              {onTriggerTestNotification ? (
                <button
                  type="button"
                  className="wb-btn wb-btn-sm"
                  disabled={Boolean(liveBot && (liveBot.busy || !liveBot.config?.enabled || !liveBot.config.configured))}
                  onClick={onTriggerTestNotification}
                >
                  {isZh ? '发送测试通知' : 'Send Test Notification'}
                </button>
              ) : null}
            </div>

            {notifications.length > 0 ? (
              <div className="wb-notify-list" data-testid="wb-feishu-notify-log">
                {notifications.slice(0, 5).map((item) => (
                  <div key={item.id} className="wb-notify-item">
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                      <strong style={{ fontSize: 12, color: 'var(--text-strong)' }}>
                        {item.title[locale]}
                      </strong>
                      <span className="wb-muted" style={{ fontSize: 11 }}>
                        {item.summary[locale]}
                      </span>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <span className={`wb-badge ${item.status === 'sent' ? 'is-success' : ''}`}>
                        {{
                          sent: isZh ? '已投递' : 'Sent',
                          failed: isZh ? '投递失败' : 'Failed',
                          unconfigured: isZh ? '待配置' : 'Unconfigured',
                          disabled: isZh ? '开关已关闭' : 'Disabled',
                          simulated: isZh ? '演示' : 'Simulated',
                        }[item.status]}
                      </span>
                      <span className="wb-soft" style={{ fontSize: 11 }}>
                        {item.createdAt}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <span className="wb-muted" style={{ fontSize: 12 }}>
                {isZh
                  ? '暂无通知记录；当需求进入评审或原型漂移时自动记录投递结果。'
                  : 'No notifications yet; events appear when review or drift alerts fire.'}
              </span>
            )}
          </div>
        </section>
      ) : null}

      {section === 'design-system' ? (
        liveDesignSystemSettings ?? <section className="wb-settings-grid">
          <div className="wb-ds-plain-row">
            <span className="wb-ds-plain-text">
              {isZh ? '团队默认设计体系：dce6' : 'Team Default Design System: dce6'}
            </span>

            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <button
                type="button"
                className="wb-btn"
                onClick={() => dsFileInputRef.current?.click()}
              >
                {isZh ? '导入设计体系' : 'Import Design System'}
              </button>
              <input
                ref={dsFileInputRef}
                type="file"
                accept=".json,.md,.css,.zip"
                hidden
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) {
                    onImportDesignSystem?.(file.name);
                  }
                  event.target.value = '';
                }}
              />
            </div>
          </div>

          {promotedComponents.length > 0 ? (
            <div className="wb-panel-card" data-testid="wb-dce6-promoted-list">
              <span className="wb-section-title">
                {isZh ? '已沉淀至 dce6 的组件库' : 'Promoted Components in dce6'}
              </span>
              <div className="wb-notify-list">
                {promotedComponents.map((comp) => (
                  <div key={comp.id} className="wb-notify-item">
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                      <strong style={{ fontSize: 13, color: 'var(--text-strong)' }}>
                        {comp.name[locale]}
                      </strong>
                      <span className="wb-muted" style={{ fontSize: 11 }}>
                        {isZh ? `来源页面：${comp.sourceScreenId}` : `Source: ${comp.sourceScreenId}`} · density:{comp.override.density} · radius:{comp.override.radius} · emphasis:{comp.override.emphasis}
                      </span>
                    </div>
                    <span className="wb-badge is-success">dce6</span>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {importedDesignSystems.length > 0 ? (
            <div className="wb-panel-card">
              <span className="wb-section-title">
                {isZh ? '已导入设计体系包' : 'Imported Design Systems'}
              </span>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                {importedDesignSystems.map((name) => (
                  <span key={name} className="wb-badge">
                    {name}
                  </span>
                ))}
              </div>
            </div>
          ) : null}
        </section>
      ) : null}

      </div>
      {onResetLocalDraft ? (
        <div className="wb-panel-card" style={{ marginTop: 16 }}>
          <div className="wb-section-head">
            <div>
              <span className="wb-section-title" style={{ display: 'block' }}>
                {isZh ? '本地工作台草稿缓存' : 'Local Workbench Draft Storage'}
              </span>
              <span className="wb-muted" style={{ fontSize: 12 }}>
                {isZh
                  ? '需求改动、检查点、批注与团队组件库会自动保存在当前浏览器中。'
                  : 'Draft edits, checkpoints, pins, and dce6 library updates are automatically persisted locally.'}
              </span>
            </div>
            <button
              type="button"
              className="wb-btn wb-btn-sm"
              onClick={onResetLocalDraft}
            >
              {isZh ? '重置本地草稿' : 'Reset Local Draft'}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );

  return (
    <I18nProvider localeOverride={isZh ? 'zh-CN' : 'en'}>
      <SettingsSelectPresentation.Provider value={WorkbenchDropdown}>{content}</SettingsSelectPresentation.Provider>
    </I18nProvider>
  );
}
