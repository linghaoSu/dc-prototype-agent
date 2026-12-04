import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  initialNativeSessionRecoveryMetadata,
  markNativeSessionAutoReseeded,
  markNativeSessionCaptured,
  redactNativeSessionHandle,
} from '../src/native-session-recovery.js';

describe('native session recovery metadata', () => {
  it('redacts raw native session handles while preserving a support correlation hash', () => {
    const rawSessionId = 'codex-thread-secret-123';
    const handle = redactNativeSessionHandle({
      agentId: 'codex',
      sessionId: rawSessionId,
    });

    expect(handle).toEqual({
      present: true,
      kind: 'cli-thread-id',
      display: null,
      sha256: createHash('sha256').update(rawSessionId, 'utf8').digest('hex'),
      redacted: true,
    });
    expect(JSON.stringify(handle)).not.toContain(rawSessionId);
  });

  it('distinguishes skipped, captured, resumed, and auto-reseeded states', () => {
    const skipped = initialNativeSessionRecoveryMetadata({
      agent: { id: 'codex', resumesSessionViaCli: true, capturesSessionIdFromStream: true },
      supportsSessionResume: true,
      isResuming: false,
      resumeSessionId: null,
      storedSessionId: 'stored-thread-id',
      invalidationReason: 'model_changed',
      updatedAt: 400,
    });
    const captured = markNativeSessionCaptured({
      previous: skipped,
      agentId: 'codex',
      sessionId: 'new-thread-id',
      resumed: false,
      updatedAt: 500,
    });
    const resumed = markNativeSessionCaptured({
      previous: captured,
      agentId: 'codex',
      sessionId: 'new-thread-id',
      resumed: true,
      updatedAt: 600,
    });
    const reseeded = markNativeSessionAutoReseeded({
      previous: resumed,
      agentId: 'codex',
      previousSessionId: 'new-thread-id',
      updatedAt: 700,
    });

    expect(skipped).toMatchObject({
      state: 'resume_skipped',
      guardReason: 'model_changed',
      handle: { present: true, kind: 'cli-thread-id', display: null, redacted: true },
    });
    expect(captured).toMatchObject({
      state: 'captured_not_resumed',
      guardReason: null,
      handle: { present: true, kind: 'cli-thread-id' },
    });
    expect(resumed).toMatchObject({ state: 'resumed' });
    expect(reseeded).toMatchObject({
      state: 'auto_reseeded',
      fallbackReason: 'resume_failed',
    });
    expect(JSON.stringify(reseeded)).not.toContain('new-thread-id');
    expect(JSON.stringify(skipped)).not.toContain('stored-thread-id');
  });
});
