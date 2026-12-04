import { describe, expect, it } from 'vitest';

import {
  homeAutoSendStallArmed,
  homeAutoSendStallSnapshot,
  type HomeAutoSendStallFacts,
} from '../../src/runtime/chat/home-auto-send';

const facts = (overrides: Partial<HomeAutoSendStallFacts> = {}): HomeAutoSendStallFacts => ({
  activeConversationId: 'conv-1',
  conversationRefMatches: true,
  messagesInitialized: true,
  streaming: false,
  messageCount: 0,
  uploads: 0,
  flagPresent: true,
  seed: 'Build the inference console prototype',
  attachmentCount: 0,
  heldBy: null,
  refusals: { count: 0, lastAt: null },
  startedAt: 1_000,
  now: 16_000,
  projectKind: 'prototype',
  gitlab: false,
  viewerOnly: false,
  ...overrides,
});

describe('homeAutoSendStallSnapshot', () => {
  it('names the gate that held a team project and never carries the prompt', () => {
    const snapshot = homeAutoSendStallSnapshot(facts({
      heldBy: 'send-refused',
      refusals: { count: 3, lastAt: 14_500 },
      gitlab: true,
      viewerOnly: true,
    }));
    expect(snapshot).toEqual({
      hasConversation: true,
      conversationRefMatches: true,
      messagesInitialized: true,
      streaming: false,
      messageCount: 0,
      uploads: 0,
      flagPresent: true,
      seedPresent: true,
      attachmentCount: 0,
      heldBy: 'send-refused',
      lastSendRefused: { count: 3, agoMs: 1_500 },
      readOnly: true,
      viewerOnly: true,
      elapsedMs: 15_000,
      projectKind: 'prototype',
      gitlab: true,
    });
    expect(JSON.stringify(snapshot)).not.toContain('inference console');
  });

  it('reports an un-attempted send as no refusal and a missing conversation', () => {
    const snapshot = homeAutoSendStallSnapshot(facts({
      activeConversationId: null,
      messagesInitialized: false,
      heldBy: 'no-conversation',
      seed: '   ',
    }));
    expect(snapshot).toMatchObject({
      hasConversation: false,
      messagesInitialized: false,
      seedPresent: false,
      heldBy: 'no-conversation',
      lastSendRefused: null,
      readOnly: false,
    });
  });
});

describe('homeAutoSendStallArmed', () => {
  it('runs only while a hand-off is pending and nothing visible is progressing', () => {
    const idle = { pending: true, uploading: false, streaming: false, hasMessages: false };
    expect(homeAutoSendStallArmed(idle)).toBe(true);
    expect(homeAutoSendStallArmed({ ...idle, pending: false })).toBe(false);
    expect(homeAutoSendStallArmed({ ...idle, uploading: true })).toBe(false);
    expect(homeAutoSendStallArmed({ ...idle, streaming: true })).toBe(false);
    expect(homeAutoSendStallArmed({ ...idle, hasMessages: true })).toBe(false);
  });
});
