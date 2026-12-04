// F11c/F11d contract surface: run-credential error codes, the BYOK profile id
// grammar (must equal the hub's SECRET_ID_PATTERN), the status-body fields the
// daemon publishes, and the analytics enum rows the classifier emits.

import { describe, expect, it } from 'vitest';

import {
  API_ERROR_CODES,
  BYOK_PROFILE_ID_PATTERN,
  AGENT_SESSION_INVALIDATION_REASONS,
  type ApiErrorCode,
  type ChatRunStatusResponse,
  type ChatRequest,
  type CredentialSourceKind,
  type ProxyStreamRequest,
  type RunFailureAction,
  type TrackingRunFailureDetail,
  type TrackingRunFailureUserAction,
  type TrackingRunRetryReason,
  type TrackingRunRetryStrategy,
} from '../src/index.js';

// Mirrors tools/od-hub/src/server/secret-names.ts SECRET_ID_PATTERN.
const HUB_SECRET_ID_PATTERN_SOURCE = '^[a-z0-9-]{1,32}$';

describe('F11c/F11d run-credential contracts', () => {
  it('exposes every run-credential error code', () => {
    for (const code of [
      'RUN_ACTOR_REQUIRED',
      'RUNTIME_KEY_REQUIRED',
      'RUNTIME_KEY_REJECTED',
      'RUN_ACTOR_MISMATCH',
      'SECRET_MISSING',
      'SECRET_INVALID',
      'BYOK_CLIENT_KEY_REFUSED',
      'BYOK_PROFILE_UNKNOWN',
      'USE_USER_SETTINGS',
      'HUB_UNAVAILABLE',
    ] as const) {
      expect(API_ERROR_CODES).toContain(code);
      const typed: ApiErrorCode = code;
      expect(typed).toBe(code);
    }
  });

  it('BYOK_PROFILE_ID_PATTERN equals the hub SECRET_ID_PATTERN', () => {
    expect(BYOK_PROFILE_ID_PATTERN.source).toBe(HUB_SECRET_ID_PATTERN_SOURCE);
    expect(BYOK_PROFILE_ID_PATTERN.test('work-1')).toBe(true);
    expect(BYOK_PROFILE_ID_PATTERN.test('Work')).toBe(false);
    expect(BYOK_PROFILE_ID_PATTERN.test('a'.repeat(33))).toBe(false);
  });

  it('ChatRunStatusResponse carries the names-only credential fields', () => {
    const status: Pick<ChatRunStatusResponse, 'actorUserId' | 'credentialSource' | 'credentialOrigin'> = {
      actorUserId: 'user-a',
      credentialSource: 'hub',
      credentialOrigin: { ANTHROPIC_API_KEY: 'hub' },
    };
    const kinds: CredentialSourceKind[] = ['hub', 'local', 'hub+local', 'none'];
    expect(kinds).toHaveLength(4);
    expect(status.credentialOrigin?.ANTHROPIC_API_KEY).toBe('hub');
  });

  it('request bodies accept byokProfileId and proxy apiKey is optional', () => {
    const chat: Pick<ChatRequest, 'byokProfileId'> = { byokProfileId: 'work' };
    const proxy: Pick<ProxyStreamRequest, 'byokProfileId' | 'baseUrl' | 'model' | 'messages'> = {
      byokProfileId: 'work', baseUrl: 'https://x', model: 'm', messages: [],
    };
    expect(chat.byokProfileId).toBe('work');
    expect((proxy as ProxyStreamRequest).apiKey).toBeUndefined();
  });

  it('analytics enums grow the F11 rows', () => {
    const detail: TrackingRunFailureDetail = 'hub_unavailable';
    const action: TrackingRunFailureUserAction = 'configure_secret';
    const runAction: RunFailureAction = 'configure_secret';
    const reason: TrackingRunRetryReason = 'secret_invalid';
    const strategy: TrackingRunRetryStrategy = 'secret_invalid_local_fallback';
    expect([detail, action, runAction, reason, strategy]).toEqual([
      'hub_unavailable', 'configure_secret', 'configure_secret', 'secret_invalid', 'secret_invalid_local_fallback',
    ]);
    expect(AGENT_SESSION_INVALIDATION_REASONS).toContain('actor_changed');
  });
});
