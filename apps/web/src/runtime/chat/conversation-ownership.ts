// Conversation ownership on the web side (multi-user team projects).
//
// The daemon is the authority (`apps/daemon/src/collab/conversation-ownership.ts`):
// teammates read every conversation, only its owner changes it. The web only
// mirrors that so a teammate's conversation renders read-only instead of
// drawing 403s — composer, session-mode switch and stop are off, and the
// read-only notice offers "continue in my own conversation" (a fork).
import type { Conversation, ConversationOwner } from '@open-design/contracts';
import type { Dict } from '../../i18n/types';
import { getAuthSessionSnapshot } from '../auth/use-auth-session';

type TranslateFn = (key: keyof Dict, vars?: Record<string, string | number>) => string;

/** The signed-in person's hub user id; `null` on a single-user / local daemon. */
export function currentViewerHubUserId(): string | null {
  const principal = getAuthSessionSnapshot().me?.principal;
  return principal?.kind === 'user' ? principal.hubUserId : null;
}

/**
 * The teammate who owns `conversation` when it is NOT the viewer's; `null`
 * when it is the viewer's, ownerless (legacy, writable as before) or on a
 * single-user daemon (no viewer identity).
 */
export function conversationTeammateOwner(
  conversation: Pick<Conversation, 'owner'> | null | undefined,
  viewerHubUserId: string | null,
): ConversationOwner | null {
  const owner = conversation?.owner;
  if (!owner || !viewerHubUserId) return null;
  return owner.userId === viewerHubUserId ? null : owner;
}

/** GitLab Maintainer — may stop any run in the project (the daemon's escape hatch). */
export const CONVERSATION_RUN_MAINTAINER_ACCESS_LEVEL = 40;

/**
 * May the viewer stop the running turn of a conversation? Its owner may; a
 * teammate only as a GitLab Maintainer+. (The run's own starter may too, but
 * that only happens on legacy rows, so the web leaves it to the daemon.)
 */
export function viewerMayStopConversationRun(
  teammateOwner: ConversationOwner | null,
  gitlabAccessLevel: number | null | undefined,
): boolean {
  if (!teammateOwner) return true;
  return typeof gitlabAccessLevel === 'number' && gitlabAccessLevel >= CONVERSATION_RUN_MAINTAINER_ACCESS_LEVEL;
}

export function conversationOwnerName(owner: ConversationOwner, t: TranslateFn): string {
  return owner.name?.trim() || t('chat.conversationOwner.unknownMember');
}

/**
 * 引用到我的对话: a conversation (or one message of it) the viewer quoted,
 * waiting in their own conversation's composer. Sent as
 * `ChatRequest.conversationReferences`; the daemon read-checks it and gives
 * the agent its content.
 */
export interface PendingConversationReference {
  conversationId: string;
  messageId: string | null;
  title: string | null;
  ownerName: string | null;
}

/** Same cap the daemon enforces (`CONVERSATION_REFERENCE_LIMITS.maxReferences`). */
export const MAX_PENDING_CONVERSATION_REFERENCES = 5;

/** Add a reference once; a whole-conversation reference covers its single messages. */
export function addPendingConversationReference(
  current: ReadonlyArray<PendingConversationReference>,
  next: PendingConversationReference,
): PendingConversationReference[] {
  const coveredByWhole = current.some((ref) => ref.conversationId === next.conversationId && ref.messageId === null);
  if (coveredByWhole) return [...current];
  const duplicate = current.some((ref) => ref.conversationId === next.conversationId && ref.messageId === next.messageId);
  if (duplicate) return [...current];
  const kept = next.messageId === null
    ? current.filter((ref) => ref.conversationId !== next.conversationId)
    : [...current];
  return [...kept, next].slice(-MAX_PENDING_CONVERSATION_REFERENCES);
}
