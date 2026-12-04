import { createHash, randomBytes } from 'node:crypto';

import { afterEach, describe, expect, it } from 'vitest';

import { credentialFileContext, lookupCredentialFile } from '../src/server/credential-file-names.js';
import { SecretRewrapService } from '../src/server/secret-rewrap-service.js';
import type { AuditRow, HubStore } from '../src/server/store.js';
import { createTokenCipher } from '../src/server/token-cipher.js';
import { ALICE, BOB, loginViaHttp, startGitLabHub, type GitLabHubFixture } from './helpers/gitlab-hub.js';

/**
 * F15 §8 hub red specs (H-*): `/api/v1/me/credential-files*` wire contract per
 * HubStore implementation. Invariants L1, L2, L4, L6 and G1/G2/G6/G7.
 */
const PURPOSE = { kind: 'run', runId: 'r1', daemonInstanceId: 'd1', agentId: 'codex' };
const CODEX_AUTH = JSON.stringify({ tokens: { access_token: 'eyJ-secret-token-ALPHA', refresh_token: 'rt-1' }, last_refresh: '2026-09-01T00:00:00Z' });
const sha = (v: string) => createHash('sha256').update(v, 'utf8').digest('hex');

describe.each([['sqlite'], ['memory']] as const)('user credential files over HTTP (%s)', (storeKind) => {
  const fixtures: GitLabHubFixture[] = [];
  const logs: string[] = [];

  afterEach(async () => {
    for (const f of fixtures.splice(0)) await f.close();
    logs.length = 0;
  });

  async function fx(opts: Parameters<typeof startGitLabHub>[0] = {}): Promise<GitLabHubFixture> {
    const f = await startGitLabHub({ store: storeKind, log: (line) => logs.push(line), ...opts });
    fixtures.push(f);
    return f;
  }

  const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
  const settings = async (f: GitLabHubFixture, key: string) => (await fetch(`${f.hubUrl}/api/v1/me/settings`, { headers: bearer(key) })).json() as Promise<{ credentialFiles: Array<Record<string, unknown>> }>;
  const put = (f: GitLabHubFixture, key: string, agent: string, fileKey: string, body: unknown, raw?: string) =>
    fetch(`${f.hubUrl}/api/v1/me/credential-files/${agent}/${fileKey}`, { method: 'PUT', headers: { ...bearer(key), 'content-type': 'application/json' }, body: raw ?? JSON.stringify(body) });
  const del = (f: GitLabHubFixture, key: string, agent: string, fileKey: string) =>
    fetch(`${f.hubUrl}/api/v1/me/credential-files/${agent}/${fileKey}`, { method: 'DELETE', headers: bearer(key) });
  const reveal = (f: GitLabHubFixture, key: string, body: unknown) =>
    fetch(`${f.hubUrl}/api/v1/me/credential-files/reveal`, { method: 'POST', headers: { ...bearer(key), 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const auditOf = async (store: HubStore, action: string): Promise<AuditRow[]> => (await store.listAudit()).filter((row) => row.action === action);

  it('H-rt: odc_ PUT → meta only in the snapshot; odr_ reveal returns identical bytes with one login_file_read row', async () => {
    const f = await fx();
    const alice = await loginViaHttp(f, ALICE.id);
    const res = await put(f, alice.controlKey, 'codex', 'auth.json', { value: CODEX_AUTH, method: 'oauth_file' });
    expect(res.status).toBe(200);
    const text = await res.text();
    const body = JSON.parse(text) as Record<string, unknown>;
    expect(body).toMatchObject({ agent: 'codex', fileKey: 'auth.json', method: 'oauth_file', bytes: Buffer.byteLength(CODEX_AUTH), fingerprintTail: sha(CODEX_AUTH).slice(-4), revision: 1, updatedBy: 'control', disabledReason: null, created: true });
    expect(Object.keys(body).sort()).toEqual(['agent', 'bytes', 'created', 'disabledReason', 'fileKey', 'fingerprintTail', 'method', 'revision', 'updatedAt', 'updatedBy']);
    expect(text).not.toContain('secret-token');
    expect(text).not.toContain(sha(CODEX_AUTH));

    const snap = await settings(f, alice.controlKey);
    expect(snap.credentialFiles).toHaveLength(1);
    expect(Object.keys(snap.credentialFiles[0]!).sort()).toEqual(['agent', 'bytes', 'disabledReason', 'fileKey', 'fingerprintTail', 'method', 'revision', 'updatedAt', 'updatedBy']);
    expect(JSON.stringify(snap)).not.toContain('secret-token');

    const rev = await reveal(f, alice.runtimeKey, { agent: 'codex', purpose: PURPOSE });
    expect(rev.status).toBe(200);
    const revealed = await rev.json() as { files: Record<string, { value: string; fingerprint: string; revision: number; method: string }>; unavailable: string[] };
    expect(revealed.files['auth.json']).toEqual({ value: CODEX_AUTH, fingerprint: sha(CODEX_AUTH), revision: 1, method: 'oauth_file' });
    expect(revealed.unavailable).toEqual([]);
    const reads = await auditOf(f.store, 'login_file_read');
    expect(reads).toHaveLength(1);
    expect(reads[0]!.details).toMatchObject({ agent: 'codex', fileKeys: ['auth.json'], fpTails: { 'auth.json': sha(CODEX_AUTH).slice(-4) }, purpose: 'run', runId: 'r1', agentId: 'codex', daemonInstanceId: 'd1' });
    const sets = await auditOf(f.store, 'login_file_set');
    expect(sets).toHaveLength(1);
    expect(sets[0]!.details).toMatchObject({ agent: 'codex', fileKey: 'auth.json', bytes: Buffer.byteLength(CODEX_AUTH), revision: 1 });
    // A second identical push bumps the revision (updated, not created).
    const again = await (await put(f, alice.controlKey, 'codex', 'auth.json', { value: CODEX_AUTH })).json() as Record<string, unknown>;
    expect(again).toMatchObject({ revision: 2, created: false });
  });

  it('H-gate: odc_ reveal → 403 + reveal_denied; odr_ PUT without expectedRevision → 400; odc_ PUT with purpose → 400', async () => {
    const f = await fx();
    const alice = await loginViaHttp(f, ALICE.id);
    expect((await put(f, alice.controlKey, 'codex', 'auth.json', { value: CODEX_AUTH })).status).toBe(200);
    const denied = await reveal(f, alice.controlKey, { agent: 'codex', purpose: PURPOSE });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: 'runtime_key_required' });
    expect(await auditOf(f.store, 'reveal_denied')).toHaveLength(1);
    expect(await auditOf(f.store, 'login_file_read')).toHaveLength(0);

    const noRev = await put(f, alice.runtimeKey, 'codex', 'auth.json', { value: CODEX_AUTH, purpose: PURPOSE });
    expect(noRev.status).toBe(400);
    const noPurpose = await put(f, alice.runtimeKey, 'codex', 'auth.json', { value: CODEX_AUTH, expectedRevision: 1 });
    expect(noPurpose.status).toBe(400);
    const badKind = await put(f, alice.runtimeKey, 'codex', 'auth.json', { value: CODEX_AUTH, expectedRevision: 1, purpose: { ...PURPOSE, kind: 'media' } });
    expect(badKind.status).toBe(400);
    const controlWithPurpose = await put(f, alice.controlKey, 'codex', 'auth.json', { value: CODEX_AUTH, purpose: PURPOSE });
    expect(controlWithPurpose.status).toBe(400);
    expect((await del(f, alice.runtimeKey, 'codex', 'auth.json')).status).toBe(403);
    // Nothing above changed the row.
    expect((await settings(f, alice.controlKey)).credentialFiles[0]).toMatchObject({ revision: 1 });
  });

  it('H-owner: user B cannot list, reveal or delete A\'s pair', async () => {
    const f = await fx();
    const alice = await loginViaHttp(f, ALICE.id);
    const bob = await loginViaHttp(f, BOB.id);
    expect((await put(f, alice.controlKey, 'codex', 'auth.json', { value: CODEX_AUTH })).status).toBe(200);
    expect((await settings(f, bob.controlKey)).credentialFiles).toEqual([]);
    const rev = await reveal(f, bob.runtimeKey, { agent: 'codex', purpose: PURPOSE });
    expect(rev.status).toBe(200);
    expect(await rev.json()).toEqual({ files: {}, unavailable: [] });
    expect((await del(f, bob.controlKey, 'codex', 'auth.json')).status).toBe(204);
    expect(await auditOf(f.store, 'login_file_delete')).toHaveLength(0);
    expect((await settings(f, alice.controlKey)).credentialFiles).toHaveLength(1);
    const reads = await auditOf(f.store, 'login_file_read');
    expect(reads.filter((r) => r.actorUserId === String(BOB.id))[0]!.details).toMatchObject({ fileKeys: [] });
  });

  it('H-limits: too large / non-JSON / unknown pair / 9th row / 31st PUT', async () => {
    const f = await fx({ credentialFileRate: { put: 12 } });
    const alice = await loginViaHttp(f, ALICE.id);
    const big = await put(f, alice.controlKey, 'codex', 'auth.json', { value: `"${'x'.repeat(65_535)}"` });
    expect(big.status).toBe(400);
    expect(await big.json()).toEqual({ error: 'login_file_too_large' });
    const notJson = await put(f, alice.controlKey, 'codex', 'auth.json', { value: '{nope' });
    expect(notJson.status).toBe(400);
    expect(await notJson.json()).toEqual({ error: 'login_file_not_json' });
    const empty = await put(f, alice.controlKey, 'codex', 'auth.json', { value: '' });
    expect(empty.status).toBe(400);
    for (const [agent, fileKey] of [['copilot', 'auth.json'], ['codex', 'config.toml'], ['codex', 'a%2Fb'], ['claude', 'auth.json']]) {
      const unknown = await put(f, alice.controlKey, agent!, fileKey!, { value: CODEX_AUTH });
      expect(unknown.status, `${agent}/${fileKey}`).toBe(400);
      expect(await unknown.json()).toEqual({ error: 'unknown_login_file' });
    }
    expect(lookupCredentialFile('codex', '..')).toBeNull();
    expect(lookupCredentialFile('codex', 'a/b')).toBeNull();
    const wrongMethod = await put(f, alice.controlKey, 'cursor-agent', 'auth.json', { value: '{}', method: 'config' });
    expect(wrongMethod.status).toBe(400);
    const huge = await put(f, alice.controlKey, 'codex', 'auth.json', null, JSON.stringify({ value: 'x'.repeat(97 * 1024) }));
    expect(huge.status).toBe(413);
    expect(await auditOf(f.store, 'login_file_set')).toHaveLength(0);

    // Quota: the table only has 3 pairs, so the 8-row cap is exercised through the store seam.
    const now = f.clock.now;
    for (let i = 0; i < 8; i += 1) {
      const outcome = await f.store.putUserCredentialFile(
        { userId: String(ALICE.id), agent: 'codex', fileKey: `auth${i}.json`, method: 'oauth_file', valueEnc: Buffer.from('x'), keyId: 'k', bytes: 1, fingerprint: sha(String(i)), updatedBy: 'control' },
        now, null, 8, () => ({}),
      );
      expect(outcome.kind).toBe('ok');
    }
    const ninth = await put(f, alice.controlKey, 'codex', 'auth.json', { value: CODEX_AUTH });
    expect(ninth.status).toBe(409);
    expect(await ninth.json()).toEqual({ error: 'credential_file_quota' });
    for (let i = 0; i < 8; i += 1) await f.store.deleteUserCredentialFile(String(ALICE.id), 'codex', `auth${i}.json`, () => ({}));

    // Rate: the fixture cap is 12/h for odc_ PUT; 1 accepted (ninth counted too) so far.
    let last: Response | null = null;
    for (let i = 0; i < 14; i += 1) last = await put(f, alice.controlKey, 'codex', 'auth.json', { value: CODEX_AUTH });
    expect(last!.status).toBe(429);
    expect(last!.headers.get('retry-after')).toMatch(/^\d+$/);
    const denied = await auditOf(f.store, 'login_file_denied');
    expect(denied).toHaveLength(1);
    expect(denied[0]!.details).toMatchObject({ reason: 'rate_limited', surface: 'put' });
    // The window expires: the clock moves an hour and the next PUT is accepted.
    f.clock.now = new Date(now.getTime() + 61 * 60_000);
    expect((await put(f, alice.controlKey, 'codex', 'auth.json', { value: CODEX_AUTH })).status).toBe(200);
  });

  it('H-cas: stale expectedRevision → 409 with currentRevision + fpTail, row unchanged; match → revision+1, updatedBy run', async () => {
    const f = await fx();
    const alice = await loginViaHttp(f, ALICE.id);
    expect((await put(f, alice.controlKey, 'codex', 'auth.json', { value: CODEX_AUTH })).status).toBe(200);
    const rotated = JSON.stringify({ tokens: { access_token: 'eyJ-secret-token-BETA' }, last_refresh: '2026-09-02T00:00:00Z' });
    const stale = await put(f, alice.runtimeKey, 'codex', 'auth.json', { value: rotated, expectedRevision: 7, purpose: PURPOSE });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: 'login_file_conflict', currentRevision: 1, fpTail: sha(CODEX_AUTH).slice(-4) });
    expect(await auditOf(f.store, 'login_file_conflict')).toHaveLength(1);
    const unchanged = await (await reveal(f, alice.runtimeKey, { agent: 'codex', purpose: PURPOSE })).json() as { files: Record<string, { value: string; revision: number }> };
    expect(unchanged.files['auth.json']!.value).toBe(CODEX_AUTH);
    expect(unchanged.files['auth.json']!.revision).toBe(1);

    const ok = await put(f, alice.runtimeKey, 'codex', 'auth.json', { value: rotated, expectedRevision: 1, purpose: PURPOSE });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ revision: 2, updatedBy: 'run', fingerprintTail: sha(rotated).slice(-4), created: false });
    const wb = await auditOf(f.store, 'login_file_writeback');
    expect(wb).toHaveLength(1);
    expect(wb[0]!.details).toMatchObject({ revision: 2, runId: 'r1', purpose: 'run' });
    expect((await settings(f, alice.controlKey)).credentialFiles[0]).toMatchObject({ revision: 2, updatedBy: 'run' });
    // An odr_ write-back cannot create a row (there is nothing to CAS against).
    const create = await put(f, alice.runtimeKey, 'claude', '.credentials.json', { value: '{"claudeAiOauth":{"accessToken":"a"}}', expectedRevision: 1, purpose: PURPOSE });
    expect(create.status).toBe(409);
  });

  it('H-aad: an envelope copied to another user/pair reads unavailable; user_secrets decrypt byte-identically', async () => {
    const f = await fx();
    const alice = await loginViaHttp(f, ALICE.id);
    const bob = await loginViaHttp(f, BOB.id);
    expect((await put(f, alice.controlKey, 'codex', 'auth.json', { value: CODEX_AUTH })).status).toBe(200);
    const [row] = await f.store.getUserCredentialFiles(String(ALICE.id), 'codex');
    // Same bytes, other owner.
    await f.store.putUserCredentialFile({ userId: String(BOB.id), agent: 'codex', fileKey: 'auth.json', method: 'oauth_file', valueEnc: row!.valueEnc, keyId: row!.keyId, bytes: row!.bytes, fingerprint: row!.fingerprint, updatedBy: 'control' }, f.clock.now, null, 8, () => ({}));
    // Same bytes, same owner, other pair.
    await f.store.putUserCredentialFile({ userId: String(ALICE.id), agent: 'cursor-agent', fileKey: 'auth.json', method: 'oauth_file', valueEnc: row!.valueEnc, keyId: row!.keyId, bytes: row!.bytes, fingerprint: row!.fingerprint, updatedBy: 'control' }, f.clock.now, null, 8, () => ({}));
    const bobRev = await (await reveal(f, bob.runtimeKey, { agent: 'codex', purpose: PURPOSE })).json() as { files: Record<string, unknown>; unavailable: string[] };
    expect(bobRev).toEqual({ files: {}, unavailable: ['auth.json'] });
    const aliceOc = await (await reveal(f, alice.runtimeKey, { agent: 'cursor-agent', purpose: PURPOSE })).json() as { files: Record<string, unknown>; unavailable: string[] };
    expect(aliceOc).toEqual({ files: {}, unavailable: ['auth.json'] });
    const unavailable = await auditOf(f.store, 'login_file_unavailable');
    expect(unavailable).toHaveLength(2);
    expect(unavailable.every((r) => r.details?.reason === 'auth_failed')).toBe(true);

    // The cipher change is invisible to user_secrets: pre-change envelopes (AAD = key_id only) still open.
    const key = randomBytes(32);
    const before = createTokenCipher(key);
    const blob = before.encrypt('sk-legacy-1234abcd');
    expect(createTokenCipher(key).decrypt(blob, before.keyId)).toBe('sk-legacy-1234abcd');
    expect(() => createTokenCipher(key).decrypt(blob, before.keyId, credentialFileContext('u', 'codex', 'auth.json'))).toThrow(/auth_failed/);
  });

  it('H-disabled: disabled_reason set → reveal 409 credential_file_disabled; meta still lists the reason', async () => {
    const f = await fx();
    const alice = await loginViaHttp(f, ALICE.id);
    expect((await put(f, alice.controlKey, 'codex', 'auth.json', { value: CODEX_AUTH })).status).toBe(200);
    expect(await f.store.setUserCredentialFileDisabled(String(ALICE.id), 'codex', 'auth.json', 'owner_blocked')).toBe(true);
    const rev = await reveal(f, alice.runtimeKey, { agent: 'codex', purpose: PURPOSE });
    expect(rev.status).toBe(409);
    expect(await rev.json()).toEqual({ error: 'credential_file_disabled', reason: 'owner_blocked', fileKey: 'auth.json' });
    expect(await auditOf(f.store, 'login_file_read')).toHaveLength(0);
    expect((await settings(f, alice.controlKey)).credentialFiles[0]).toMatchObject({ disabledReason: 'owner_blocked' });
  });

  it('M9: owner revocation (GitLab refresh rejected) disables every login file; odr_ write-back refuses a disabled row; a fresh login re-enables', async () => {
    const f = await fx({ gitlab: { accessTokenTtlS: 60 } });
    const alice = await loginViaHttp(f, ALICE.id);
    expect((await put(f, alice.controlKey, 'codex', 'auth.json', { value: CODEX_AUTH })).status).toBe(200);
    expect((await put(f, alice.controlKey, 'claude', '.credentials.json', { value: '{"claudeAiOauth":{"accessToken":"a"}}' })).status).toBe(200);
    // Owner blocked upstream: the next authenticated request trips the revoke.
    f.clock.now = new Date(f.clock.now.getTime() + 120_000);
    f.gitlab.failRefresh = true;
    f.hub.directory.invalidate(String(ALICE.id));
    expect((await fetch(`${f.hubUrl}/api/v1/workspaces`, { headers: bearer(alice.controlKey) })).status).toBe(401);
    f.gitlab.failRefresh = false;
    const rows = await f.store.listUserCredentialFiles(String(ALICE.id));
    expect(rows.map((r) => [r.agent, r.disabledReason])).toEqual([['claude', 'owner_blocked'], ['codex', 'owner_blocked']]);
    expect((await auditOf(f.store, 'login_file_disabled')).length).toBe(2);
    // A run that materialized before the block cannot overwrite the disabled row (needs a key that still works: log in again as the same account first).
    const again = await loginViaHttp(f, ALICE.id);
    // Fresh login = the owner is back in good standing: rows re-enabled.
    const after = await f.store.listUserCredentialFiles(String(ALICE.id));
    expect(after.every((r) => r.disabledReason === null)).toBe(true);
    // Flip one back to disabled through the store seam and prove the odr_ path refuses it.
    expect(await f.store.setUserCredentialFileDisabled(String(ALICE.id), 'codex', 'auth.json', 'owner_blocked')).toBe(true);
    const wb = await put(f, again.runtimeKey, 'codex', 'auth.json', { value: JSON.stringify({ tokens: { access_token: 'BETA' } }), expectedRevision: 1, purpose: PURPOSE });
    expect(wb.status).toBe(409);
    expect(await wb.json()).toEqual({ error: 'credential_file_disabled', reason: 'owner_blocked', fileKey: 'auth.json' });
    expect((await settings(f, again.controlKey)).credentialFiles.find((r) => r.agent === 'codex')).toMatchObject({ revision: 1, disabledReason: 'owner_blocked' });
    expect(await auditOf(f.store, 'login_file_writeback')).toHaveLength(0);
  });

  it('H-rewrap: key rotation rewraps file rows under their context and they still reveal', async () => {
    const oldKey = randomBytes(32);
    const newKey = randomBytes(32);
    const f = await fx({ cipher: createTokenCipher(oldKey) });
    const alice = await loginViaHttp(f, ALICE.id);
    expect((await put(f, alice.controlKey, 'codex', 'auth.json', { value: CODEX_AUTH })).status).toBe(200);
    expect((await fetch(`${f.hubUrl}/api/v1/me/secrets/OPENAI_API_KEY`, { method: 'PUT', headers: { ...bearer(alice.controlKey), 'content-type': 'application/json' }, body: JSON.stringify({ value: 'sk-rot-1234abcd' }) })).status).toBe(200);
    const rotated = createTokenCipher({ current: newKey, previous: [oldKey] });
    const report = await new SecretRewrapService({ store: f.store, cipher: rotated, now: () => f.clock.now, log: (l) => logs.push(l) })
      .rewrap({ fromKeyIds: 'all-retired', toKeyId: 'current', batch: 10, dryRun: false, source: 'cli' });
    expect(report.perKey[0]).toMatchObject({ before: 2, rewrapped: 2, failed: [], after: 0 });
    expect(report.remaining).toBe(0);
    const [row] = await f.store.getUserCredentialFiles(String(ALICE.id), 'codex');
    expect(row!.keyId).toBe(rotated.keyId);
    expect(rotated.decrypt(row!.valueEnc, row!.keyId, credentialFileContext(String(ALICE.id), 'codex', 'auth.json'))).toBe(CODEX_AUTH);
    // Restart over the same store with only the new key: the row still opens.
    const f2 = await startGitLabHub({ store: storeKind, storeInstance: f.store, gitlabInstance: f.gitlab, cipher: createTokenCipher(newKey), log: (l) => logs.push(l) });
    fixtures.push(f2);
    const rev = await (await reveal(f2, alice.runtimeKey, { agent: 'codex', purpose: PURPOSE })).json() as { files: Record<string, { value: string }> };
    expect(rev.files['auth.json']!.value).toBe(CODEX_AUTH);
  });

  it('H-audit: no audit row or log line carries the plaintext or a JSON brace', async () => {
    const f = await fx();
    const alice = await loginViaHttp(f, ALICE.id);
    expect((await put(f, alice.controlKey, 'codex', 'auth.json', { value: CODEX_AUTH })).status).toBe(200);
    expect((await reveal(f, alice.runtimeKey, { agent: 'codex', purpose: PURPOSE })).status).toBe(200);
    expect((await put(f, alice.runtimeKey, 'codex', 'auth.json', { value: CODEX_AUTH, expectedRevision: 9, purpose: PURPOSE })).status).toBe(409);
    expect((await del(f, alice.controlKey, 'codex', 'auth.json')).status).toBe(204);
    const rows = (await f.store.listAudit()).filter((r) => r.action.startsWith('login_file_'));
    expect(rows.map((r) => r.action).sort()).toEqual(['login_file_conflict', 'login_file_delete', 'login_file_read', 'login_file_set']);
    for (const row of rows) {
      const text = JSON.stringify(row.details ?? {});
      expect(text).not.toContain('secret-token');
      expect(text).not.toContain(sha(CODEX_AUTH));
      for (const value of Object.values(row.details ?? {})) {
        if (typeof value === 'string') expect(value).not.toContain('{');
      }
    }
    expect(logs.join('\n')).not.toContain('secret-token');
  });
});
