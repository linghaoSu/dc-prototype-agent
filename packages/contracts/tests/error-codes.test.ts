import { describe, expect, it } from 'vitest';

import { API_ERROR_CODES, type ApiErrorCode } from '../src/errors';

describe('shared API error codes', () => {
  it('exposes every public workspace project-creation failure code', () => {
    expect(API_ERROR_CODES).toEqual(expect.arrayContaining([
      'WORKSPACE_CONTEXT_INCOMPLETE',
      'WORKSPACE_PROJECT_PERMISSION_DENIED',
      'WORKSPACE_AUTHORITY_UNAVAILABLE',
    ]));
  });

  it('exposes AGENT_RUNTIME_DEF_INVALID for runtime-def validation failures', () => {
    // Chat-run startup emits this code through the shared SSE/status error
    // envelopes when a checked-in runtime def is invalid. Keeping the
    // assertion in the contracts package ensures contract-only refactors
    // cannot drop the literal without this package's own test lane failing.
    expect(API_ERROR_CODES).toContain('AGENT_RUNTIME_DEF_INVALID');
  });

  it('keeps AGENT_RUNTIME_DEF_INVALID assignable to ApiErrorCode', () => {
    const code: ApiErrorCode = 'AGENT_RUNTIME_DEF_INVALID';
    expect(code).toBe('AGENT_RUNTIME_DEF_INVALID');
  });

  it('exposes the six F10d per-principal directory/selector codes', () => {
    for (const code of [
      'WORKSPACE_ACCESS_DENIED',
      'WORKSPACE_CONTEXT_INCOMPLETE',
      'WORKSPACE_CONTEXT_CONFLICT',
      'WORKSPACE_AUTHORITY_UNAVAILABLE',
      'PRINCIPAL_REQUIRED',
      'NOT_AVAILABLE_IN_MULTI_USER',
    ] as const) {
      expect(API_ERROR_CODES).toContain(code);
    }
  });

  it('exposes every F13c execution isolation preflight / run / surface code', () => {
    for (const code of [
      'ISOLATION_DOCKER_UNREACHABLE',
      'ISOLATION_IMAGE_MISSING',
      'ISOLATION_UID_MISMATCH',
      'ISOLATION_IMAGE_REVISION_MISMATCH',
      'ISOLATION_HOST_DATA_DIR_MISSING',
      'ISOLATION_HOST_DATA_DIR_UNVERIFIED',
      'ISOLATION_DAEMON_URL_MISSING',
      'ISOLATION_SANDBOX_CONFLICT',
      'ISOLATION_UNAVAILABLE',
      'ISOLATION_SUBJECT_FAILED',
      'ISOLATION_PATH_UNMOUNTED',
      'ISOLATION_AGENT_NOT_IN_IMAGE',
      'ISOLATION_EXEC_FAILED',
      'ISOLATION_EXEC_LOST',
      'ISOLATION_ACTOR_REQUIRED',
      'ISOLATION_UNSUPPORTED_SURFACE',
    ] as const) {
      expect(API_ERROR_CODES).toContain(code);
    }
  });

  it('no longer carries the retired uid-mode codes', () => {
    for (const code of [
      'ISOLATION_POOL_EXHAUSTED',
      'ISOLATION_UID_POOL_INVALID',
      'ISOLATION_HIDEPID_MISSING',
      'ISOLATION_UID_PRIVILEGE_MISSING',
      'ISOLATION_UID_UNSUPPORTED_PLATFORM',
      'ISOLATION_ACL_MISSING',
      'ISOLATION_PROJECT_ACCESS',
    ]) {
      expect(API_ERROR_CODES as readonly string[]).not.toContain(code);
    }
  });
});
