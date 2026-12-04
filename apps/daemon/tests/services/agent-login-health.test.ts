import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { loginFilePresent } from '@open-design/contracts';

import {
  agentLoginHealthStore,
  createAgentLoginHealthStore,
  installAgentLoginHealthStore,
  noteAgentLoginOutcome,
} from '../../src/services/agent-login-health.js';
import { loginInvalidRecode } from '../../src/services/run-credentials.js';
import { credentialEnvNamesForAgent } from '../../src/app-config.js';
import { kindFitsRunner } from '../../src/services/credentials/agents.js';
import { loginFileSpec } from '../../src/services/login-files.js';
import { userRuntimeHomes } from '../../src/services/user-runtime-homes.js';

const codexLogin = [{ agent: 'codex', method: 'oauth_file' as const, present: true, fpTail: 'a1b2', loginOwnerHubUserId: 'u1' }];

describe('Cursor credentials (docs/next/agent-access.md step 2)', () => {
  it('takes CURSOR_API_KEY as its native API key', () => {
    expect(credentialEnvNamesForAgent('cursor-agent')).toEqual({ names: ['CURSOR_API_KEY'], primary: 'CURSOR_API_KEY' });
    expect(kindFitsRunner('native-api-key', 'cursor-agent')).toBe(true);
    expect(kindFitsRunner('native-login-json', 'cursor-agent')).toBe(true);
    // A gateway rides Codex or Claude, never Cursor (as in fe-agent).
    expect(kindFitsRunner('custom-provider', 'cursor-agent')).toBe(false);
  });

  it('materializes the login at ~/.config/cursor/auth.json and recognizes its shape', () => {
    const spec = loginFileSpec('cursor-agent', 'auth.json')!;
    const homes = userRuntimeHomes('/data', 'u1');
    expect(spec.subjectPath(homes)).toBe(`${homes.HOME}/.config/cursor/auth.json`);
    expect(loginFilePresent('cursor-agent', 'auth.json', { accessToken: 'a', refreshToken: 'r' })).toBe(true);
    expect(loginFilePresent('cursor-agent', 'auth.json', { apiKey: 'k' })).toBe(true);
    expect(loginFilePresent('cursor-agent', 'auth.json', {})).toBe(false);
  });
});

describe('login expired', () => {
  it('names a reused / revoked refresh token LOGIN_EXPIRED and other refusals LOGIN_INVALID', () => {
    const base = { failureCategory: 'auth', currentErrorCode: 'AGENT_AUTH_REQUIRED', primarySecretOrigin: undefined, loginFiles: codexLogin };
    expect(loginInvalidRecode({ ...base, failureDetail: 'refresh_token_reused' })).toBe('LOGIN_EXPIRED:codex');
    expect(loginInvalidRecode({ ...base, failureDetail: 'auth_required' })).toBe('LOGIN_INVALID:codex');
    expect(loginInvalidRecode({ ...base, failureCategory: 'rate_limit', failureDetail: 'refresh_token_reused' })).toBeNull();
  });

  it('remembers a refused login per user and agent until a run with it succeeds', () => {
    const db = new Database(':memory:');
    const store = createAgentLoginHealthStore(db);
    installAgentLoginHealthStore(store);
    try {
      expect(agentLoginHealthStore()).toBe(store);
      // u2's run used u1's shared login: the verdict is u1's, not u2's.
      noteAgentLoginOutcome({ result: 'failed', errorCode: 'LOGIN_EXPIRED:codex', loginFiles: codexLogin });
      noteAgentLoginOutcome({ result: 'failed', errorCode: 'AGENT_EXECUTION_FAILED', loginFiles: [{ ...codexLogin[0]!, loginOwnerHubUserId: 'u2' }] });
      // A stored login credential (no per-user owner) records nothing.
      noteAgentLoginOutcome({ result: 'failed', errorCode: 'LOGIN_EXPIRED:codex', loginFiles: [{ ...codexLogin[0]!, loginOwnerHubUserId: null }] });
      expect(store.list('u1')).toMatchObject([{ agent: 'codex', reason: 'LOGIN_EXPIRED', fingerprintTail: 'a1b2' }]);
      expect(store.list('u2')).toEqual([]);
      // A run without a login file says nothing about the login.
      noteAgentLoginOutcome({ result: 'succeeded', errorCode: null, loginFiles: [] });
      expect(store.list('u1')).toHaveLength(1);
      noteAgentLoginOutcome({ result: 'succeeded', errorCode: null, loginFiles: codexLogin });
      expect(store.list('u1')).toEqual([]);
      store.markRejected({ hubUserId: 'u1', agent: 'cursor-agent', reason: 'LOGIN_INVALID', fingerprintTail: null });
      store.clear('u1', 'cursor-agent');
      expect(store.list('u1')).toEqual([]);
    } finally {
      installAgentLoginHealthStore(null);
      db.close();
    }
  });
});
