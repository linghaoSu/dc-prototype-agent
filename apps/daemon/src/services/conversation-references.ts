// Conversation references ("引用"): resolve `ChatRequest.conversationReferences`
// into the transcript slices the agent receives this turn.
//
// A member may reference any conversation they may READ — their own or a
// teammate's (reading a teammate's conversation is allowed; writing it is
// not, see `collab/conversation-ownership.ts`). Read access is decided per
// referenced project by the same `authorizeProjectRequest` gate the message
// list uses, so a reference to a project the caller cannot read is refused
// exactly like reading it would be. The rendered block is carried in the
// per-turn run context on every prompt path
// (`withConversationReferences`, packages/contracts).
import {
  CONVERSATION_REFERENCE_LIMITS,
  fitConversationReferenceMessages,
  renderConversationReferencesFacts,
  type ResolvedConversationReference,
} from '@open-design/contracts';
import {
  getConversation,
  getMessage,
  isProjectCommentAnchorConversationId,
  listMessages,
} from '../db.js';
import { mayReadWorkbenchConversation } from './workbench-conversation-scope.js';

type Db = Parameters<typeof getConversation>[0];

export type ConversationReferencesResolution =
  | { ok: true; prompt: string; references: ResolvedConversationReference[] }
  | { ok: false; status: number; code: string; message: string };

/** A referenced conversation that does not exist and one the caller may not read answer alike. */
const NOT_FOUND = { ok: false as const, status: 404, code: 'CONVERSATION_NOT_FOUND', message: 'referenced conversation not found' };

function parseReferences(raw: unknown): Array<{ conversationId: string; messageId: string | null }> | null {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return null;
  const out: Array<{ conversationId: string; messageId: string | null }> = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') return null;
    const conversationId = (entry as { conversationId?: unknown }).conversationId;
    const messageId = (entry as { messageId?: unknown }).messageId;
    if (typeof conversationId !== 'string' || !conversationId) return null;
    if (messageId !== undefined && messageId !== null && (typeof messageId !== 'string' || !messageId)) return null;
    const key = `${conversationId}\u0000${messageId ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ conversationId, messageId: typeof messageId === 'string' ? messageId : null });
  }
  return out;
}

function chatRole(role: unknown): 'user' | 'assistant' | null {
  return role === 'user' || role === 'assistant' ? role : null;
}

export async function resolveConversationReferences(input: {
  db: Db;
  raw: unknown;
  requesterId?: string | null;
  /** Read gate for a referenced conversation's project; must not respond itself. */
  authorizeRead: (projectId: string) => Promise<'allowed' | 'denied' | 'unavailable'>;
}): Promise<ConversationReferencesResolution> {
  const parsed = parseReferences(input.raw);
  if (!parsed) {
    return { ok: false, status: 400, code: 'BAD_REQUEST', message: 'conversationReferences must be a list of { conversationId, messageId? }' };
  }
  if (parsed.length === 0) return { ok: true, prompt: '', references: [] };
  if (parsed.length > CONVERSATION_REFERENCE_LIMITS.maxReferences) {
    return { ok: false, status: 400, code: 'BAD_REQUEST', message: `at most ${CONVERSATION_REFERENCE_LIMITS.maxReferences} conversation references per message` };
  }
  const readable = new Map<string, 'allowed' | 'denied' | 'unavailable'>();
  const references: ResolvedConversationReference[] = [];
  let budget: number = CONVERSATION_REFERENCE_LIMITS.maxTotalChars;
  for (const reference of parsed) {
    const conversation = isProjectCommentAnchorConversationId(reference.conversationId)
      ? null
      : getConversation(input.db, reference.conversationId) as {
          id: string; projectId: string; title: string | null; owner?: { userId: string; name: string | null };
        } | null;
    if (!conversation || !mayReadWorkbenchConversation(conversation, input.requesterId ?? null)) return NOT_FOUND;
    // An unreadable conversation answers exactly like a missing one, so a
    // reference cannot probe which conversations exist.
    if (!readable.has(conversation.projectId)) readable.set(conversation.projectId, await input.authorizeRead(conversation.projectId));
    const access = readable.get(conversation.projectId);
    if (access === 'unavailable') return { ok: false, status: 503, code: 'UPSTREAM_UNAVAILABLE', message: 'read access to a referenced conversation could not be verified' };
    if (access !== 'allowed') return NOT_FOUND;
    let source: Array<{ role: 'user' | 'assistant'; content: string }>;
    if (reference.messageId) {
      const message = getMessage(input.db, reference.messageId, conversation.id) as { role?: unknown; content?: unknown } | null;
      const role = chatRole(message?.role);
      if (!message || !role) {
        return { ok: false, status: 404, code: 'MESSAGE_NOT_FOUND', message: 'referenced message not found' };
      }
      source = [{ role, content: typeof message.content === 'string' ? message.content : '' }];
    } else {
      source = (listMessages(input.db, conversation.id) as Array<{ role?: unknown; content?: unknown }>)
        .flatMap((message) => {
          const role = chatRole(message.role);
          return role ? [{ role, content: typeof message.content === 'string' ? message.content : '' }] : [];
        });
    }
    const fitted = fitConversationReferenceMessages(source, budget);
    budget -= fitted.messages.reduce((sum, message) => sum + message.content.length, 0);
    references.push({
      conversationId: conversation.id,
      title: conversation.title ?? null,
      ownerName: conversation.owner?.name ?? null,
      messageId: reference.messageId,
      messages: fitted.messages,
      truncated: fitted.truncated,
    });
  }
  return { ok: true, prompt: renderConversationReferencesFacts(references), references };
}
