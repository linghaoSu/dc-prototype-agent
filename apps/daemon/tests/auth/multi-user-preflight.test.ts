import { describe, expect, it } from 'vitest';
import type { NativeHubCapabilitiesResponse } from '@open-design/contracts';

import {
  HUB_HEALTHZ_ATTEMPTS,
  evaluateMultiUserPreflight,
  formatPreflightError,
  isIntranetHubHostname,
  prepareMultiUserAuth,
  probeHubHealthz,
  type MultiUserPreflightCode,
} from '../../src/auth/multi-user-preflight.js';

const ENC_KEY = 'ab'.repeat(32);
const GOOD_ENV: NodeJS.ProcessEnv = {
  OD_MULTI_USER: '1',
  OD_SESSION_ENC_KEY: ENC_KEY,
  OD_HUB_URL: 'https://hub.example.test',
  OD_PUBLIC_ORIGIN: 'https://od.example.test',
  OD_EXECUTION_ISOLATION: 'kubernetes',
};
const ALLOWED = ['https://od.example.test'];
const HEALTHY = { status: 200, body: { ok: true } } as const;
const NATIVE_CAPABILITIES: NativeHubCapabilitiesResponse = {
  schemaVersion: 1, protocol: 'design-loom-hub',
  capabilities: ['gitlab-authority-v1', 'user-settings-cas-v1', 'user-secrets-v1', 'resources-cas-v1', 'collaboration-v1', 'review-events-v1'],
  workspaceHeader: 'x-design-loom-workspace-id', invocationSourceHeader: 'x-design-loom-invocation-source',
  authentication: { gitlab: true, controlKeys: true },
};

function codes(env: NodeJS.ProcessEnv, allowed = ALLOWED, hubHealthz: typeof HEALTHY | { status: number; body: unknown } | { status: 0; error: 'network' | 'timeout' } | null = HEALTHY): MultiUserPreflightCode[] {
  const result = evaluateMultiUserPreflight(env, { hubHealthz, allowedOrigins: allowed });
  return result.ok ? [] : result.failures.map((f) => f.code);
}

describe('evaluateMultiUserPreflight', () => {
  it('passes a complete environment and returns the config', () => {
    const result = evaluateMultiUserPreflight(GOOD_ENV, { hubHealthz: HEALTHY, allowedOrigins: ALLOWED });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.config.hubUrl).toBe('https://hub.example.test');
      expect(result.config.publicOrigin).toBe('https://od.example.test');
      expect(result.config.isolation).toEqual({ kind: 'kubernetes', sharedProcessAcknowledged: false });
      expect(result.config.cacheMs).toBe(60_000);
      expect(result.config.graceMs).toBe(60_000);
      expect(result.config.cipher.keyId).toMatch(/^k_/);
      expect(result.warnings).toEqual([]);
    }
  });

  it('PUBLIC_ORIGIN_NOT_ALLOWED when OD_ALLOWED_ORIGINS lacks the public origin', () => {
    expect(codes(GOOD_ENV, [])).toEqual(['PUBLIC_ORIGIN_NOT_ALLOWED']);
    expect(codes(GOOD_ENV, ['https://other.example.test'])).toEqual(['PUBLIC_ORIGIN_NOT_ALLOWED']);
  });

  it('HUB_UNREACHABLE when the probe is not 2xx; skipped when no probe supplied', () => {
    expect(codes(GOOD_ENV, ALLOWED, { status: 0, error: 'timeout' })).toEqual(['HUB_UNREACHABLE']);
    expect(codes(GOOD_ENV, ALLOWED, { status: 503, body: null })).toEqual(['HUB_UNREACHABLE']);
    expect(codes(GOOD_ENV, ALLOWED, null)).toEqual([]);
    const result = evaluateMultiUserPreflight(GOOD_ENV, { hubHealthz: { status: 0, error: 'timeout' }, allowedOrigins: ALLOWED });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failures[0]!.message).toContain(`after ${HUB_HEALTHZ_ATTEMPTS} attempts: timeout`);
      expect(result.failures[0]!.message).toContain('HUB_ALLOWED_DAEMON_REDIRECTS includes https://od.example.test');
    }
  });

  it('accepts http loopback for both hub and public origin', () => {
    expect(codes({
      ...GOOD_ENV,
      OD_HUB_URL: 'http://127.0.0.1:4100',
      OD_PUBLIC_ORIGIN: 'http://localhost:17573',
    }, ['http://localhost:17573'])).toEqual([]);
  });

  // Intranet opt-in: plain-http hub URL, mirroring the hub's
  // HUB_ALLOW_INSECURE_DAEMON_REDIRECTS (private IPv4 literal or a dotless
  // compose-service name only; never a public IP or DNS name).
  describe('OD_MULTI_USER_ALLOW_INSECURE_HUB_URL=1', () => {
    const optIn = { ...GOOD_ENV, OD_MULTI_USER_ALLOW_INSECURE_HUB_URL: '1' };

    it.each(['http://od-hub:18790', 'http://172.19.80.100:18790', 'http://10.0.0.5', 'http://192.168.1.10:18790'])(
      'accepts %s with a loud warning',
      (hubUrl) => {
        const result = evaluateMultiUserPreflight({ ...optIn, OD_HUB_URL: hubUrl }, { hubHealthz: HEALTHY, allowedOrigins: ALLOWED });
        expect(result.ok).toBe(true);
        if (result.ok) {
          expect(result.config.hubUrl).toBe(hubUrl);
          expect(result.warnings).toHaveLength(1);
          expect(result.warnings[0]).toContain('OD_MULTI_USER_ALLOW_INSECURE_HUB_URL');
          expect(result.warnings[0]).toContain(hubUrl);
        }
      },
    );

    it.each(['http://hub.example.test', 'http://8.8.8.8:18790', 'http://hub.corp.internal'])(
      'still refuses %s (public IP or DNS name)',
      (hubUrl) => {
        expect(codes({ ...optIn, OD_HUB_URL: hubUrl })).toEqual(['HUB_URL_INVALID']);
      },
    );

    it('is a no-op for an https hub (no warning)', () => {
      const result = evaluateMultiUserPreflight(optIn, { hubHealthz: HEALTHY, allowedOrigins: ALLOWED });
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.warnings).toEqual([]);
    });

    it('isIntranetHubHostname: private IPv4 literals and single-label names only', () => {
      for (const host of ['od-hub', 'hub', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.0.1', '169.254.1.1']) {
        expect(isIntranetHubHostname(host)).toBe(true);
      }
      for (const host of ['hub.example.test', 'od-hub.local', '172.32.0.1', '8.8.8.8', '11.0.0.1', '-hub', 'hub-', '']) {
        expect(isIntranetHubHostname(host)).toBe(false);
      }
    });

    it('only the literal value 1 opts in', () => {
      expect(codes({ ...GOOD_ENV, OD_HUB_URL: 'http://od-hub:18790', OD_MULTI_USER_ALLOW_INSECURE_HUB_URL: 'true' })).toEqual(['HUB_URL_INVALID']);
      expect(codes({ ...GOOD_ENV, OD_HUB_URL: 'http://od-hub:18790' })).toEqual(['HUB_URL_INVALID']);
    });
  });

  it('aggregates every failure at once', () => {
    const env: NodeJS.ProcessEnv = {
      OD_MULTI_USER: '1',
      OD_DISABLE_API_AUTH: '1',
      OPENAI_API_KEY: 'x',
      OD_API_TOKEN: 'short',
    };
    const got = codes(env, []);
    expect(got).toEqual([
      'SESSION_ENC_KEY_MISSING',
      'HUB_URL_MISSING',
      'PUBLIC_ORIGIN_MISSING',
      'PROCESS_ENV_HAS_CREDENTIALS',
      'ISOLATION_SHARED_PROCESS',
      'API_AUTH_DISABLED_CONFLICT',
      'API_TOKEN_TOO_SHORT',
    ]);
    const result = evaluateMultiUserPreflight(env, { hubHealthz: null, allowedOrigins: [] });
    if (!result.ok) {
      const message = formatPreflightError(result.failures);
      expect(message.startsWith('[od] OD_MULTI_USER=1 preflight failed:\n - ')).toBe(true);
      expect(message.split('\n')).toHaveLength(8);
    }
  });

  it('refuses the retired uid mode (and any unknown mode) by naming the supported modes, even with the shared-process acknowledgement', () => {
    for (const value of ['uid', 'docker']) {
      for (const ack of [{}, { OD_MULTI_USER_ALLOW_SHARED_PROCESS: '1' }]) {
        const result = evaluateMultiUserPreflight({ ...GOOD_ENV, ...ack, OD_EXECUTION_ISOLATION: value }, { hubHealthz: HEALTHY, allowedOrigins: ALLOWED });
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.failures.map((f) => f.code)).toEqual(['ISOLATION_MODE_UNSUPPORTED']);
          expect(result.failures[0]!.message).toContain(`OD_EXECUTION_ISOLATION=${value} is not supported`);
          expect(result.failures[0]!.message).toContain('Supported modes: process, kubernetes');
        }
      }
    }
    const uid = evaluateMultiUserPreflight({ ...GOOD_ENV, OD_EXECUTION_ISOLATION: 'uid' }, { hubHealthz: HEALTHY, allowedOrigins: ALLOWED });
    expect(!uid.ok && uid.failures[0]!.message).toContain('the uid mode was removed');
  });

  it('escape hatches downgrade to warnings', () => {
    const env: NodeJS.ProcessEnv = {
      ...GOOD_ENV,
      OD_PUBLIC_ORIGIN: 'http://od.example.test',
      OD_MULTI_USER_ALLOW_INSECURE_ORIGIN: '1',
      ANTHROPIC_API_KEY: 'sk-ant-secret-value',
      OD_MULTI_USER_ALLOW_PROCESS_KEYS: '1',
      OD_EXECUTION_ISOLATION: '',
      OD_MULTI_USER_ALLOW_SHARED_PROCESS: '1',
    };
    const result = evaluateMultiUserPreflight(env, { hubHealthz: HEALTHY, allowedOrigins: ['http://od.example.test'] });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.warnings).toHaveLength(3);
      expect(result.warnings.join('\n')).toContain('shared process (UNSAFE');
      expect(result.warnings.join('\n')).toContain('ANTHROPIC_API_KEY');
      expect(result.warnings.join('\n')).not.toContain('sk-ant-secret-value');
      expect(result.config.isolation).toEqual({ kind: 'process', sharedProcessAcknowledged: true });
    }
  });

  it('names credentials but never their values', () => {
    const result = evaluateMultiUserPreflight(
      { ...GOOD_ENV, OPENAI_API_KEY: 'sk-live-VALUE', CODEX_API_KEY: 'codex-VALUE' },
      { hubHealthz: HEALTHY, allowedOrigins: ALLOWED },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      const message = result.failures[0]!.message;
      expect(message).toContain('(CODEX_API_KEY, OPENAI_API_KEY)');
      expect(message).not.toContain('VALUE');
    }
  });

  it('reads OD_PRINCIPAL_CACHE_MS / OD_HUB_GRACE_MS with fallbacks', () => {
    const result = evaluateMultiUserPreflight(
      { ...GOOD_ENV, OD_PRINCIPAL_CACHE_MS: '1000', OD_HUB_GRACE_MS: 'junk' },
      { hubHealthz: HEALTHY, allowedOrigins: ALLOWED },
    );
    expect(result.ok && result.config.cacheMs).toBe(1000);
    expect(result.ok && result.config.graceMs).toBe(60_000);
  });
});

describe('probeHubHealthz / prepareMultiUserAuth', () => {
  it('retries five times with backoff and fails when every probe fails', async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const result = await probeHubHealthz(
      { healthz: async () => { calls += 1; return { status: 0, error: 'network' as const }; } },
      { backoffMs: 7, sleep: async (ms) => { sleeps.push(ms); } },
    );
    expect(calls).toBe(5);
    expect(sleeps).toEqual([7, 7, 7, 7]);
    expect(result).toEqual({ status: 0, error: 'network' });
  });

  it('stops at the first healthy probe', async () => {
    let calls = 0;
    const result = await probeHubHealthz(
      { healthz: async () => { calls += 1; return calls < 3 ? { status: 503, body: null } : { status: 200, body: { ok: true } }; } },
      { backoffMs: 0, sleep: async () => {} },
    );
    expect(calls).toBe(3);
    expect(result.status).toBe(200);
  });

  it('prepareMultiUserAuth throws one aggregated error and does not touch the network on config failure', async () => {
    let fetched = 0;
    await expect(prepareMultiUserAuth({
      env: { OD_MULTI_USER: '1' },
      allowedOrigins: [],
      fetch: async () => { fetched += 1; return new Response('{}', { status: 200 }); },
      log: { info: () => {}, warn: () => {} },
    })).rejects.toThrow(/preflight failed:\n - SESSION_ENC_KEY_MISSING/);
    expect(fetched).toBe(0);
  });

  it('prepareMultiUserAuth fails HUB_UNREACHABLE after five attempts and never logs the key', async () => {
    let fetched = 0;
    const logs: string[] = [];
    await expect(prepareMultiUserAuth({
      env: GOOD_ENV,
      allowedOrigins: ALLOWED,
      fetch: async () => { fetched += 1; return new Response('', { status: 503 }); },
      log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
      healthzBackoffMs: 0,
    })).rejects.toThrow(/HUB_UNREACHABLE/);
    expect(fetched).toBe(5);
    expect(logs.join('\n')).not.toContain(ENC_KEY);
  });

  it('prepareMultiUserAuth succeeds against a healthy hub and logs the boot line', async () => {
    const logs: string[] = [];
    const prepared = await prepareMultiUserAuth({
      env: GOOD_ENV,
      allowedOrigins: ALLOWED,
      fetch: async (url) => {
        if (url === 'https://hub.example.test/healthz') return new Response('{"ok":true}', { status: 200 });
        expect(url).toBe('https://hub.example.test/api/v1/capabilities');
        return new Response(JSON.stringify(NATIVE_CAPABILITIES), { status: 200 });
      },
      log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
    });
    expect(prepared.hub.hubUrl).toBe('https://hub.example.test');
    expect(logs.join('\n')).toMatch(/\[auth\] mode=multi-user hub=https:\/\/hub\.example\.test publicOrigin=https:\/\/od\.example\.test isolation=kubernetes cipherKeyId=k_/);
    expect(logs.join('\n')).not.toContain(ENC_KEY);
  });

  it('refuses a healthy endpoint without native capabilities before logging a successful boot', async () => {
    const logs: string[] = [];
    const requests: string[] = [];
    await expect(prepareMultiUserAuth({
      env: GOOD_ENV, allowedOrigins: ALLOWED,
      fetch: async (url, init) => {
        requests.push(String(url));
        expect(new Headers(init?.headers).has('authorization')).toBe(false);
        return new Response('{"ok":true}', { status: 200 });
      },
      log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
    })).rejects.toThrow('HUB_PROTOCOL_INCOMPATIBLE');
    expect(requests).toEqual(['https://hub.example.test/healthz', 'https://hub.example.test/api/v1/capabilities']);
    expect(logs.some((line) => line.startsWith('[auth] mode=multi-user'))).toBe(false);
  });
});
