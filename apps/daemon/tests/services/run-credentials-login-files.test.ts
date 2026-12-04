// F15 §8 D-strict-a..f — the strict-policy login-file rule in
// `services/run-credentials.ts`: hub file (predicate ok) satisfies C4 with no
// env key added; LOGIN_MISSING / LOGIN_FILE_INVALID / LOGIN_DISABLED /
// HUB_UNAVAILABLE mapping; secret-present path unchanged; fallback/local make
// zero file calls; XDG pinned under HOME; write-back CAS mapping; OD_LOGIN_FILES
// off keeps the strict branch byte-identical.

import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CREDENTIAL_ENV_NAMES } from '@open-design/contracts';

import type { HubHttpResult, HubRevealBody, HubSecretsClient } from '../../src/auth/hub-client.js';
import { sealRunActor, type RunActor } from '../../src/auth/principal.js';
import type { AppConfigPrefs } from '../../src/app-config.js';
import { loginInvalidRecode } from '../../src/services/run-credentials-error.js';
import { DAEMON_ONLY_ENV_KEYS } from '../../src/runtimes/env.js';
import { loginFileEventFields, loginFileSpec, type ReadBack } from '../../src/services/login-files.js';
import {
  createHubCredentialSource,
  createLocalCredentialSource,
  credentialSourceEventFields,
  loginFilesEnabled,
  RunCredentialError,
} from '../../src/services/run-credentials.js';
import { __resetUserRuntimeHomesForTests, userRuntimeHomes } from '../../src/services/user-runtime-homes.js';

const RUNTIME_KEY = 'odr_' + 'k'.repeat(40);
const CODEX_AUTH = JSON.stringify({ tokens: { access_token: 'eyJ-secret-token-ALPHA' }, last_refresh: '2026-09-01T00:00:00Z' });
const sha = (v: string) => createHash('sha256').update(v, 'utf8').digest('hex');

type Call = { kind: 'settings' | 'reveal' | 'files' | 'writeback'; key: string; body?: unknown; timeoutMs: number };

function fakeHub(options: {
  secrets?: Record<string, string>;
  files?: Record<string, { value: string; revision?: number; method?: string }>;
  filesStatus?: number;
  writeBackStatus?: number;
  noFileRoutes?: boolean;
} = {}): HubSecretsClient & { calls: Call[] } {
  const calls: Call[] = [];
  const secrets = options.secrets ?? {};
  const client: HubSecretsClient & { calls: Call[] } = {
    calls,
    async settings(key, timeoutMs): Promise<HubHttpResult> {
      calls.push({ kind: 'settings', key, timeoutMs });
      return {
        status: 200,
        body: {
          settings: { schemaVersion: 1, agentEnv: {}, agentModels: {}, byokProfiles: [] },
          revision: 1,
          updatedAt: null,
          secrets: Object.entries(secrets).map(([name, value]) => ({ name, tail: value.slice(-4) })),
          catalog: { fixed: [], prefixes: [], idPattern: '^[a-z0-9-]{1,32}$' },
          credentialFiles: [],
        },
      };
    },
    async reveal(key, body: HubRevealBody, timeoutMs): Promise<HubHttpResult> {
      calls.push({ kind: 'reveal', key, body, timeoutMs });
      const values: Record<string, string> = {};
      const unavailable: string[] = [];
      for (const name of body.names) {
        if (secrets[name]) values[name] = secrets[name]!;
        else unavailable.push(name);
      }
      return { status: 200, body: { values, unavailable, reasons: {} } };
    },
  };
  if (!options.noFileRoutes) {
    client.credentialFilesReveal = async (key, body, timeoutMs) => {
      calls.push({ kind: 'files', key, body, timeoutMs });
      if (options.filesStatus) return { status: options.filesStatus, body: { error: 'x' } };
      const files: Record<string, unknown> = {};
      for (const [fileKey, f] of Object.entries(options.files ?? {})) {
        files[fileKey] = { value: f.value, fingerprint: sha(f.value), revision: f.revision ?? 1, method: f.method ?? 'oauth_file' };
      }
      return { status: 200, body: { files, unavailable: [] } };
    };
    client.credentialFileWriteBack = async (key, agent, fileKey, body, timeoutMs) => {
      calls.push({ kind: 'writeback', key, body: { agent, fileKey, expectedRevision: body.expectedRevision, purpose: body.purpose, bytes: body.value.length }, timeoutMs });
      if (options.writeBackStatus) return { status: options.writeBackStatus, body: { error: 'x' } };
      return { status: 200, body: { revision: body.expectedRevision + 1 } };
    };
  }
  return client;
}

function actor(): RunActor {
  return sealRunActor({ hubUserId: 'user-a', hubUrl: 'https://hub.example', username: 'a@example.test', origin: 'principal', runtimeKey: RUNTIME_KEY });
}

let dataDir: string;
const appConfig: AppConfigPrefs = { agentCliEnv: { codex: { CODEX_API_KEY: 'sk-local-1234', CODEX_BIN: '/usr/bin/codex' } } };
const readAppConfig = async () => appConfig;
const ctx = { runId: 'run-1', purpose: 'run' as const };

beforeEach(() => {
  __resetUserRuntimeHomesForTests();
  dataDir = mkdtempSync(path.join(os.tmpdir(), 'od-run-creds-login-'));
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

function strict(hub: HubSecretsClient, extra: Partial<Parameters<typeof createHubCredentialSource>[0]> = {}) {
  const local = createLocalCredentialSource({ readAppConfig, dataDir });
  return createHubCredentialSource({ policy: 'strict', hub, local, dataDir, daemonInstanceId: 'daemon-1', loginFiles: true, ...extra });
}

describe('F15 strict login files', () => {
  it('D-strict-a: no secret + hub file (predicate ok) → resolves; file on disk before resolve() returns; env lacks OPENAI_API_KEY; XDG pinned', async () => {
    const hub = fakeHub({ files: { 'auth.json': { value: CODEX_AUTH, revision: 3 } } });
    const res = await strict(hub).resolve(actor(), 'codex', ctx);
    const homes = userRuntimeHomes(dataDir, 'user-a');
    expect(readFileSync(loginFileSpec('codex', 'auth.json')!.subjectPath(homes), 'utf8')).toBe(CODEX_AUTH);
    for (const name of CREDENTIAL_ENV_NAMES) expect(res.agentCliEnv[name]).toBeUndefined();
    expect(res.hubNames).toEqual([]);
    expect(res.loginFiles).toHaveLength(1);
    expect(res.loginFiles![0]).toMatchObject({ revision: 3, present: true, fpTail: sha(CODEX_AUTH).slice(-4), outcome: 'written' });
    expect(res.agentCliEnv.XDG_DATA_HOME).toBe(`${homes.HOME}/.local/share`);
    expect(res.agentCliEnv.XDG_CONFIG_HOME).toBe(`${homes.HOME}/.config`);
    expect(res.agentCliEnv.CODEX_HOME).toBe(homes.CODEX_HOME);
    const files = hub.calls.filter((c) => c.kind === 'files');
    expect(files).toHaveLength(1);
    expect(files[0]!.key).toBe(RUNTIME_KEY);
    expect(files[0]!.body).toEqual({ agent: 'codex', purpose: { kind: 'run', daemonInstanceId: 'daemon-1', runId: 'run-1', agentId: 'codex' } });
    // Names-only projection never carries the token or the full fingerprint.
    const text = JSON.stringify({ ...credentialSourceEventFields(res), ...loginFileEventFields(res.loginFiles!) });
    expect(text).not.toContain('secret-token');
    expect(text).not.toContain(sha(CODEX_AUTH));
    expect(text).toContain('"loginFiles":["codex/auth.json"]');
    // Second resolve re-reveals (never cached) and reuses the on-disk copy.
    const again = await strict(hub).resolve(actor(), 'codex', { ...ctx, attempt: 2 });
    expect(again.loginFiles![0]!.outcome).toBe('reused');
    expect(hub.calls.filter((c) => c.kind === 'files')).toHaveLength(2);
  });

  it('D-strict-c: `{}` file → LOGIN_FILE_INVALID but the file is still materialized', async () => {
    const hub = fakeHub({ files: { 'auth.json': { value: '{}' } } });
    await expect(strict(hub).resolve(actor(), 'codex', ctx)).rejects.toMatchObject({ runErrorCode: 'LOGIN_FILE_INVALID:codex' });
    expect(readFileSync(loginFileSpec('codex', 'auth.json')!.subjectPath(userRuntimeHomes(dataDir, 'user-a')), 'utf8')).toBe('{}');
  });

  it('D-strict-d: hub 409 → LOGIN_DISABLED; hub 503 → HUB_UNAVAILABLE; 401 → RUNTIME_KEY_REJECTED', async () => {
    await expect(strict(fakeHub({ filesStatus: 409 })).resolve(actor(), 'codex', ctx)).rejects.toMatchObject({ runErrorCode: 'LOGIN_DISABLED:codex' });
    await expect(strict(fakeHub({ filesStatus: 503 })).resolve(actor(), 'codex', ctx)).rejects.toMatchObject({ code: 'HUB_UNAVAILABLE', retryable: true });
    await expect(strict(fakeHub({ filesStatus: 401 })).resolve(actor(), 'codex', ctx)).rejects.toMatchObject({ code: 'RUNTIME_KEY_REJECTED' });
  });

  it('D-strict-e: secret present + no file → hubNames unchanged, env has the secret, loginFiles absent', async () => {
    const hub = fakeHub({ secrets: { CODEX_API_KEY: 'sk-hub-99999999' }, files: {} });
    const res = await strict(hub).resolve(actor(), 'codex', ctx);
    expect(res.hubNames).toEqual(['CODEX_API_KEY']);
    expect(res.agentCliEnv.CODEX_API_KEY).toBe('sk-hub-99999999');
    expect(res.loginFiles).toBeUndefined();
    // secret AND file: both are fine; env carries the secret, the file is on disk.
    const both = fakeHub({ secrets: { CODEX_API_KEY: 'sk-hub-99999999' }, files: { 'auth.json': { value: CODEX_AUTH } } });
    const res2 = await strict(both).resolve(actor(), 'codex', ctx);
    expect(res2.hubNames).toEqual(['CODEX_API_KEY']);
    expect(res2.loginFiles).toHaveLength(1);
  });

  it('D-strict-f: fallback/local → zero file calls, no users/ dir; OD_LOGIN_FILES off → strict is byte-identical (SECRET_MISSING, zero file calls)', async () => {
    const hub = fakeHub({ files: { 'auth.json': { value: CODEX_AUTH } } });
    const local = createLocalCredentialSource({ readAppConfig, dataDir });
    const fb = createHubCredentialSource({ policy: 'fallback', hub, local, dataDir, daemonInstanceId: 'daemon-1', warn: () => {}, loginFiles: true });
    const res = await fb.resolve(actor(), 'codex', ctx);
    expect(res.agentCliEnv.CODEX_API_KEY).toBe('sk-local-1234');
    expect(res.loginFiles).toBeUndefined();
    expect(hub.calls.filter((c) => c.kind === 'files')).toEqual([]);
    expect(existsSync(path.join(dataDir, 'users'))).toBe(false);
    expect(await fb.writeBackLoginFile(actor(), { spec: loginFileSpec('codex', 'auth.json')!, fingerprint: 'f', revision: 1, outcome: 'changed', value: Buffer.from('{}') }, ctx)).toEqual({ kind: 'skipped' });

    const off = strict(hub, { loginFiles: false });
    await expect(off.resolve(actor(), 'codex', ctx)).rejects.toMatchObject({ runErrorCode: 'SECRET_MISSING:CODEX_API_KEY' });
    expect(hub.calls.filter((c) => c.kind === 'files')).toEqual([]);
    // M10: with the flag off a failing strict resolve creates no users/<id> tree (as before F15) …
    expect(existsSync(path.join(dataDir, 'users'))).toBe(false);
    // … and a satisfied one carries no XDG pin (graft #2): the strict env is byte-identical to the pre-F15 shape.
    const offOk = strict(fakeHub({ secrets: { CODEX_API_KEY: 'sk-hub-1' } }), { loginFiles: false });
    const offRes = await offOk.resolve(actor(), 'codex', ctx);
    expect(offRes.agentCliEnv.XDG_DATA_HOME).toBeUndefined();
    expect(offRes.agentCliEnv.XDG_CONFIG_HOME).toBeUndefined();
    expect(offRes.agentCliEnv.HOME).toBe(path.join(dataDir, 'users', 'user-a', 'home'));
    expect(loginFilesEnabled({ OD_LOGIN_FILES: 'on' })).toBe(true);
    expect(loginFilesEnabled({ OD_LOGIN_FILES: 'off' })).toBe(false);
    expect(loginFilesEnabled({})).toBe(false);
    // A hub client without the file routes (older fake) is treated as "no files" → LOGIN_MISSING under the flag.
    await expect(strict(fakeHub({ noFileRoutes: true })).resolve(actor(), 'codex', ctx)).rejects.toMatchObject({ runErrorCode: 'LOGIN_MISSING:codex' });
  });

  it('media/memory/sync purposes never touch files', async () => {
    const hub = fakeHub({ secrets: { CODEX_API_KEY: 'sk-hub-99999999' }, files: { 'auth.json': { value: CODEX_AUTH } } });
    await strict(hub).resolve(actor(), 'codex', { runId: 'r', purpose: 'media' });
    expect(hub.calls.filter((c) => c.kind === 'files')).toEqual([]);
  });

  it('write-back: changed → one CAS PUT with expectedRevision, value dropped; 409 → conflict; 503 → unavailable; unchanged/invalid → no PUT', async () => {
    const spec = loginFileSpec('codex', 'auth.json')!;
    const rotated = JSON.stringify({ tokens: { access_token: 'BETA' } });
    const mk = (outcome: ReadBack['outcome'], value?: string): ReadBack => ({ spec, fingerprint: sha(CODEX_AUTH), revision: 4, outcome, ...(value ? { value: Buffer.from(value), newFingerprint: sha(value) } : {}) });
    const hub = fakeHub();
    const rb = mk('changed', rotated);
    expect(await strict(hub).writeBackLoginFile(actor(), rb, ctx)).toEqual({ kind: 'ok' });
    expect(rb.value).toBeUndefined();
    const wb = hub.calls.filter((c) => c.kind === 'writeback');
    expect(wb).toHaveLength(1);
    expect(wb[0]!.key).toBe(RUNTIME_KEY);
    expect(wb[0]!.body).toEqual({ agent: 'codex', fileKey: 'auth.json', expectedRevision: 4, purpose: { kind: 'run', daemonInstanceId: 'daemon-1', runId: 'run-1', agentId: 'codex' }, bytes: rotated.length });
    expect(await strict(fakeHub({ writeBackStatus: 409 })).writeBackLoginFile(actor(), mk('changed', rotated), ctx)).toEqual({ kind: 'conflict' });
    expect(await strict(fakeHub({ writeBackStatus: 503 })).writeBackLoginFile(actor(), mk('changed', rotated), ctx)).toEqual({ kind: 'unavailable' });
    const quiet = fakeHub();
    expect(await strict(quiet).writeBackLoginFile(actor(), mk('unchanged'), ctx)).toEqual({ kind: 'skipped' });
    expect(await strict(quiet).writeBackLoginFile(actor(), mk('invalid'), ctx)).toEqual({ kind: 'invalid' });
    expect(await strict(quiet).writeBackLoginFile(null, mk('changed', rotated), ctx)).toEqual({ kind: 'skipped' });
    expect(quiet.calls).toEqual([]);
  });

  it('graft: the OD_LOGIN_FILES rollout flag never reaches an agent child env', () => {
    expect(DAEMON_ONLY_ENV_KEYS.has('OD_LOGIN_FILES')).toBe(true);
  });

  it('RunCredentialError suffixes every LOGIN_* code with the agent and is never retryable', () => {
    for (const code of ['LOGIN_MISSING', 'LOGIN_INVALID', 'LOGIN_FILE_INVALID', 'LOGIN_FILE_TAMPERED', 'LOGIN_DISABLED'] as const) {
      const error = new RunCredentialError(code, 'x', ['codex']);
      expect(error.runErrorCode).toBe(`${code}:codex`);
      expect(error.retryable).toBe(false);
    }
  });
});
