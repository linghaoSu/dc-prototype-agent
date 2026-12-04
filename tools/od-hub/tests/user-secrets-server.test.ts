import { afterEach, describe, expect, it } from 'vitest';

import { createHttpGitLabClient } from '../src/server/gitlab.js';
import { createHubServer, type HubServer } from '../src/server/http.js';
import { createTokenCipher } from '../src/server/token-cipher.js';
import type { AuditRow, HubStore } from '../src/server/store.js';
import { ALICE, BOB, GITLAB_CLIENT_ID, GITLAB_CLIENT_SECRET, loginViaHttp, startGitLabHub, type GitLabHubFixture } from './helpers/gitlab-hub.js';

/**
 * F11a/F11b §2 wire contract for the five per-user settings/secrets routes,
 * per HubStore implementation. Invariants S1-S7 (http.ts route-group comment).
 */
const FIXED_SORTED = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CODEX_API_KEY', 'CURSOR_API_KEY', 'GITLAB_ACCESS_TOKEN', 'OPENAI_API_KEY'];
const DEFAULT_DOC = { schemaVersion: 1, agentEnv: {}, agentModels: {}, byokProfiles: [] };
const PURPOSE = { kind: 'run', runId: 'r1', daemonInstanceId: 'd1', agentId: 'claude' };

describe.each([['sqlite'], ['memory']] as const)('user settings and secrets over HTTP (%s)', (storeKind) => {
  const fixtures: GitLabHubFixture[] = [];
  const logs: string[] = [];
  const extraHubs: HubServer[] = [];

  afterEach(async () => {
    for (const hub of extraHubs.splice(0)) await hub.close().catch(() => {});
    for (const f of fixtures.splice(0)) await f.close();
    logs.length = 0;
  });

  async function fx(): Promise<GitLabHubFixture> {
    const f = await startGitLabHub({ store: storeKind, log: (line) => logs.push(line) });
    fixtures.push(f);
    return f;
  }

  const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
  const getSettings = (f: { hubUrl: string }, key: string) => fetch(`${f.hubUrl}/api/v1/me/settings`, { headers: bearer(key) });
  const putSettings = (f: { hubUrl: string }, key: string, body: unknown, raw?: string) =>
    fetch(`${f.hubUrl}/api/v1/me/settings`, { method: 'PUT', headers: { ...bearer(key), 'content-type': 'application/json' }, body: raw ?? JSON.stringify(body) });
  const putSecret = (f: { hubUrl: string }, key: string, name: string, body: unknown, raw?: string) =>
    fetch(`${f.hubUrl}/api/v1/me/secrets/${name}`, { method: 'PUT', headers: { ...bearer(key), 'content-type': 'application/json' }, body: raw ?? JSON.stringify(body) });
  const deleteSecret = (f: { hubUrl: string }, key: string, name: string) =>
    fetch(`${f.hubUrl}/api/v1/me/secrets/${name}`, { method: 'DELETE', headers: bearer(key) });
  const reveal = (f: { hubUrl: string }, key: string, body: unknown, raw?: string) =>
    fetch(`${f.hubUrl}/api/v1/me/secrets/reveal`, { method: 'POST', headers: { ...bearer(key), 'content-type': 'application/json' }, body: raw ?? JSON.stringify(body) });
  const auditOf = async (store: HubStore, action: string): Promise<AuditRow[]> => (await store.listAudit()).filter((row) => row.action === action);

  it('1. GET /me/settings answers the default document for both key kinds and never calls GitLab (S3)', async () => {
    const f = await fx();
    const alice = await loginViaHttp(f, ALICE.id);
    const res = await getSettings(f, alice.controlKey);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.json() as Record<string, unknown>;
    expect(body).toEqual({
      settings: DEFAULT_DOC,
      revision: 0,
      updatedAt: null,
      secrets: [],
      catalog: { fixed: FIXED_SORTED, prefixes: ['BYOK_API_KEY:', 'MEDIA_API_KEY:'], idPattern: '^[a-z0-9-]{1,32}$' },
      credentialFiles: [],
    });
    expect((await getSettings(f, alice.runtimeKey)).status).toBe(200);
    expect((await getSettings(f, 'odc_nope')).status).toBe(401);
    // GitLab dead: the route still answers.
    const before = f.gitlab.requests.length;
    await f.gitlab.stop();
    expect((await getSettings(f, alice.controlKey)).status).toBe(200);
    expect((await getSettings(f, alice.runtimeKey)).status).toBe(200);
    expect((await putSecret(f, alice.controlKey, 'OPENAI_API_KEY', { value: 'sk-offline-1234' })).status).toBe(200);
    expect((await reveal(f, alice.runtimeKey, { names: ['OPENAI_API_KEY'], purpose: PURPOSE })).status).toBe(200);
    expect((await deleteSecret(f, alice.controlKey, 'OPENAI_API_KEY')).status).toBe(204);
    expect((await putSettings(f, alice.controlKey, { settings: DEFAULT_DOC, revision: 0 })).status).toBe(200);
    expect(f.gitlab.requests.length).toBe(before);
    await f.gitlab.start();
  });

  it('2. PUT /me/secrets/:name stores a value, returns meta only, and leaks the plaintext nowhere (S1)', async () => {
    const f = await fx();
    const alice = await loginViaHttp(f, ALICE.id);
    const res = await putSecret(f, alice.controlKey, 'ANTHROPIC_API_KEY', { value: 'sk-test-1234abcd' });
    expect(res.status).toBe(200);
    const text = await res.text();
    const body = JSON.parse(text) as Record<string, unknown>;
    expect(body).toMatchObject({ name: 'ANTHROPIC_API_KEY', tail: 'abcd', created: true });
    expect(Object.keys(body).sort()).toEqual(['created', 'createdAt', 'name', 'tail', 'updatedAt']);
    expect(typeof body.createdAt).toBe('string');
    expect(body.updatedAt).toBe(body.createdAt);
    expect(text).not.toContain('sk-test');
    const audits = await auditOf(f.store, 'secret_set');
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorUserId: '101', target: 'ANTHROPIC_API_KEY', details: { name: 'ANTHROPIC_API_KEY', tail: 'abcd', created: true } });
    expect(typeof audits[0]!.details?.keyId).toBe('string');
    expect(JSON.stringify(await f.store.listAudit())).not.toContain('sk-test');
    expect(logs.join('\n')).not.toContain('sk-test');

    // Listed in GET with the meta shape.
    const listed = (await (await getSettings(f, alice.controlKey)).json()) as { secrets: Array<Record<string, unknown>> };
    expect(listed.secrets).toHaveLength(1);
    expect(Object.keys(listed.secrets[0]!).sort()).toEqual(['createdAt', 'name', 'tail', 'updatedAt']);
    expect(listed.secrets[0]).toMatchObject({ name: 'ANTHROPIC_API_KEY', tail: 'abcd' });

    // Key kind (S2) and name grammar.
    const runtime = await putSecret(f, alice.runtimeKey, 'ANTHROPIC_API_KEY', { value: 'sk-x-12345678' });
    expect(runtime.status).toBe(403);
    expect(await runtime.json()).toEqual({ error: 'control_key_required' });
    const badName = await putSecret(f, alice.controlKey, 'FOO', { value: 'sk-x-12345678' });
    expect(badName.status).toBe(400);
    expect(await badName.json()).toEqual({ error: 'invalid_secret_name' });
    // Values.
    for (const value of ['', 'x'.repeat(4097), 'a\nb', 42, null, undefined]) {
      const bad = await putSecret(f, alice.controlKey, 'OPENAI_API_KEY', value === undefined ? {} : { value });
      expect(bad.status).toBe(400);
      expect(await bad.json()).toEqual({ error: 'invalid_secret_value' });
    }
    const big = await putSecret(f, alice.controlKey, 'OPENAI_API_KEY', null, JSON.stringify({ value: 'x'.repeat(9 * 1024) }));
    expect(big.status).toBe(413);
    expect(await big.json()).toEqual({ error: 'payload_too_large' });
    const notJson = await putSecret(f, alice.controlKey, 'OPENAI_API_KEY', null, '{nope');
    expect(notJson.status).toBe(400);
    expect(await notJson.json()).toEqual({ error: 'invalid_json' });
    // No trimming: a 4096-char value is accepted as-is.
    expect((await putSecret(f, alice.controlKey, 'OPENAI_API_KEY', { value: 'y'.repeat(4096) })).status).toBe(200);

    // Update keeps createdAt, bumps updatedAt.
    f.clock.now = new Date(f.clock.now.getTime() + 60_000);
    const update = await putSecret(f, alice.controlKey, 'ANTHROPIC_API_KEY', { value: 'sk-test-9999wxyz' });
    expect(update.status).toBe(200);
    const updated = await update.json() as Record<string, unknown>;
    expect(updated).toMatchObject({ created: false, tail: 'wxyz', createdAt: body.createdAt });
    expect(updated.updatedAt).not.toBe(body.createdAt);
    // Short value: no tail.
    const short = await putSecret(f, alice.controlKey, 'CODEX_API_KEY', { value: '1234567' });
    expect(await short.json()).toMatchObject({ tail: '', created: true });
    // Encoded colon in the path.
    const byok = await putSecret(f, alice.controlKey, 'BYOK_API_KEY%3Aacme', { value: 'byok-secret-0001' });
    expect(byok.status).toBe(200);
    expect(await byok.json()).toMatchObject({ name: 'BYOK_API_KEY:acme', tail: '0001' });
    const listedAll = (await (await getSettings(f, alice.controlKey)).json()) as { secrets: Array<{ name: string }> };
    expect(listedAll.secrets.map((s) => s.name)).toEqual(['ANTHROPIC_API_KEY', 'BYOK_API_KEY:acme', 'CODEX_API_KEY', 'OPENAI_API_KEY']);
    // Every secret_set row carries the audit ip/userAgent columns and no value.
    for (const row of await auditOf(f.store, 'secret_set')) expect(JSON.stringify(row)).not.toMatch(/sk-test|byok-secret|1234567/);
  });

  it('3. reveal returns values for odr_, marks missing names not_set, and writes exactly one secret_read (S5)', async () => {
    const f = await fx();
    const alice = await loginViaHttp(f, ALICE.id);
    await putSecret(f, alice.controlKey, 'ANTHROPIC_API_KEY', { value: 'sk-test-1234abcd' });
    const res = await reveal(f, alice.runtimeKey, { names: ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY'], purpose: PURPOSE });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({
      values: { ANTHROPIC_API_KEY: 'sk-test-1234abcd' },
      unavailable: ['OPENAI_API_KEY'],
      reasons: { OPENAI_API_KEY: 'not_set' },
    });
    const reads = await auditOf(f.store, 'secret_read');
    expect(reads).toHaveLength(1);
    const runtimeKeyId = (await f.store.authenticate(alice.runtimeKey, f.clock.now))!.apiKey.id;
    expect(reads[0]).toMatchObject({ actorUserId: '101', target: runtimeKeyId, workspaceId: null });
    expect(reads[0]!.details).toEqual({
      names: ['ANTHROPIC_API_KEY'],
      tails: { ANTHROPIC_API_KEY: 'abcd' },
      unavailable: ['OPENAI_API_KEY'],
      reasons: { OPENAI_API_KEY: 'not_set' },
      purpose: 'run',
      runId: 'r1',
      daemonInstanceId: 'd1',
      agentId: 'claude',
      keyId: runtimeKeyId,
    });
    expect(JSON.stringify(reads)).not.toContain('sk-test');
    expect(await auditOf(f.store, 'secret_unavailable')).toEqual([]);
    expect(logs.join('\n')).not.toContain('sk-test');
    // An all-not_set reveal is still audited (open question 1: yes).
    const empty = await reveal(f, alice.runtimeKey, { names: ['CODEX_API_KEY'], purpose: { kind: 'sync', daemonInstanceId: 'd1' } });
    expect(await empty.json()).toEqual({ values: {}, unavailable: ['CODEX_API_KEY'], reasons: { CODEX_API_KEY: 'not_set' } });
    const reads2 = await auditOf(f.store, 'secret_read');
    expect(reads2).toHaveLength(2);
    expect(reads2[1]!.details).toMatchObject({ names: [], tails: {}, purpose: 'sync', daemonInstanceId: 'd1' });
    expect(reads2[1]!.details).not.toHaveProperty('runId');
  });

  it('4. reveal with an odc_ key is 403 runtime_key_required + reveal_denied; another user sees not_set (S2)', async () => {
    const f = await fx();
    const alice = await loginViaHttp(f, ALICE.id);
    const bob = await loginViaHttp(f, BOB.id);
    await putSecret(f, alice.controlKey, 'ANTHROPIC_API_KEY', { value: 'sk-test-1234abcd' });
    const denied = await reveal(f, alice.controlKey, { names: ['ANTHROPIC_API_KEY'], purpose: PURPOSE });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: 'runtime_key_required' });
    const controlKeyId = (await f.store.authenticate(alice.controlKey, f.clock.now))!.apiKey.id;
    const deniedAudit = await auditOf(f.store, 'reveal_denied');
    expect(deniedAudit).toHaveLength(1);
    expect(deniedAudit[0]).toMatchObject({ actorUserId: '101', target: controlKeyId, details: { reason: 'control_key', keyId: controlKeyId, kind: 'control' } });
    expect(await auditOf(f.store, 'secret_read')).toEqual([]);
    // Denied even with a malformed body: the gate runs before parsing.
    const deniedBad = await reveal(f, alice.controlKey, null, '{nope');
    expect(deniedBad.status).toBe(403);
    expect(await auditOf(f.store, 'reveal_denied')).toHaveLength(2);

    const other = await reveal(f, bob.runtimeKey, { names: ['ANTHROPIC_API_KEY'], purpose: PURPOSE });
    expect(other.status).toBe(200);
    expect(await other.json()).toEqual({ values: {}, unavailable: ['ANTHROPIC_API_KEY'], reasons: { ANTHROPIC_API_KEY: 'not_set' } });
    const bobList = (await (await getSettings(f, bob.controlKey)).json()) as { secrets: unknown[] };
    expect(bobList.secrets).toEqual([]);
    expect((await reveal(f, 'odr_nope', { names: ['ANTHROPIC_API_KEY'], purpose: PURPOSE })).status).toBe(401);
  });

  it('5. reveal shape validation', async () => {
    const f = await fx();
    const alice = await loginViaHttp(f, ALICE.id);
    const many = await reveal(f, alice.runtimeKey, { names: Array.from({ length: 33 }, (_, i) => `BYOK_API_KEY:p${i}`), purpose: PURPOSE });
    expect(many.status).toBe(400);
    expect(await many.json()).toEqual({ error: 'invalid_request' });
    const bogus = await reveal(f, alice.runtimeKey, { names: ['ANTHROPIC_API_KEY', 'BOGUS'], purpose: PURPOSE });
    expect(bogus.status).toBe(400);
    expect(await bogus.json()).toEqual({ error: 'invalid_secret_name', names: ['BOGUS'] });
    const noDaemon = await reveal(f, alice.runtimeKey, { names: ['ANTHROPIC_API_KEY'], purpose: { kind: 'run' } });
    expect(noDaemon.status).toBe(400);
    expect(await noDaemon.json()).toEqual({ error: 'invalid_request' });
    const evil = await reveal(f, alice.runtimeKey, { names: ['ANTHROPIC_API_KEY'], purpose: { kind: 'evil', daemonInstanceId: 'd1' } });
    expect(evil.status).toBe(400);
    expect(await evil.json()).toEqual({ error: 'invalid_request' });
    const noNames = await reveal(f, alice.runtimeKey, { purpose: PURPOSE });
    expect(await noNames.json()).toEqual({ error: 'invalid_request' });
    const big = await reveal(f, alice.runtimeKey, null, JSON.stringify({ names: ['ANTHROPIC_API_KEY'], purpose: { ...PURPOSE, pad: 'x'.repeat(5 * 1024) } }));
    expect(big.status).toBe(413);
    expect(await big.json()).toEqual({ error: 'payload_too_large' });
    const notJson = await reveal(f, alice.runtimeKey, null, '[1]');
    expect(notJson.status).toBe(400);
    expect(await notJson.json()).toEqual({ error: 'invalid_json' });
    // `reveal` is not a secret name: PUT /me/secrets/reveal hits the :name route.
    const putReveal = await putSecret(f, alice.controlKey, 'reveal', { value: 'sk-x-12345678' });
    expect(putReveal.status).toBe(400);
    expect(await putReveal.json()).toEqual({ error: 'invalid_secret_name' });
    const memory = await reveal(f, alice.runtimeKey, { names: ['MEDIA_API_KEY:fal'], purpose: { kind: 'memory', daemonInstanceId: 'd1' } });
    expect(memory.status).toBe(200);
    expect(await memory.json()).toEqual({ values: {}, unavailable: ['MEDIA_API_KEY:fal'], reasons: { 'MEDIA_API_KEY:fal': 'not_set' } });
    // Nothing was revealed and no secret_read was written for refused requests (one for the memory call).
    expect(await auditOf(f.store, 'secret_read')).toHaveLength(1);
  });

  it('6. a row the cipher cannot open is soft-unavailable, audited, and revokes nothing (S4)', async () => {
    const f = await fx();
    const alice = await loginViaHttp(f, ALICE.id);
    await putSecret(f, alice.controlKey, 'ANTHROPIC_API_KEY', { value: 'sk-test-1234abcd' });
    await putSecret(f, alice.controlKey, 'OPENAI_API_KEY', { value: 'sk-open-5678efgh' });
    const kA = f.config.tokenEncKey!;
    const kB = Buffer.alloc(32, 0xbb);
    const idA = createTokenCipher(kA).keyId;
    const gitlab = createHttpGitLabClient({ baseUrl: f.gitlab.url, clientId: GITLAB_CLIENT_ID, clientSecret: GITLAB_CLIENT_SECRET });
    const restart = async (cipher: ReturnType<typeof createTokenCipher>) => {
      const hub = createHubServer({ store: f.store, config: f.config, gitlab, cipher, now: () => f.clock.now, log: (line) => logs.push(line) });
      extraHubs.push(hub);
      return { hubUrl: (await hub.listen(0)).url, hub };
    };

    // Key A retired without being listed as previous: unknown_key.
    const only = await restart(createTokenCipher({ current: kB }));
    const res = await reveal(only, alice.runtimeKey, { names: ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'CODEX_API_KEY'], purpose: PURPOSE });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      values: {},
      unavailable: ['ANTHROPIC_API_KEY', 'CODEX_API_KEY', 'OPENAI_API_KEY'],
      reasons: { ANTHROPIC_API_KEY: 'unavailable', CODEX_API_KEY: 'not_set', OPENAI_API_KEY: 'unavailable' },
    });
    const unavailable = await auditOf(f.store, 'secret_unavailable');
    expect(unavailable).toHaveLength(2);
    expect(unavailable.map((row) => row.target).sort()).toEqual(['ANTHROPIC_API_KEY', 'OPENAI_API_KEY']);
    for (const row of unavailable) {
      expect(row.details).toEqual({ name: row.target, keyId: idA, reason: 'unknown_key', purpose: 'run', daemonInstanceId: 'd1' });
      expect(row.actorUserId).toBe('101');
    }
    const reads = await auditOf(f.store, 'secret_read');
    expect(reads).toHaveLength(1);
    expect(reads[0]!.details).toMatchObject({ names: [], unavailable: ['ANTHROPIC_API_KEY', 'CODEX_API_KEY', 'OPENAI_API_KEY'], reasons: { ANTHROPIC_API_KEY: 'unavailable', CODEX_API_KEY: 'not_set', OPENAI_API_KEY: 'unavailable' } });
    expect(logs.filter((line) => line.includes('secret_unavailable'))).toHaveLength(2);
    expect(logs.join('\n')).toContain(`name=ANTHROPIC_API_KEY keyId=${idA} reason=unknown_key`);
    expect(logs.join('\n')).not.toContain('sk-test');
    // Keys survive: nothing was revoked.
    expect((await getSettings(only, alice.runtimeKey)).status).toBe(200);
    expect((await getSettings(only, alice.controlKey)).status).toBe(200);
    expect(await f.store.authenticate(alice.runtimeKey, f.clock.now)).not.toBeNull();
    // A fresh write goes under the new key and is readable.
    expect((await putSecret(only, alice.controlKey, 'CODEX_API_KEY', { value: 'codex-new-9999' })).status).toBe(200);
    expect(((await (await reveal(only, alice.runtimeKey, { names: ['CODEX_API_KEY'], purpose: PURPOSE })).json()) as { values: Record<string, string> }).values).toEqual({ CODEX_API_KEY: 'codex-new-9999' });
    await only.hub.close();

    // Rotation done right: A listed as previous, both old and new rows open.
    const both = await restart(createTokenCipher({ current: kB, previous: [kA] }));
    const rotated = await reveal(both, alice.runtimeKey, { names: ['ANTHROPIC_API_KEY', 'CODEX_API_KEY'], purpose: PURPOSE });
    expect(await rotated.json()).toEqual({ values: { ANTHROPIC_API_KEY: 'sk-test-1234abcd', CODEX_API_KEY: 'codex-new-9999' }, unavailable: [], reasons: {} });
    expect(await auditOf(f.store, 'secret_unavailable')).toHaveLength(2);

    // Corrupt one ciphertext byte directly in the store: same key id, so auth_failed.
    const [row] = await f.store.getUserSecrets('101', ['OPENAI_API_KEY']);
    const corrupted = Buffer.from(row!.valueEnc);
    corrupted[corrupted.length - 1] = corrupted[corrupted.length - 1]! ^ 0x01;
    await f.store.putUserSecret({ userId: '101', name: 'OPENAI_API_KEY', valueEnc: corrupted, keyId: row!.keyId, tail: row!.tail }, f.clock.now, () => ({}));
    const corruptRes = await reveal(both, alice.runtimeKey, { names: ['OPENAI_API_KEY'], purpose: PURPOSE });
    expect(await corruptRes.json()).toEqual({ values: {}, unavailable: ['OPENAI_API_KEY'], reasons: { OPENAI_API_KEY: 'unavailable' } });
    const afterCorrupt = await auditOf(f.store, 'secret_unavailable');
    expect(afterCorrupt).toHaveLength(3);
    expect(afterCorrupt[2]!.details).toMatchObject({ name: 'OPENAI_API_KEY', keyId: idA, reason: 'auth_failed' });
    // Store is also mangled by a too-short envelope: malformed.
    await f.store.putUserSecret({ userId: '101', name: 'OPENAI_API_KEY', valueEnc: Buffer.alloc(5), keyId: row!.keyId, tail: '' }, f.clock.now, () => ({}));
    await reveal(both, alice.runtimeKey, { names: ['OPENAI_API_KEY'], purpose: PURPOSE });
    expect((await auditOf(f.store, 'secret_unavailable'))[3]!.details).toMatchObject({ reason: 'malformed' });
    await both.hub.close();
  });

  it('6b. a real hub restart over the same store with a rotated key: unknown_key -> not_set + secret_unavailable, previous-key recovery, nothing revoked (S4)', async () => {
    const first = await fx();
    const alice = await loginViaHttp(first, ALICE.id);
    await putSecret(first, alice.controlKey, 'ANTHROPIC_API_KEY', { value: 'sk-test-1234abcd' });
    await putSecret(first, alice.controlKey, 'OPENAI_API_KEY', { value: 'sk-open-5678efgh' });
    const kA = first.config.tokenEncKey!;
    const kB = Buffer.alloc(32, 9);
    const idA = createTokenCipher(kA).keyId;
    expect((await first.store.listUserSecrets('101')).every((m) => m.keyId === idA)).toBe(true);

    // Restart: same store, same GitLab, a cipher that does not know key A.
    await first.hub.close();
    const rotated = await startGitLabHub({ store: storeKind, storeInstance: first.store, gitlabInstance: first.gitlab, cipher: createTokenCipher({ current: kB }), log: (line) => logs.push(line) });
    fixtures.push(rotated);
    const res = await reveal(rotated, alice.runtimeKey, { names: ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'CODEX_API_KEY'], purpose: PURPOSE });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      values: {},
      unavailable: ['ANTHROPIC_API_KEY', 'CODEX_API_KEY', 'OPENAI_API_KEY'],
      reasons: { ANTHROPIC_API_KEY: 'unavailable', CODEX_API_KEY: 'not_set', OPENAI_API_KEY: 'unavailable' },
    });
    const unavailable = await auditOf(rotated.store, 'secret_unavailable');
    expect(unavailable).toHaveLength(2);
    expect(unavailable.map((row) => row.target).sort()).toEqual(['ANTHROPIC_API_KEY', 'OPENAI_API_KEY']);
    for (const row of unavailable) expect(row.details).toMatchObject({ keyId: idA, reason: 'unknown_key', purpose: 'run' });
    expect(logs.join('\n')).not.toContain('sk-test');
    // Nothing revoked: both key kinds and the stored grant still authenticate after the restart.
    expect((await getSettings(rotated, alice.runtimeKey)).status).toBe(200);
    expect((await getSettings(rotated, alice.controlKey)).status).toBe(200);
    expect(await rotated.store.authenticate(alice.runtimeKey, rotated.clock.now)).not.toBeNull();
    expect(await rotated.store.authenticate(alice.controlKey, rotated.clock.now)).not.toBeNull();
    // A new write goes under key B and is readable while the old rows stay unavailable.
    expect((await putSecret(rotated, alice.controlKey, 'CODEX_API_KEY', { value: 'codex-new-9999' })).status).toBe(200);
    expect(await (await reveal(rotated, alice.runtimeKey, { names: ['ANTHROPIC_API_KEY', 'CODEX_API_KEY'], purpose: PURPOSE })).json())
      .toEqual({ values: { CODEX_API_KEY: 'codex-new-9999' }, unavailable: ['ANTHROPIC_API_KEY'], reasons: { ANTHROPIC_API_KEY: 'unavailable' } });

    // Restart again with A listed as previous: every row opens.
    await rotated.hub.close();
    const recovered = await startGitLabHub({ store: storeKind, storeInstance: first.store, gitlabInstance: first.gitlab, cipher: createTokenCipher({ current: kB, previous: [kA] }) });
    fixtures.push(recovered);
    expect(await (await reveal(recovered, alice.runtimeKey, { names: ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'CODEX_API_KEY'], purpose: PURPOSE })).json())
      .toEqual({ values: { ANTHROPIC_API_KEY: 'sk-test-1234abcd', CODEX_API_KEY: 'codex-new-9999', OPENAI_API_KEY: 'sk-open-5678efgh' }, unavailable: [], reasons: {} });
    expect(await auditOf(recovered.store, 'secret_unavailable')).toHaveLength(3);
  });

  it('7. DELETE /me/secrets/:name is idempotent and audited only when a row existed', async () => {
    const f = await fx();
    const alice = await loginViaHttp(f, ALICE.id);
    await putSecret(f, alice.controlKey, 'ANTHROPIC_API_KEY', { value: 'sk-test-1234abcd' });
    const res = await deleteSecret(f, alice.controlKey, 'ANTHROPIC_API_KEY');
    expect(res.status).toBe(204);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.text()).toBe('');
    const deletes = await auditOf(f.store, 'secret_delete');
    expect(deletes).toHaveLength(1);
    expect(deletes[0]).toMatchObject({ actorUserId: '101', target: 'ANTHROPIC_API_KEY', details: { name: 'ANTHROPIC_API_KEY', tail: 'abcd' } });
    expect((await deleteSecret(f, alice.controlKey, 'ANTHROPIC_API_KEY')).status).toBe(204);
    expect(await auditOf(f.store, 'secret_delete')).toHaveLength(1);
    const listed = (await (await getSettings(f, alice.controlKey)).json()) as { secrets: unknown[] };
    expect(listed.secrets).toEqual([]);
    const bad = await deleteSecret(f, alice.controlKey, 'nope');
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: 'invalid_secret_name' });
    const runtime = await deleteSecret(f, alice.runtimeKey, 'ANTHROPIC_API_KEY');
    expect(runtime.status).toBe(403);
    expect(await runtime.json()).toEqual({ error: 'control_key_required' });
    // Gate before body: a runtime key with a large body is refused without the hub draining it.
    const gated = await fetch(`${f.hubUrl}/api/v1/me/secrets/ANTHROPIC_API_KEY`, {
      method: 'DELETE',
      headers: { ...bearer(alice.runtimeKey), 'content-type': 'application/octet-stream' },
      body: new Uint8Array(6 * 1024 * 1024),
    });
    expect(gated.status).toBe(403);
    expect(await gated.json()).toEqual({ error: 'control_key_required' });
    // Deleting BYOK secret with an encoded colon.
    await putSecret(f, alice.controlKey, 'BYOK_API_KEY%3Aacme', { value: 'byok-secret-0001' });
    expect((await deleteSecret(f, alice.controlKey, 'BYOK_API_KEY%3Aacme')).status).toBe(204);
    expect((await auditOf(f.store, 'secret_delete'))[1]!.target).toBe('BYOK_API_KEY:acme');
  });

  it('8. PUT /me/settings: CAS on revision, validation codes with paths, body never echoed (S6, S7)', async () => {
    const f = await fx();
    const alice = await loginViaHttp(f, ALICE.id);
    const doc = { ...DEFAULT_DOC, agentEnv: { claude: { ANTHROPIC_BASE_URL: 'https://proxy.example.test' }, codex: { OPENAI_BASE_URL: 'https://oai.example.test' } }, byokProfiles: [{ id: 'acme', label: 'Acme', protocol: 'anthropic', baseUrl: 'https://acme.test', model: 'm', requiresApiKey: true }] };
    const first = await putSettings(f, alice.controlKey, { settings: doc, revision: 0 });
    expect(first.status).toBe(200);
    const firstBody = await first.json() as { revision: number; updatedAt: string };
    expect(firstBody.revision).toBe(1);
    expect(firstBody.updatedAt).toBe(f.clock.now.toISOString());
    expect(Object.keys(firstBody).sort()).toEqual(['revision', 'updatedAt']);

    const stale = await putSettings(f, alice.controlKey, { settings: doc, revision: 0 });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: 'resource_version_conflict', revision: 1 });

    const second = await putSettings(f, alice.controlKey, { settings: { ...doc, defaultAgentId: 'claude' }, revision: 1 });
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ revision: 2 });
    const got = (await (await getSettings(f, alice.controlKey)).json()) as { settings: unknown; revision: number; updatedAt: string | null };
    expect(got.revision).toBe(2);
    expect(got.updatedAt).toBe(f.clock.now.toISOString());
    expect(got.settings).toEqual({ ...doc, defaultAgentId: 'claude' });
    // Runtime key may read.
    expect(((await (await getSettings(f, alice.runtimeKey)).json()) as { revision: number }).revision).toBe(2);

    const puts = await auditOf(f.store, 'settings_put');
    expect(puts).toHaveLength(2);
    expect(puts[0]!.details).toEqual({ revision: 1, byokProfileIds: ['acme'], agentEnvKeys: ['claude.ANTHROPIC_BASE_URL', 'codex.OPENAI_BASE_URL'] });
    expect(puts[1]!.details).toMatchObject({ revision: 2 });
    expect(JSON.stringify(puts)).not.toContain('proxy.example.test');

    const secret = await putSettings(f, alice.controlKey, { settings: { ...DEFAULT_DOC, agentEnv: { claude: { ANTHROPIC_API_KEY: 'sk-leak-1234' } } }, revision: 2 });
    expect(secret.status).toBe(400);
    const secretText = await secret.text();
    expect(JSON.parse(secretText)).toEqual({ error: 'settings_contains_secret', path: 'agentEnv.claude.ANTHROPIC_API_KEY' });
    expect(secretText).not.toContain('sk-leak');
    // S7 over the opaque agentModels subtree, at any depth.
    for (const [prefs, path] of [
      [{ ANTHROPIC_API_KEY: 'sk-leak-1234' }, 'agentModels.claude.ANTHROPIC_API_KEY'],
      [{ apiKey: 'sk-leak-1234' }, 'agentModels.claude.apiKey'],
      [{ nested: { ANTHROPIC_API_KEY: 'sk-leak-1234' } }, 'agentModels.claude.nested.ANTHROPIC_API_KEY'],
    ] as const) {
      const smuggled = await putSettings(f, alice.controlKey, { settings: { ...DEFAULT_DOC, agentModels: { claude: prefs } }, revision: 2 });
      expect(smuggled.status).toBe(400);
      const text = await smuggled.text();
      expect(JSON.parse(text)).toEqual({ error: 'settings_contains_secret', path });
      expect(text).not.toContain('sk-leak');
    }
    const queryLeak = await putSettings(f, alice.controlKey, { settings: { ...DEFAULT_DOC, agentEnv: { claude: { ANTHROPIC_BASE_URL: 'https://x/?key=sk-leak-1234' } } }, revision: 2 });
    expect(await queryLeak.json()).toEqual({ error: 'settings_contains_secret', path: 'agentEnv.claude.ANTHROPIC_BASE_URL' });
    const invalid = await putSettings(f, alice.controlKey, { settings: { ...DEFAULT_DOC, bogus: 1 }, revision: 2 });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ error: 'invalid_settings', path: 'bogus' });
    for (const revision of ['1', -1, 1.5, undefined, Number.MAX_SAFE_INTEGER + 2]) {
      const badRev = await putSettings(f, alice.controlKey, revision === undefined ? { settings: DEFAULT_DOC } : { settings: DEFAULT_DOC, revision });
      expect(badRev.status).toBe(400);
      expect(await badRev.json()).toEqual({ error: 'invalid_revision' });
    }
    // Revision is checked before the document.
    const revFirst = await putSettings(f, alice.controlKey, { settings: { bogus: 1 } });
    expect(await revFirst.json()).toEqual({ error: 'invalid_revision' });
    const runtime = await putSettings(f, alice.runtimeKey, { settings: DEFAULT_DOC, revision: 2 });
    expect(runtime.status).toBe(403);
    expect(await runtime.json()).toEqual({ error: 'control_key_required' });
    const huge = await putSettings(f, alice.controlKey, null, JSON.stringify({ settings: { ...DEFAULT_DOC, agentModels: { a: { x: 'y'.repeat(70 * 1024) } } }, revision: 2 }));
    expect(huge.status).toBe(413);
    // Still at revision 2 with the stored doc intact; validation failures write no audit.
    expect(((await (await getSettings(f, alice.controlKey)).json()) as { revision: number }).revision).toBe(2);
    expect(await auditOf(f.store, 'settings_put')).toHaveLength(2);
    // A stored doc that no longer validates is still served (never 500 a GET).
    await f.store.putUserSettings('101', '{"schemaVersion":1,"legacy":true}', 2, f.clock.now, () => ({}));
    const legacy = await getSettings(f, alice.controlKey);
    expect(legacy.status).toBe(200);
    expect(((await legacy.json()) as { settings: unknown; revision: number }).settings).toEqual({ schemaVersion: 1, legacy: true });
    expect(logs.some((line) => line.includes('settings') && line.includes('101'))).toBe(true);
  });

  it('9. GET /api/v1/admin/audit?action=secret_read returns the caller\'s own reveal rows', async () => {
    const f = await fx();
    const alice = await loginViaHttp(f, ALICE.id);
    await putSecret(f, alice.controlKey, 'ANTHROPIC_API_KEY', { value: 'sk-test-1234abcd' });
    await reveal(f, alice.runtimeKey, { names: ['ANTHROPIC_API_KEY'], purpose: PURPOSE });
    const res = await fetch(`${f.hubUrl}/api/v1/admin/audit?action=secret_read`, { headers: bearer(alice.controlKey) });
    expect(res.status).toBe(200);
    const body = await res.json() as { events: Array<{ action: string; workspaceId: string | null; details: Record<string, unknown> }> };
    expect(body.events).toHaveLength(1);
    expect(body.events[0]).toMatchObject({ action: 'secret_read', workspaceId: null });
    expect(body.events[0]!.details.tails).toEqual({ ANTHROPIC_API_KEY: 'abcd' });
    expect(JSON.stringify(body)).not.toContain('sk-test');
    const sets = await fetch(`${f.hubUrl}/api/v1/admin/audit?action=secret_set`, { headers: bearer(alice.controlKey) });
    expect(((await sets.json()) as { events: unknown[] }).events).toHaveLength(1);
  });

  it('10. a malformed percent-escape in a path parameter is 400 invalid_request, not 500', async () => {
    const f = await fx();
    const alice = await loginViaHttp(f, ALICE.id);
    const res = await fetch(`${f.hubUrl}/api/v1/me/secrets/%E0%A4%A`, { method: 'PUT', headers: { ...bearer(alice.controlKey), 'content-type': 'application/json' }, body: '{"value":"sk-x-12345678"}' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_request' });
    const keys = await fetch(`${f.hubUrl}/api/v1/me/keys/%E0%A4%A`, { method: 'DELETE', headers: bearer(alice.controlKey) });
    expect(keys.status).toBe(400);
    expect(await keys.json()).toEqual({ error: 'invalid_request' });
  });

  it('exposes the service on HubServer and keeps the tail-only rule for every audit action', async () => {
    const f = await fx();
    expect(f.hub.userSecrets).toBeDefined();
    const alice = await loginViaHttp(f, ALICE.id);
    await putSecret(f, alice.controlKey, 'ANTHROPIC_API_KEY', { value: 'sk-test-1234abcd' });
    await reveal(f, alice.runtimeKey, { names: ['ANTHROPIC_API_KEY'], purpose: PURPOSE });
    await reveal(f, alice.controlKey, { names: ['ANTHROPIC_API_KEY'], purpose: PURPOSE });
    await putSettings(f, alice.controlKey, { settings: DEFAULT_DOC, revision: 0 });
    await deleteSecret(f, alice.controlKey, 'ANTHROPIC_API_KEY');
    const actions = new Set((await f.store.listAudit()).map((row) => row.action));
    for (const action of ['secret_set', 'secret_read', 'reveal_denied', 'settings_put', 'secret_delete']) expect(actions.has(action)).toBe(true);
    expect(JSON.stringify(await f.store.listAudit())).not.toContain('sk-test');
  });
});
