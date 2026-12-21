import type { AgentInfo, Project, WorkspaceCollabContext } from '@open-design/contracts';
import { streamViaDaemon } from '../providers/daemon';
import type { ChatMessage } from '../types';
import type { WorkbenchAgentConfig } from './views/SupportViews';
import type {
  AgentConnectionStatus,
  AgentProviderId,
  AiChatMessage,
  FeatureGroup,
  ProjectSummary,
  PrototypeScreen,
  RequirementItem,
  WorkbenchLocale,
} from './types';

const ALLOWED_PROVIDERS: readonly AgentProviderId[] = ['codex', 'claude', 'cursor', 'antigravity'];

const AGENT_DISPLAY_NAME: Record<AgentProviderId, string> = {
  codex: 'Codex',
  claude: 'Claude',
  cursor: 'Cursor',
  antigravity: 'Antigravity',
};

const MATCH_AGENT_IDS: Record<AgentProviderId, readonly string[]> = {
  codex: ['codex'],
  claude: ['claude'],
  cursor: ['cursor-agent', 'cursor'],
  antigravity: ['antigravity', 'agy'],
};

/**
 * Maps a workbench AI provider ID (`codex` | `claude` | `cursor` | `antigravity`) to the
 * daemon runtime agent ID expected by `/api/agents` and `POST /api/runs`.
 */
export function mapProviderToDaemonAgentId(provider: AgentProviderId): string {
  switch (provider) {
    case 'cursor':
      return 'cursor-agent';
    case 'claude':
      return 'claude';
    case 'antigravity':
      return 'antigravity';
    case 'codex':
    default:
      return 'codex';
  }
}

function toWorkbenchStatus(agent: AgentInfo | undefined): AgentConnectionStatus {
  if (!agent || !agent.available) return 'unconnected';
  if (agent.authStatus === 'missing') return 'expired';
  return 'connected';
}

/**
 * Maps live `/api/agents` entries strictly into Codex / Claude / Cursor entries
 * while excluding disallowed runtimes such as `opencode`.
 */
export function mapDaemonAgentsToWorkbench(
  remoteAgents: readonly AgentInfo[],
): WorkbenchAgentConfig[] {
  return ALLOWED_PROVIDERS.map((providerId) => {
    const candidates = MATCH_AGENT_IDS[providerId];
    const match = remoteAgents.find((item) => candidates.includes(item.id));
    const status = toWorkbenchStatus(match);
    const accountLabel =
      match?.authMessage?.trim() ||
      (match?.version ? `CLI v${match.version}` : match?.available ? match.bin : undefined);
    return {
      id: providerId,
      name: AGENT_DISPLAY_NAME[providerId],
      status,
      ...(status === 'connected' && match?.authStatus !== 'ok' ? { authUnverified: true } : {}),
      ...(accountLabel ? { accountLabel } : {}),
    };
  });
}

/**
 * Converts daemon `GET /api/projects` records into workbench `ProjectSummary` items,
 * preserving locally cached `feishuTarget` / `deptId` metadata when present.
 */
export function mapDaemonProjectsToWorkbench(
  remoteProjects: readonly Project[],
  existing: readonly ProjectSummary[] = [],
): ProjectSummary[] {
  const existingById = new Map(existing.map((item) => [item.id, item]));
  return remoteProjects.map((remote) => {
    const prev = existingById.get(remote.id);
    const label = remote.name?.trim() || remote.id;
    const updatedDate =
      typeof remote.updatedAt === 'number' && Number.isFinite(remote.updatedAt)
        ? new Date(remote.updatedAt).toISOString().slice(0, 10)
        : new Date().toISOString().slice(0, 10);
    return {
      id: remote.id,
      name: prev?.name ?? { zh: label, en: label },
      deptId: prev?.deptId ?? '',
      repoSlug: prev?.repoSlug ?? (label.toLowerCase().replace(/[^a-z0-9-]+/g, '-') || remote.id),
      designSystemId: remote.designSystemId ?? prev?.designSystemId ?? null,
      feishuTarget: prev?.feishuTarget ?? null,
      reviewingCount: prev?.reviewingCount ?? 0,
      outdatedScreensCount: prev?.outdatedScreensCount ?? 0,
      generatingCount: prev?.generatingCount ?? 0,
      updatedAt: updatedDate,
    };
  });
}

/**
 * Creates a minimal clean workspace scaffold (`main` requirement + overview screen)
 * for newly hydrated daemon projects that do not yet have workbench requirement items.
 */
export function buildDefaultScaffoldForDaemonProject(project: ProjectSummary): {
  group: FeatureGroup;
  requirement: RequirementItem;
  screen: PrototypeScreen;
} {
  const groupId = `grp-${project.id}-main`;
  const reqId = `req-${project.id}-main`;
  const screenId = `scr-${project.id}-main`;

  return {
    group: {
      id: groupId,
      projectId: project.id,
      name: { zh: '核心需求', en: 'Core Requirements' },
      order: 1,
    },
    requirement: {
      id: reqId,
      projectId: project.id,
      groupId,
      title: {
        zh: `${project.name.zh} · 主需求文档`,
        en: `${project.name.en} · Main Requirements`,
      },
      status: 'draft',
      currentVersion: null,
      feishuDocToken: null,
      feishuUrl: null,
      feishuTitle: null,
      updatedAt: project.updatedAt,
      draftSections: [
        {
          id: `sec-${project.id}-goal`,
          key: 'goal',
          title: { zh: '1. 背景与目标', en: '1. Context & Goal' },
          body: {
            zh: `围绕「${project.name.zh}」描述核心业务目标、适用范围与关键限制。`,
            en: `Describe goals, scope, and constraints for "${project.name.en}".`,
          },
          keywords: ['goal', 'scope', '目标'],
        },
        {
          id: `sec-${project.id}-rules`,
          key: 'rules',
          title: { zh: '2. 核心规则与交互约束', en: '2. Rules & Interaction Constraints' },
          body: {
            zh: '在右侧 AI 协作输入框发送指令，即可由后台代理直接生成/更新 PRD 草稿与关联原型。',
            en: 'Send instructions in the right AI Copilot to author PRD rules and sync prototypes.',
          },
          keywords: ['rule', 'rules', '规则'],
        },
      ],
      draftPrototypeData: {},
      versions: [],
    },
    screen: {
      id: screenId,
      projectId: project.id,
      reqId,
      parentId: null,
      name: { zh: `${project.name.zh} 主流程概览`, en: `${project.name.en} Overview` },
      description: {
        zh: '与主需求草稿联动的实时交互原型画布',
        en: 'Interactive prototype synced with main requirement draft',
      },
      status: 'aligned',
      kind: 'screen',
      dependencies: [{ reqId, appliedVersion: null, sectionIds: [] }],
      dataSchema: {
        columns: [
          { zh: '模块', en: 'Module' },
          { zh: '状态', en: 'Status' },
          { zh: '说明', en: 'Notes' },
        ],
        rows: [
          {
            id: `${project.id}-row-1`,
            label: { zh: '核心流程入口', en: 'Primary Flow Entry' },
            value: { zh: '草稿就绪', en: 'Draft Ready' },
            reqId,
            sectionId: `sec-${project.id}-rules`,
            detail: { zh: '通过 AI 对话生成或调整规则', en: 'Generated via AI Copilot' },
          },
        ],
      },
    },
  };
}

export interface RunWorkbenchAiOptions {
  projectId: string;
  workspaceContext?: WorkspaceCollabContext | null;
  conversationId?: string | null;
  agentProvider: AgentProviderId;
  prompt: string;
  priorMessages: readonly AiChatMessage[];
  attachmentPaths?: string[];
  assistantMessageId?: string;
  reqId: string;
  mode: 'author' | 'design';
  locale: WorkbenchLocale;
  signal: AbortSignal;
  onDelta: (delta: string) => void;
  onDone: (fullText: string) => void;
  onError: (error: Error) => void;
}

/**
 * Executes a workbench AI turn over the real daemon `/api/runs` SSE endpoint.
 */
export async function runWorkbenchAiViaDaemon({
  projectId,
  workspaceContext,
  conversationId,
  agentProvider,
  prompt,
  priorMessages,
  attachmentPaths,
  assistantMessageId,
  reqId,
  mode,
  locale,
  signal,
  onDelta,
  onDone,
  onError,
}: RunWorkbenchAiOptions): Promise<void> {
  const daemonAgentId = mapProviderToDaemonAgentId(agentProvider);
  const now = Date.now();
  const history: ChatMessage[] = [
    ...(mode === 'design' ? [] : priorMessages)
      .filter((msg) => msg.text.trim().length > 0)
      .slice(-12)
      .map(
        (msg, idx): ChatMessage => ({
          id: msg.id || `wb_hist_${idx}`,
          role: msg.role,
          content: msg.text,
          createdAt: now - (priorMessages.length - idx) * 1000,
        }),
      ),
    {
      id: `wb_usr_${now.toString(36)}`,
      role: 'user',
      content: prompt,
      createdAt: now,
    },
  ];

  let completed = false;
  await streamViaDaemon({
    agentId: daemonAgentId,
    projectId,
    ...(workspaceContext ? { workspaceContext } : {}),
    conversationId: conversationId ?? null,
    ...(assistantMessageId ? { assistantMessageId } : {}),
    history,
    ...(mode === 'author' && attachmentPaths?.length ? { attachments: attachmentPaths } : {}),
    signal,
    cancelSignal: signal,
    ...(mode === 'design'
      ? { figPlanner: true, sessionMode: 'chat' as const, onRunStatus: value=>{completed=value==='succeeded'} }
      : { requirementsDoc: { mode: 'author' as const, reqId } }),
    locale: locale === 'en' ? 'en' : 'zh-CN',
    handlers: {
      onDelta,
      onDone: (text) => {
        if(mode === 'design' && !completed) {
          onError(new Error(locale==='en'?'FIG plan was canceled or interrupted. No changes saved.':'对话已中止，未保存 FIG 修改。'));
        } else onDone(text);
      },
      onError,
      onAgentEvent: () => {},
    },
  });
}
