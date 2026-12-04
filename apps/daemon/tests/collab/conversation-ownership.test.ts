// Conversation ownership rule table and the lazy owner backfill
// (`src/collab/conversation-ownership.ts`). The HTTP behaviour is pinned in
// `tests/auth/conversation-ownership-multi-user.test.ts`.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  conversationWriteVerdict,
  createConversationOwnershipGate,
  type ConversationWriteOp,
} from '../../src/collab/conversation-ownership.js';
import { closeDatabase, getConversation, insertConversation, insertProject, openDatabase, upsertAgentSession } from '../../src/db.js';

const OWNER = { userId: 'a', name: 'Alice' };
const ops: ConversationWriteOp[] = ['rename', 'delete', 'edit-message', 'send', 'steer', 'cancel'];

describe('conversationWriteVerdict', () => {
  it('the owner may do everything; a teammate nothing but what cancel admits', () => {
    for (const op of ops) {
      expect(conversationWriteVerdict({ op, owner: OWNER, requester: { userId: 'a', name: null } }).ok).toBe(true);
      const denied = conversationWriteVerdict({ op, owner: OWNER, requester: { userId: 'b', name: null } });
      expect(denied).toMatchObject({ ok: false, code: 'CONVERSATION_NOT_OWNER', owner: OWNER });
      expect(conversationWriteVerdict({ op, owner: OWNER, requester: null }).ok).toBe(false);
    }
  });

  it('cancel also admits the run\'s starter; a Maintainer may cancel and delete, nothing else', () => {
    for (const op of ops) {
      const starter = conversationWriteVerdict({ op, owner: OWNER, requester: { userId: 'b', name: null }, runStarterUserId: 'b' });
      const maintainer = conversationWriteVerdict({ op, owner: OWNER, requester: { userId: 'b', name: null }, requesterIsMaintainer: true });
      expect(starter.ok).toBe(op === 'cancel');
      expect(maintainer.ok).toBe(op === 'cancel' || op === 'delete');
    }
  });

  it('an ownerless legacy conversation leaves the decision to the project write gate', () => {
    for (const op of ops) expect(conversationWriteVerdict({ op, owner: null, requester: { userId: 'b', name: null } }).ok).toBe(true);
  });
});

describe('createConversationOwnershipGate', () => {
  let dir: string;
  let db: ReturnType<typeof openDatabase>;
  let runs: Array<{ conversationId: string; actorUserId: string | null; createdAt: number }>;
  const errors: Array<{ status: number; code: string }> = [];
  const gate = (multiUser: boolean, requester: { userId: string; name: string | null } | null, maintainer = false) => createConversationOwnershipGate({
    db,
    multiUser,
    isProjectMaintainer: async () => maintainer,
    requesterFor: () => requester,
    runsFor: (_projectId, conversationId) => runs.filter((run) => !conversationId || run.conversationId === conversationId),
    sendApiError: (_res, status, code) => { errors.push({ status, code }); },
  });
  const conversation = (id: string, ownerUserId?: string) => insertConversation(db, { id, projectId: 'p', title: id, createdAt: 1, updatedAt: 1, ...(ownerUserId ? { ownerUserId, ownerName: 'Alice' } : {}) });

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'conv-owner-unit-'));
    db = openDatabase(dir, { dataDir: dir });
    insertProject(db, { id: 'p', name: 'p', createdAt: 1, updatedAt: 1 });
    runs = [];
    errors.length = 0;
  });
  afterEach(() => { closeDatabase(); rmSync(dir, { recursive: true, force: true }); });

  it('single-user: disabled, never backfills, allows everything', async () => {
    conversation('c1');
    runs.push({ conversationId: 'c1', actorUserId: 'a', createdAt: 1 });
    const single = gate(false, null);
    expect(single.enabled).toBe(false);
    expect(single.ownerOf('p', 'c1')).toBeNull();
    expect(await single.enforce({}, {}, { op: 'delete', projectId: 'p', conversationId: 'c1' })).toBe(true);
    expect(single.claimForRequester({}, {}, 'c1')).toBe(true);
    expect(getConversation(db, 'c1')?.owner).toBeUndefined();
  });

  it('backfills the owner from the earliest run\'s starter, once', () => {
    conversation('c1');
    runs.push({ conversationId: 'c1', actorUserId: 'b', createdAt: 20 }, { conversationId: 'c1', actorUserId: 'a', createdAt: 10 });
    const multi = gate(true, { userId: 'b', name: 'Bob' });
    expect(multi.ownerOf('p', 'c1')).toEqual({ userId: 'a', name: null });
    runs.length = 0;
    runs.push({ conversationId: 'c1', actorUserId: 'b', createdAt: 1 });
    expect(multi.ownerOf('p', 'c1')?.userId).toBe('a');
  });

  it('falls back to the single agent-session actor; several or none leave it ownerless', () => {
    conversation('c1');
    conversation('c2');
    conversation('c3');
    upsertAgentSession(db, { conversationId: 'c1', agentId: 'claude', sessionId: 's1', actorUserId: 'a' });
    upsertAgentSession(db, { conversationId: 'c2', agentId: 'claude', sessionId: 's2', actorUserId: 'a' });
    upsertAgentSession(db, { conversationId: 'c2', agentId: 'codex', sessionId: 's3', actorUserId: 'b' });
    const multi = gate(true, { userId: 'b', name: 'Bob' });
    const listed = multi.withOwners('p', [getConversation(db, 'c1')!, getConversation(db, 'c2')!, getConversation(db, 'c3')!]);
    expect(listed.map((c) => c.owner?.userId ?? null)).toEqual(['a', null, null]);
  });

  it('enforce answers 403 CONVERSATION_NOT_OWNER; claim takes an ownerless row and never re-points an owned one', async () => {
    conversation('mine', 'a');
    conversation('free');
    const asB = gate(true, { userId: 'b', name: 'Bob' });
    expect(await asB.enforce({}, {}, { op: 'rename', projectId: 'p', conversationId: 'mine' })).toBe(false);
    expect(errors).toEqual([{ status: 403, code: 'CONVERSATION_NOT_OWNER' }]);
    expect(await asB.enforce({}, {}, { op: 'cancel', projectId: 'p', conversationId: 'mine', isMaintainer: async () => true })).toBe(true);
    expect(await asB.enforce({}, {}, { op: 'rename', projectId: 'p', conversationId: 'free' })).toBe(true);
    expect(asB.claimForRequester({}, {}, 'free')).toBe(true);
    // An owned row is never re-pointed, and the claim answers 403 for a non-owner.
    expect(asB.claimForRequester({}, {}, 'mine')).toBe(false);
    expect(errors.at(-1)).toEqual({ status: 403, code: 'CONVERSATION_NOT_OWNER' });
    expect(getConversation(db, 'free')?.owner).toEqual({ userId: 'b', name: 'Bob' });
    expect(getConversation(db, 'mine')?.owner).toEqual({ userId: 'a', name: 'Alice' });
  });

  it('a project Maintainer may delete but not rename someone else\'s conversation', async () => {
    conversation('left-team', 'gone');
    const maintainer = gate(true, { userId: 'm', name: 'Max' }, true);
    expect(await maintainer.enforce({}, {}, { op: 'delete', projectId: 'p', conversationId: 'left-team' })).toBe(true);
    expect(await maintainer.enforce({}, {}, { op: 'rename', projectId: 'p', conversationId: 'left-team' })).toBe(false);
    expect(await maintainer.enforce({}, {}, { op: 'send', projectId: 'p', conversationId: 'left-team' })).toBe(false);
  });
});
