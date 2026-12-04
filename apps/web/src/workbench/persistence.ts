import type { FeishuDocComment, Project } from '@open-design/contracts';
import { MAX_CHECKPOINTS_PER_REQ, type CheckpointStore } from './checkpoint-store';
import type { FeishuBotToggleConfig, WorkbenchAgentConfig } from './views/SupportViews';
import type {
  AgentProviderId,
  AiChatMessage,
  AutomationRule,
  DevTicketItem,
  FeatureGroup,
  FeishuCommentItem,
  FeishuNotificationEvent,
  LayerPinAnnotation,
  MemoryEntry,
  ProjectSummary,
  PromotedDesignComponent,
  PrototypeScreen,
  RequirementItem,
  ShareLinkConfig,
  SketchStyleOverride,
} from './types';

export const WORKBENCH_STATE_STORAGE_KEY = 'od.workbench.state.v1';
const MAX_STORED_NOTIFICATIONS = 50;
const MAX_STORED_CHAT_PER_REQ = 100;

/**
 * Versioned local snapshot of the interactive Design Loom `next` workbench state.
 * Stored under `od.workbench.state.v1` so drafts, checkpoints, tickets, pins,
 * and promoted dce6 patterns survive browser refreshes even before daemon sync.
 */
export interface PersistedWorkbenchSnapshot {
  version: 1;
  projects: ProjectSummary[];
  featureGroups: FeatureGroup[];
  requirements: RequirementItem[];
  screens: PrototypeScreen[];
  pins: LayerPinAnnotation[];
  comments: FeishuCommentItem[];
  memories: MemoryEntry[];
  rules: AutomationRule[];
  agents: WorkbenchAgentConfig[];
  activeAgent: AgentProviderId;
  botSettings: FeishuBotToggleConfig;
  importedDesignSystems: string[];
  devTickets: DevTicketItem[];
  feishuNotifications: FeishuNotificationEvent[];
  sketchOverrideByScreen: Record<string, SketchStyleOverride>;
  promotedComponents: PromotedDesignComponent[];
  checkpointStore: CheckpointStore;
  chatByReq: Record<string, AiChatMessage[]>;
  selectedRefIdsByReq: Record<string, string[]>;
  shareLinks: Record<string, ShareLinkConfig>;
}

function canUseLocalStorage(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.localStorage !== 'undefined' &&
    typeof window.localStorage.getItem === 'function' &&
    typeof window.localStorage.setItem === 'function'
  );
}

/**
 * Loads the persisted workbench state snapshot from `localStorage`.
 * Returns `null` when missing, malformed, or running outside a browser storage context.
 */
export function loadPersistedWorkbenchState(): Partial<PersistedWorkbenchSnapshot> | null {
  if (!canUseLocalStorage()) return null;
  try {
    const raw = window.localStorage.getItem(WORKBENCH_STATE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedWorkbenchSnapshot> | null;
    if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Caps unbounded history arrays and persists the workbench snapshot to `localStorage`.
 */
export function savePersistedWorkbenchState(snapshot: PersistedWorkbenchSnapshot): void {
  if (!canUseLocalStorage()) return;
  try {
    const cappedCheckpoints: CheckpointStore = {};
    for (const [reqId, list] of Object.entries(snapshot.checkpointStore)) {
      cappedCheckpoints[reqId] = Array.isArray(list) ? list.slice(0, MAX_CHECKPOINTS_PER_REQ) : [];
    }
    const cappedChat: Record<string, AiChatMessage[]> = {};
    for (const [reqId, list] of Object.entries(snapshot.chatByReq)) {
      cappedChat[reqId] = Array.isArray(list) ? list.slice(-MAX_STORED_CHAT_PER_REQ) : [];
    }
    const payload: PersistedWorkbenchSnapshot = {
      ...snapshot,
      version: 1,
      feishuNotifications: snapshot.feishuNotifications.slice(0, MAX_STORED_NOTIFICATIONS),
      checkpointStore: cappedCheckpoints,
      chatByReq: cappedChat,
    };
    window.localStorage.setItem(WORKBENCH_STATE_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota / security errors so workbench interaction never throws.
  }
}

/**
 * Clears the persisted workbench snapshot from `localStorage`.
 */
export function clearPersistedWorkbenchState(): void {
  if (typeof window === 'undefined' || typeof window.localStorage?.removeItem !== 'function') {
    return;
  }
  try {
    window.localStorage.removeItem(WORKBENCH_STATE_STORAGE_KEY);
  } catch {
    // Ignore storage errors cleanly.
  }
}

/**
 * Merges real daemon projects into the workbench project list without duplicating
 * existing seed or locally modified entries.
 */
export function mergeDaemonProjects(
  current: readonly ProjectSummary[],
  remoteProjects: readonly Project[],
): ProjectSummary[] {
  if (remoteProjects.length === 0) return [...current];
  const seenIds = new Set(current.map((item) => item.id));
  const additions: ProjectSummary[] = [];

  for (const remote of remoteProjects) {
    if (!remote?.id || seenIds.has(remote.id)) continue;
    seenIds.add(remote.id);
    const label = remote.name?.trim() || remote.id;
    const updatedDate =
      typeof remote.updatedAt === 'number' && Number.isFinite(remote.updatedAt)
        ? new Date(remote.updatedAt).toISOString().slice(0, 10)
        : new Date().toISOString().slice(0, 10);
    additions.push({
      id: remote.id,
      name: { zh: label, en: label },
      deptId: 'dept-platform',
      repoSlug: label.toLowerCase().replace(/[^a-z0-9-]+/g, '-') || remote.id,
      feishuTarget: null,
      reviewingCount: 0,
      outdatedScreensCount: 0,
      generatingCount: 0,
      updatedAt: updatedDate,
    });
  }

  return additions.length > 0 ? [...current, ...additions] : [...current];
}

/**
 * Merges live Feishu document comments from `/api/projects/:id/requirements/:reqId/comments`
 * into the workbench comment list while preserving locally created comments.
 */
export function mergeRemoteFeishuComments(
  current: readonly FeishuCommentItem[],
  reqId: string,
  remoteComments: readonly FeishuDocComment[],
): FeishuCommentItem[] {
  if (remoteComments.length === 0) return [...current];

  const existingMap = new Map<string, FeishuCommentItem>();
  for (const item of current) {
    existingMap.set(`${item.reqId}:${item.id}`, item);
  }

  const next = current.map((item) => {
    const match = remoteComments.find((rc) => rc.commentId === item.id && item.reqId === reqId);
    if (!match) return item;
    return {
      ...item,
      resolved: match.solved,
      quote: match.quote ?? item.quote,
      replies:
        match.replies.length > 0
          ? match.replies.map((rep) => ({
              id: rep.replyId,
              author: rep.userId ?? 'Feishu User',
              body: rep.text,
              createdAt: rep.createdAt ? rep.createdAt.slice(0, 10) : item.createdAt,
            }))
          : item.replies,
    };
  });

  for (const remote of remoteComments) {
    if (!remote.commentId || existingMap.has(`${reqId}:${remote.commentId}`)) continue;
    const firstReply = remote.replies[0];
    next.push({
      id: remote.commentId,
      reqId,
      quote: remote.quote ?? undefined,
      author: firstReply?.userId ?? 'Feishu Reviewer',
      body: firstReply?.text || remote.quote || '飞书文档批注',
      createdAt: remote.createdAt ? remote.createdAt.slice(0, 10) : '2026-12-03',
      resolved: remote.solved,
      replies: remote.replies.slice(1).map((rep) => ({
        id: rep.replyId,
        author: rep.userId ?? 'Feishu User',
        body: rep.text,
        createdAt: rep.createdAt ? rep.createdAt.slice(0, 10) : '2026-12-03',
      })),
    });
  }

  return next;
}
