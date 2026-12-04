// F10d §3 — per-principal native Hub sessions.

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { createUserPrincipal, LOCAL_IMPLICIT, type Principal, type UserPrincipal } from '../../src/auth/principal.js';
import {
  PrincipalRequiredError,
  requireNativeHubContext,
  stripDaemonIdentityKeys,
  nativeHubContextFor,
  nativeHubContextForOrNull,
  nativeHubSessionReaderFor,
} from '../../src/collab/principal-native-hub-context.js';
import { readNativeHubControlApiContext } from '../../src/integrations/native-hub-context.js';

const CONTROL = 'odc_' + 'u'.repeat(40);

function user(overrides: Partial<{ runtimeKey: string | null }> = {}): UserPrincipal {
  return createUserPrincipal({
    kind: 'user',
    hubUserId: 'user-u',
    user: { id: 'user-u', email: 'u@example.test', name: 'U', image: null },
    source: { via: 'bearer' },
    hubUrl: 'http://hub.test',
    controlKey: CONTROL,
    runtimeKey: overrides.runtimeKey === undefined ? null : overrides.runtimeKey,
  });
}

const service: Principal = { kind: 'service', via: 'api-token' };

describe('nativeHubContextFor', () => {
  it('maps a user principal onto the native Hub control context', () => {
    const ctx = nativeHubContextFor(user());
    expect(ctx).toEqual({
      apiUrl: 'http://hub.test',
      controlKey: CONTROL,
      user: { id: 'user-u', email: 'u@example.test', name: 'U', image: null },
    });
    expect(ctx.user?.id).toBe('user-u');
  });

  it('nativeHubContextForOrNull falls back only for non-user principals', () => {
    const fallback = () => ({ apiUrl: 'x', controlKey: 'k', user: null });
    expect(nativeHubContextForOrNull(user(), fallback)?.controlKey).toBe(CONTROL);
    expect(nativeHubContextForOrNull(service, fallback)?.controlKey).toBe('k');
    expect(nativeHubContextForOrNull(service)).toBeNull();
  });

  it('requireNativeHubContext throws PRINCIPAL_REQUIRED/401 for a service principal', () => {
    let caught: unknown;
    try {
      requireNativeHubContext(service);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PrincipalRequiredError);
    expect(caught).toMatchObject({ code: 'PRINCIPAL_REQUIRED', status: 401 });
  });
});

describe('nativeHubSessionReaderFor', () => {
  it('LOCAL_IMPLICIT in single-user is the process reader itself', () => {
    expect(nativeHubSessionReaderFor(LOCAL_IMPLICIT, { multiUser: false })).toBe(readNativeHubControlApiContext);
  });
});

describe('module hygiene', () => {
  it('never logs (the returned contexts carry raw keys)', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../../src/collab/principal-native-hub-context.ts', import.meta.url)),
      'utf8',
    );
    expect(source).not.toContain('console.');
  });
});
