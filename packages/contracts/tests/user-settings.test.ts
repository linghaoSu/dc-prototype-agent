// F12a §2.1 / §2.2 — `/api/user/*` wire contract: paths, error codes, and the
// value grammar the daemon pre-checks (name grammar stays hub-side, I3).

import { describe, expect, it } from 'vitest';

import {
  API_ERROR_CODES,
  BYOK_PROFILE_ID_PATTERN,
  isUserSecretValue,
  USER_KEYS_PATH,
  USER_SECRET_VALUE_MAX,
  USER_SECRETS_PATH,
  USER_SETTINGS_PATH,
  type UserKeyRevokeResponse,
  type UserSecretPutResponse,
  type UserSettingsPutRequest,
} from '../src/index.js';

describe('F12a user-settings contract', () => {
  it('adds HUB_LOGIN_REQUIRED and USER_PRINCIPAL_REQUIRED to API_ERROR_CODES', () => {
    expect(API_ERROR_CODES).toContain('HUB_LOGIN_REQUIRED');
    expect(API_ERROR_CODES).toContain('USER_PRINCIPAL_REQUIRED');
  });

  it('exposes the three route paths', () => {
    expect(USER_SETTINGS_PATH).toBe('/api/user/settings');
    expect(USER_SECRETS_PATH).toBe('/api/user/secrets');
    expect(USER_KEYS_PATH).toBe('/api/user/keys');
  });

  it('isUserSecretValue mirrors the hub value grammar', () => {
    expect(USER_SECRET_VALUE_MAX).toBe(4096);
    expect(isUserSecretValue('a')).toBe(true);
    expect(isUserSecretValue('x'.repeat(4096))).toBe(true);
    expect(isUserSecretValue('')).toBe(false);
    expect(isUserSecretValue('x'.repeat(4097))).toBe(false);
    expect(isUserSecretValue('a\nb')).toBe(false);
    expect(isUserSecretValue('a\x7f')).toBe(false);
    expect(isUserSecretValue(42)).toBe(false);
    expect(isUserSecretValue(null)).toBe(false);
    expect(isUserSecretValue(undefined)).toBe(false);
  });

  it('leaves BYOK_PROFILE_ID_PATTERN untouched', () => {
    expect(BYOK_PROFILE_ID_PATTERN.source).toBe('^[a-z0-9-]{1,32}$');
  });

  it('sample payloads typecheck', () => {
    const put: UserSettingsPutRequest = {
      settings: { schemaVersion: 1, agentEnv: {}, agentModels: {}, byokProfiles: [] },
      revision: 3,
    };
    const secret: UserSecretPutResponse = { name: 'ANTHROPIC_API_KEY', tail: 'k9Qz', createdAt: 'now', updatedAt: 'now', created: true };
    const revoke: UserKeyRevokeResponse = { ok: true, id: 'k1', current: false };
    expect(put.revision).toBe(3);
    expect(secret).not.toHaveProperty('value');
    expect(revoke.ok).toBe(true);
  });
});
