// F10c review must-fix: the session-cookie encryption key (and the multi-user
// hub wiring) must never reach agent children. `createAgentRuntimeEnv` spreads
// the daemon's process.env into the child; before this spec it stripped only
// OD_API_TOKEN, so a multi-user daemon handed every spawned agent the key that
// decrypts every user's stored provider credentials.

import { afterEach, describe, expect, it } from 'vitest';

import { createAgentRuntimeEnv } from '../../src/server.js';

const STRIPPED = ['OD_SESSION_ENC_KEY', 'OD_HUB_URL', 'OD_PUBLIC_ORIGIN', 'OD_API_TOKEN'] as const;
const previous = new Map<string, string | undefined>();

afterEach(() => {
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  previous.clear();
});

describe('createAgentRuntimeEnv under OD_MULTI_USER=1', () => {
  it('strips OD_SESSION_ENC_KEY, OD_HUB_URL and OD_PUBLIC_ORIGIN (any casing) from the child env', () => {
    for (const key of ['OD_MULTI_USER', ...STRIPPED, 'od_session_enc_key']) previous.set(key, process.env[key]);
    process.env.OD_MULTI_USER = '1';
    process.env.OD_SESSION_ENC_KEY = 'ab'.repeat(32);
    process.env.od_session_enc_key = 'cd'.repeat(32);
    process.env.OD_HUB_URL = 'https://hub.example.test';
    process.env.OD_PUBLIC_ORIGIN = 'https://od.example.test';
    process.env.OD_API_TOKEN = 'service-token';

    const env = createAgentRuntimeEnv(process.env, 'http://127.0.0.1:1');

    for (const key of Object.keys(env)) {
      expect(STRIPPED, `child env leaks ${key}`).not.toContain(key.toUpperCase());
    }
    expect(JSON.stringify(env)).not.toContain('ab'.repeat(32));
    expect(JSON.stringify(env)).not.toContain('cd'.repeat(32));
    // The child still gets its run-scoped wiring.
    expect(env.OD_DAEMON_URL).toBe('http://127.0.0.1:1');
    expect(env.OD_MULTI_USER).toBe('1');
  });
});
