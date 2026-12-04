// Conversation ownership in multi-user team projects.
//
// Product rule (2026-11-18): a conversation belongs to the member who created
// it (or who started its first run). Teammates may READ every conversation of
// a project they can read — its messages, the agent's execution events and a
// running generation's live stream — but only the OWNER may change it:
// rename, delete, overwrite a message, send a new message / start a run in it
// (which is also how a question-form is answered and how attachments reach
// it), and steer a running turn. Cancelling a run is allowed for the run's
// starter, the conversation owner, and — as the escape hatch for stuck runs —
// a GitLab Maintainer (or higher) of the project. Deleting a conversation is
// also open to a Maintainer+ (a member who left the team leaves conversations
// nobody else could remove); a Maintainer still may not rename or write one.
// (Maintainer delete: decided 2026-11-18 by the reviewing session on the
// owner's behalf, to match the cancel escape hatch.)
//
// A teammate who wants to continue someone else's conversation forks it
// (`POST /api/projects/:id/conversations` with `seedFromConversationId`); the
// fork is theirs.
//
// Legacy rows: `owner_user_id` is NULL for conversations created before this
// rule. The owner is derived lazily — and persisted once — from the starter
// of the conversation's first run (the persisted run `actorUserId`), falling
// back to the single hub user recorded on its native agent sessions. A
// conversation with no determinable owner stays ownerless and keeps today's
// rule: every member who may write the project (GitLab Developer+) may change
// it; the first member who starts a run in it then becomes its owner.
//
// Single-user daemons are unchanged: the gate is disabled and allows all.
//
// Who is the requester: a signed-in user, or an agent child calling back with
// its run's tool token (it acts as that run's actor). A bare service / API
// token has no person behind it, so on a multi-user daemon it is "no
// requester" and is refused every write to an OWNED conversation — on
// purpose: the project gate already refuses such a token on a team-bound
// project (F10d I-C), and ownership must not open a path that one closed.
//
// This module is the ONE place the rule lives; every mutating conversation /
// run route calls `enforce` with its operation.
import {
  claimConversationOwner,
  getConversation,
  listConversationAgentSessionActors,
  lookupHubUserDisplayName,
} from '../db.js';

export const CONVERSATION_NOT_OWNER = 'CONVERSATION_NOT_OWNER';
/** GitLab `access_level` of a Maintainer — may cancel any run in the project. */
export const CONVERSATION_RUN_MAINTAINER_ACCESS_LEVEL = 40;

export type ConversationWriteOp =
  | 'rename'
  | 'delete'
  | 'edit-message'
  | 'send'
  | 'steer'
  | 'cancel';

export interface ConversationOwner {
  userId: string;
  name: string | null;
}

export interface ConversationRequester {
  userId: string;
  name: string | null;
}

/** Operations a GitLab Maintainer+ may do on someone else's conversation. */
const MAINTAINER_OPS: ReadonlySet<ConversationWriteOp> = new Set(['cancel', 'delete']);

export type ConversationWriteVerdict =
  | { ok: true }
  | { ok: false; code: typeof CONVERSATION_NOT_OWNER; message: string; owner: ConversationOwner };

/**
 * The rule table, pure. `owner === null` is an ownerless legacy conversation:
 * the caller's project write gate already decided, nothing more is required.
 */
export function conversationWriteVerdict(input: {
  op: ConversationWriteOp;
  owner: ConversationOwner | null;
  requester: ConversationRequester | null;
  /** `cancel` only: the hub user who started the run being cancelled. */
  runStarterUserId?: string | null;
  /** `cancel` / `delete` only: the requester is a GitLab Maintainer+ of the project. */
  requesterIsMaintainer?: boolean;
}): ConversationWriteVerdict {
  const { op, owner, requester } = input;
  if (!owner) return { ok: true };
  if (requester && requester.userId === owner.userId) return { ok: true };
  if (op === 'cancel' && requester && input.runStarterUserId && input.runStarterUserId === requester.userId) return { ok: true };
  if (MAINTAINER_OPS.has(op) && requester && input.requesterIsMaintainer === true) return { ok: true };
  const who = owner.name ?? 'another member';
  const message = op === 'cancel'
    ? `Only the member who started this run, the conversation's owner (${who}) or a Maintainer can stop it.`
    : op === 'delete'
      ? `Only the conversation's owner (${who}) or a Maintainer can delete it.`
      : `This conversation belongs to ${who}; it is read-only for you. Fork it into your own conversation to continue.`;
  return { ok: false, code: CONVERSATION_NOT_OWNER, message, owner };
}

type Db = Parameters<typeof getConversation>[0];

export interface ConversationOwnershipGateDeps {
  db: Db;
  multiUser: boolean;
  /** The verified hub user a request acts as (user principal, or an agent child's run actor); null otherwise. */
  requesterFor: (req: unknown) => ConversationRequester | null;
  /** Runs recorded for a project (any status), optionally one conversation's, for the lazy owner backfill. */
  runsFor: (projectId: string, conversationId: string | null) => ReadonlyArray<{ conversationId?: string | null; actorUserId?: string | null; createdAt?: number | null }>;
  sendApiError: (res: any, status: number, code: string, message: string, extra?: Record<string, unknown>) => unknown;
  /** Is the requester a GitLab Maintainer+ on the project (cancel / delete escape hatch)? */
  isProjectMaintainer?: (req: unknown, projectId: string) => Promise<boolean>;
}

export interface ConversationOwnershipGate {
  readonly enabled: boolean;
  requester(req: unknown): ConversationRequester | null;
  /** Owner of a conversation; derives and persists it for a legacy row when it can. */
  ownerOf(projectId: string, conversationId: string): ConversationOwner | null;
  /** Fill `owner` on listed conversations, backfilling legacy rows with one run scan. */
  withOwners<T extends { id: string; owner?: ConversationOwner | null }>(projectId: string, conversations: T[]): T[];
  /** Responds 403 `CONVERSATION_NOT_OWNER` and returns false when the requester may not do `op`. */
  enforce(
    req: unknown,
    res: unknown,
    input: {
      op: ConversationWriteOp;
      projectId: string;
      conversationId: string | null | undefined;
      runStarterUserId?: string | null;
      isMaintainer?: () => boolean | Promise<boolean>;
    },
  ): Promise<boolean>;
  /**
   * After the write gate and the request's own validation: an ownerless
   * conversation becomes the requester's (the first run claims it), then the
   * owner is re-read — a teammate who claimed it in between (the gate ran
   * before the request's awaits) wins, and this answers 403 and returns false.
   * Synchronous: no await between the claim and the re-read.
   */
  claimForRequester(req: unknown, res: unknown, conversationId: string | null | undefined): boolean;
}

export function createConversationOwnershipGate(deps: ConversationOwnershipGateDeps): ConversationOwnershipGate {
  const { db, multiUser } = deps;

  const derivedOwnerFromRuns = (
    runs: ReadonlyArray<{ actorUserId?: string | null; createdAt?: number | null }>,
  ): string | null => {
    let best: { userId: string; at: number } | null = null;
    for (const run of runs) {
      const userId = typeof run.actorUserId === 'string' && run.actorUserId ? run.actorUserId : null;
      if (!userId) continue;
      const at = typeof run.createdAt === 'number' && Number.isFinite(run.createdAt) ? run.createdAt : Number.MAX_SAFE_INTEGER;
      if (!best || at < best.at) best = { userId, at };
    }
    return best?.userId ?? null;
  };

  const backfill = (
    conversationId: string,
    runs: ReadonlyArray<{ actorUserId?: string | null; createdAt?: number | null }>,
  ): ConversationOwner | null => {
    let userId = derivedOwnerFromRuns(runs);
    if (!userId) {
      const sessionActors = listConversationAgentSessionActors(db, conversationId);
      userId = sessionActors.length === 1 ? sessionActors[0]! : null;
    }
    if (!userId) return null;
    return claimConversationOwner(db, conversationId, userId, lookupHubUserDisplayName(db, userId));
  };

  const ownerOf = (projectId: string, conversationId: string): ConversationOwner | null => {
    const conversation = getConversation(db, conversationId) as { projectId?: string; owner?: ConversationOwner } | null;
    if (!conversation || conversation.projectId !== projectId) return null;
    if (conversation.owner) return conversation.owner;
    if (!multiUser) return null;
    return backfill(conversationId, deps.runsFor(projectId, conversationId));
  };

  return {
    enabled: multiUser,
    requester: (req) => (multiUser ? deps.requesterFor(req) : null),
    ownerOf,
    withOwners(projectId, conversations) {
      if (!multiUser || conversations.every((conversation) => conversation.owner)) return conversations;
      // One scan of the project's runs, grouped, instead of one per row.
      const byConversation = new Map<string, Array<{ actorUserId?: string | null; createdAt?: number | null }>>();
      for (const run of deps.runsFor(projectId, null)) {
        if (typeof run.conversationId !== 'string' || !run.conversationId) continue;
        const list = byConversation.get(run.conversationId) ?? [];
        list.push(run);
        byConversation.set(run.conversationId, list);
      }
      return conversations.map((conversation) => {
        if (conversation.owner) return conversation;
        const owner = backfill(conversation.id, byConversation.get(conversation.id) ?? []);
        return owner ? { ...conversation, owner } : conversation;
      });
    },
    async enforce(req, res, input) {
      if (!multiUser || !input.conversationId) return true;
      const owner = ownerOf(input.projectId, input.conversationId);
      if (!owner) return true;
      const requester = deps.requesterFor(req);
      const quick = conversationWriteVerdict({ op: input.op, owner, requester, runStarterUserId: input.runStarterUserId ?? null });
      if (quick.ok) return true;
      let requesterIsMaintainer = false;
      if (MAINTAINER_OPS.has(input.op) && requester) {
        try {
          requesterIsMaintainer = (input.isMaintainer ? (await input.isMaintainer()) === true : false)
            || (deps.isProjectMaintainer ? (await deps.isProjectMaintainer(req, input.projectId)) === true : false);
        } catch { requesterIsMaintainer = false; }
      }
      const verdict = conversationWriteVerdict({
        op: input.op,
        owner,
        requester,
        runStarterUserId: input.runStarterUserId ?? null,
        requesterIsMaintainer,
      });
      if (verdict.ok) return true;
      deps.sendApiError(res, 403, verdict.code, verdict.message, {
        details: { owner: verdict.owner, op: input.op },
      });
      return false;
    },
    claimForRequester(req, res, conversationId) {
      if (!multiUser || !conversationId) return true;
      const requester = deps.requesterFor(req);
      if (!requester) return true;
      const owner = claimConversationOwner(db, conversationId, requester.userId, requester.name);
      if (!owner || owner.userId === requester.userId) return true;
      const verdict = conversationWriteVerdict({ op: 'send', owner, requester });
      if (verdict.ok) return true;
      deps.sendApiError(res, 403, verdict.code, verdict.message, { details: { owner: verdict.owner, op: 'send' } });
      return false;
    },
  };
}

/** A disabled gate (single-user daemons and narrow unit fixtures): allows everything. */
export const OPEN_CONVERSATION_OWNERSHIP_GATE: ConversationOwnershipGate = {
  enabled: false,
  requester: () => null,
  ownerOf: () => null,
  withOwners: (_projectId, conversations) => conversations,
  enforce: async () => true,
  claimForRequester: () => true,
};
