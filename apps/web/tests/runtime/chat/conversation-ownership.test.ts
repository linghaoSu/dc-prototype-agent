// Conversation ownership on the web (multi-user team projects): a teammate's
// conversation renders read-only; the viewer's own, an ownerless legacy one
// and every conversation on a single-user daemon stay writable.
import { describe, expect, it } from 'vitest';
import {
  addPendingConversationReference,
  MAX_PENDING_CONVERSATION_REFERENCES,
  CONVERSATION_RUN_MAINTAINER_ACCESS_LEVEL,
  conversationOwnerName,
  conversationTeammateOwner,
  viewerMayStopConversationRun,
} from '../../../src/runtime/chat/conversation-ownership';

const alice = { userId: 'a', name: 'Alice' };

describe('conversationTeammateOwner', () => {
  it('is the owner only when it is someone else', () => {
    expect(conversationTeammateOwner({ owner: alice }, 'b')).toEqual(alice);
    expect(conversationTeammateOwner({ owner: alice }, 'a')).toBeNull();
  });

  it('ownerless rows and single-user daemons (no viewer id) are never a teammate\'s', () => {
    expect(conversationTeammateOwner({}, 'b')).toBeNull();
    expect(conversationTeammateOwner({ owner: alice }, null)).toBeNull();
    expect(conversationTeammateOwner(null, 'b')).toBeNull();
    expect(conversationTeammateOwner(undefined, 'b')).toBeNull();
  });
});

describe('viewerMayStopConversationRun', () => {
  it('the owner always; a teammate only as a GitLab Maintainer+', () => {
    expect(viewerMayStopConversationRun(null, undefined)).toBe(true);
    expect(viewerMayStopConversationRun(alice, 30)).toBe(false);
    expect(viewerMayStopConversationRun(alice, null)).toBe(false);
    expect(viewerMayStopConversationRun(alice, CONVERSATION_RUN_MAINTAINER_ACCESS_LEVEL)).toBe(true);
    expect(viewerMayStopConversationRun(alice, 50)).toBe(true);
  });
});

describe('conversationOwnerName', () => {
  const t = (key: string) => (key === 'chat.conversationOwner.unknownMember' ? 'a teammate' : key);
  it('falls back to a generic label when the name is unknown', () => {
    expect(conversationOwnerName(alice, t as never)).toBe('Alice');
    expect(conversationOwnerName({ userId: 'a', name: null }, t as never)).toBe('a teammate');
    expect(conversationOwnerName({ userId: 'a', name: '  ' }, t as never)).toBe('a teammate');
  });
});

describe('addPendingConversationReference (引用到我的对话)', () => {
  const ref = (conversationId: string, messageId: string | null = null) => ({ conversationId, messageId, title: 't', ownerName: 'Alice' });
  it('adds once; a whole-conversation reference covers that conversation\'s messages', () => {
    let refs = addPendingConversationReference([], ref('c1', 'm1'));
    refs = addPendingConversationReference(refs, ref('c1', 'm1'));
    expect(refs).toHaveLength(1);
    refs = addPendingConversationReference(refs, ref('c1'));
    expect(refs).toEqual([ref('c1')]);
    expect(addPendingConversationReference(refs, ref('c1', 'm2'))).toEqual([ref('c1')]);
  });
  it('keeps at most the daemon\'s limit, newest last', () => {
    let refs: ReturnType<typeof addPendingConversationReference> = [];
    for (let i = 0; i < 8; i += 1) refs = addPendingConversationReference(refs, ref(`c${i}`));
    expect(refs).toHaveLength(MAX_PENDING_CONVERSATION_REFERENCES);
    expect(refs.at(-1)?.conversationId).toBe('c7');
  });
});
