/**
 * The Home → project first-message hand-off.
 *
 * Home creates the project and leaves a one-shot marker; ProjectView sends the
 * prompt once the conversation is ready. Every gate that holds that send back
 * (the project still materializing, writer authority not yet settled, the
 * transcript still loading, a preflight that refused) used to wait in silence,
 * and in auto-send mode the prompt is deliberately kept OUT of the composer.
 * A gate that never opened therefore left an empty chat, an empty composer and
 * no progress: the user's request was simply gone.
 *
 * The invariant: a Home prompt is either sent, or handed back to the user in
 * the composer with a visible notice. It is never held indefinitely out of
 * sight.
 */
export const HOME_AUTO_SEND_STALL_MS = 15_000;

/**
 * Whether the stall clock should be running.
 *
 * Uploads and a live stream are progress the user can see, so they do not
 * count against the hand-off. A conversation that already has messages has
 * nothing left to hand back.
 */
export function homeAutoSendStallArmed(input: {
  pending: boolean;
  uploading: boolean;
  streaming: boolean;
  hasMessages: boolean;
}): boolean {
  return input.pending && !input.uploading && !input.streaming && !input.hasMessages;
}

/** The auto-send effect's own reason for not sending on its latest pass. */
export type HomeAutoSendHold =
  | 'no-conversation'
  | 'conversation-ref-mismatch'
  | 'messages-not-initialized'
  | 'streaming'
  | 'has-messages'
  | 'uploading'
  | 'no-flag'
  | 'nothing-to-send'
  | 'send-in-flight'
  | 'send-refused';

export interface HomeAutoSendStallFacts {
  activeConversationId: string | null;
  conversationRefMatches: boolean;
  messagesInitialized: boolean;
  streaming: boolean;
  messageCount: number;
  uploads: number;
  flagPresent: boolean;
  seed: string;
  attachmentCount: number;
  heldBy: HomeAutoSendHold | null;
  refusals: { count: number; lastAt: number | null };
  startedAt: number;
  now: number;
  projectKind: string | null;
  gitlab: boolean;
  viewerOnly: boolean;
}

/**
 * What `[home-auto-send] stalled` reports: the state of every gate at the
 * moment the hand-off gave up, so the next stall names the gate that held it.
 * Carries no prompt text.
 */
export function homeAutoSendStallSnapshot(facts: HomeAutoSendStallFacts) {
  return {
    hasConversation: Boolean(facts.activeConversationId),
    conversationRefMatches: facts.conversationRefMatches,
    messagesInitialized: facts.messagesInitialized,
    streaming: facts.streaming,
    messageCount: facts.messageCount,
    uploads: facts.uploads,
    flagPresent: facts.flagPresent,
    seedPresent: facts.seed.trim().length > 0,
    attachmentCount: facts.attachmentCount,
    heldBy: facts.heldBy,
    lastSendRefused: facts.refusals.count > 0
      ? {
          count: facts.refusals.count,
          agoMs: facts.refusals.lastAt === null ? null : Math.max(0, facts.now - facts.refusals.lastAt),
        }
      : null,
    readOnly: facts.viewerOnly,
    viewerOnly: facts.viewerOnly,
    elapsedMs: Math.max(0, facts.now - facts.startedAt),
    projectKind: facts.projectKind,
    gitlab: facts.gitlab,
  };
}
