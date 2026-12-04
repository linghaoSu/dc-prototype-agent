import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import Database from 'better-sqlite3';

import { runRewrapCommand, type RewrapCommandIo } from '../src/admin/rewrap.js';
import type { RewrapReport } from '../src/server/secret-rewrap-service.js';
import { SqliteHubStore } from '../src/server/sqlite-store.js';
import { createTokenCipher } from '../src/server/token-cipher.js';
import { UserSecretsService } from '../src/server/user-secrets-service.js';

/**
 * `od-hub admin rewrap` against a temp SQLite file: usage (2), refusal (1),
 * rows remain (3), done (0). The command opens the store itself from `--sqlite`.
 */
const kA = Buffer.alloc(32, 11);
const kB = Buffer.alloc(32, 12);
const kC = Buffer.alloc(32, 13);
const idA = createTokenCipher(kA).keyId;
const idB = createTokenCipher(kB).keyId;
const idC = createTokenCipher(kC).keyId;
const ENV_ROTATED = { TOKEN_ENC_KEY: kB.toString('base64'), TOKEN_ENC_KEYS_PREVIOUS: kA.toString('base64') };
const AUDIT = { actorUserId: 'u1', ip: null, userAgent: null };
const NOW = new Date('2026-09-08T00:00:00.000Z');

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Seeded { file: string; plain: string[] }

/** 2 rows under A, 1 under B; `withUnknown` adds one under C. */
async function seedFile(withUnknown = false): Promise<Seeded> {
  const dir = mkdtempSync(path.join(tmpdir(), 'od-hub-rewrap-cli-'));
  dirs.push(dir);
  const file = path.join(dir, 'hub.sqlite');
  const store = new SqliteHubStore(file, { now: () => NOW });
  await store.createUser({ id: 'u1', email: 'a@x', name: 'A' });
  await store.createUser({ id: 'u2', email: 'b@x', name: 'B' });
  const plain = ['sk-rewrap-cli-1111', 'sk-rewrap-cli-2222', 'sk-rewrap-cli-3333', 'sk-rewrap-cli-4444'];
  const under = async (key: Buffer, userId: string, name: string, value: string) => {
    const svc = new UserSecretsService({ store, cipher: createTokenCipher({ current: key }), now: () => NOW, log: () => {} });
    await svc.setSecret(userId, name, value, { ...AUDIT, actorUserId: userId });
  };
  await under(kA, 'u1', 'OPENAI_API_KEY', plain[0]!);
  await under(kA, 'u2', 'OPENAI_API_KEY', plain[1]!);
  await under(kB, 'u1', 'CODEX_API_KEY', plain[2]!);
  if (withUnknown) await under(kC, 'u2', 'GEMINI_API_KEY', plain[3]!);
  await store.close();
  return { file, plain };
}

function envelopes(file: string): Array<[string, string, string, string]> {
  const db = new Database(file, { readonly: true });
  const rows = db.prepare('SELECT user_id, name, key_id, hex(value_enc) AS v, updated_at FROM user_secrets ORDER BY user_id, name')
    .all() as Array<{ user_id: string; name: string; key_id: string; v: string; updated_at: string }>;
  db.close();
  return rows.map((r) => [`${r.user_id}/${r.name}`, r.key_id, r.v, r.updated_at]);
}

async function run(argv: string[], env: NodeJS.ProcessEnv = ENV_ROTATED) {
  const out: string[] = [];
  const err: string[] = [];
  const io: RewrapCommandIo = { stdout: (s) => out.push(s), stderr: (s) => err.push(s) };
  const code = await runRewrapCommand(argv, env, io);
  return { code, stdout: out.join(''), stderr: err.join('') };
}

const parseJson = (stdout: string) => JSON.parse(stdout.trim().split('\n').pop()!) as RewrapReport & { ok: boolean };

describe('od-hub admin rewrap', () => {
  it('C1 no --sqlite is a usage error (2) that opens nothing', async () => {
    const r = await run(['--json']);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/--sqlite/);
    expect(r.stdout).toBe('');
  });

  it('C1b --sqlite pointing at a missing file is a usage error (2) and never creates a database', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'od-hub-rewrap-cli-'));
    dirs.push(dir);
    const missing = path.join(dir, 'nope', 'typo.sqlite');
    const r = await run(['--sqlite', missing, '--json']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain(missing);
    expect(r.stderr).toMatch(/does not exist|not found/i);
    expect(r.stdout).toBe('');
    expect(existsSync(missing)).toBe(false);
    expect(existsSync(path.dirname(missing))).toBe(false);
  });

  it('C2 --to other than current is a usage error (2); --batch outside 1..1000 too', async () => {
    const { file } = await seedFile();
    const before = envelopes(file);
    expect((await run(['--sqlite', file, '--to', 'previous'])).code).toBe(2);
    expect((await run(['--sqlite', file, '--batch', '0'])).code).toBe(2);
    expect((await run(['--sqlite', file, '--batch', '1001'])).code).toBe(2);
    expect((await run(['--sqlite', file, '--batch', 'many'])).code).toBe(2);
    expect((await run(['--sqlite', file, '--bogus'])).code).toBe(2);
    expect(envelopes(file)).toEqual(before);
  });

  it('C3 --from a key not in TOKEN_ENC_KEYS_PREVIOUS is a refusal (1) naming the key id, never key bytes', async () => {
    const { file } = await seedFile();
    const before = envelopes(file);
    const r = await run(['--sqlite', file, '--from', idC]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('from_key_not_loadable');
    expect(r.stderr).toContain(idC);
    for (const key of [kA, kB, kC]) expect(r.stderr).not.toContain(key.toString('base64'));
    expect(envelopes(file)).toEqual(before);
    // --from the current key is refused too.
    expect((await run(['--sqlite', file, '--from', idB])).stderr).toContain('from_is_current');
  });

  it('C4 no TOKEN_ENC_KEY is a refusal (1) before the store is opened', async () => {
    const { file } = await seedFile();
    const r = await run(['--sqlite', file], {});
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('token_enc_key_required');
    expect(r.stdout).toBe('');
  });

  it('C5 --json --dry-run prints a valid report, leaves the DB byte-identical, and exits 0 iff nothing remains', async () => {
    const { file } = await seedFile();
    const before = envelopes(file);
    const r = await run(['--sqlite', file, '--json', '--dry-run']);
    expect(r.code).toBe(3);
    const report = parseJson(r.stdout);
    expect(report.ok).toBe(false);
    expect(report.dryRun).toBe(true);
    expect(report.toKeyId).toBe(idB);
    expect(report.perKey).toEqual([expect.objectContaining({ fromKeyId: idA, loadable: true, before: 2, rewrapped: 0, after: 2 })]);
    expect(report.remaining).toBe(2);
    expect(envelopes(file)).toEqual(before);
    // No audit rows from a dry run.
    const db = new Database(file, { readonly: true });
    expect(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action IN ('secrets_rewrapped', 'secret_rewrap_failed')").get()).toEqual({ n: 0 });
    db.close();
    // Real run, then a dry run over a clean table is exit 0 with ok:true.
    expect((await run(['--sqlite', file])).code).toBe(0);
    const clean = await run(['--sqlite', file, '--json', '--dry-run']);
    expect(clean.code).toBe(0);
    expect(parseJson(clean.stdout).ok).toBe(true);
  });

  it('C6 happy path exits 0; every row opens under the current key; rerun rewraps 0 and stays 0', async () => {
    const { file, plain } = await seedFile();
    const before = envelopes(file);
    const r = await run(['--sqlite', file, '--json']);
    expect(r.code).toBe(0);
    const report = parseJson(r.stdout);
    expect(report.ok).toBe(true);
    expect(report.perKey).toEqual([expect.objectContaining({ fromKeyId: idA, before: 2, rewrapped: 2, failed: [], after: 0 })]);
    expect(report.oauthGrantsByKeyId).toEqual([]);
    expect(r.stderr).toContain(`token cipher: current ${idB}, previous [${idA}]`);
    const after = envelopes(file);
    expect(after.map((row) => row[1])).toEqual([idB, idB, idB]);
    expect(after.map((row) => row[3])).toEqual(before.map((row) => row[3]));
    // Untouched B row is byte-identical.
    expect(after[0]).toEqual(before[0]);
    const store = new SqliteHubStore(file, { now: () => NOW });
    const onlyB = new UserSecretsService({ store, cipher: createTokenCipher({ current: kB }), now: () => NOW, log: () => {} });
    const p = (id: string) => ({ user: { id, gitlabId: null, gitlabUsername: null, email: '', name: '', avatarUrl: null, createdAt: '', updatedAt: '' }, apiKey: { id: 'k', keyHash: '', userId: id, kind: 'runtime' as const, deviceLabel: null, createdAt: '', lastSeenAt: null, expiresAt: null, revokedAt: null } });
    expect((await onlyB.reveal(p('u1'), ['CODEX_API_KEY', 'OPENAI_API_KEY'], { kind: 'run', daemonInstanceId: 'd' }, AUDIT)).values).toEqual({ CODEX_API_KEY: plain[2], OPENAI_API_KEY: plain[0] });
    expect((await onlyB.reveal(p('u2'), ['OPENAI_API_KEY'], { kind: 'run', daemonInstanceId: 'd' }, AUDIT)).values).toEqual({ OPENAI_API_KEY: plain[1] });
    await store.close();
    const again = await run(['--sqlite', file, '--json']);
    expect(again.code).toBe(0);
    expect(parseJson(again.stdout).perKey.every((k) => k.rewrapped === 0 && k.after === 0)).toBe(true);
    // Human output names the key and a verdict.
    const human = await run(['--sqlite', file]);
    expect(human.code).toBe(0);
    expect(human.stdout).toContain(idB);
    expect(human.stdout).toMatch(/safe to remove|nothing to rewrap|done/i);
    for (const value of plain) {
      expect(`${r.stdout}${r.stderr}${human.stdout}${human.stderr}`).not.toContain(value);
    }
  });

  it('C7 rows under a key the cipher cannot load exit 3 with loadable:false; A still rewraps', async () => {
    const { file } = await seedFile(true);
    const r = await run(['--sqlite', file, '--json']);
    expect(r.code).toBe(3);
    const report = parseJson(r.stdout);
    expect(report.ok).toBe(false);
    expect(report.perKey.find((k) => k.fromKeyId === idA)).toMatchObject({ loadable: true, rewrapped: 2, after: 0 });
    expect(report.perKey.find((k) => k.fromKeyId === idC)).toMatchObject({ loadable: false, before: 1, rewrapped: 0, after: 1 });
    expect(report.remaining).toBe(1);
    const human = await run(['--sqlite', file]);
    expect(human.code).toBe(3);
    expect(human.stdout).toMatch(/NOT LOADABLE|not loadable/);
    expect(human.stdout).toContain(idC);
  });

  it('C9 explicit --from does not hide rows under an unloadable key: exit 3, loadable:false, no "safe to remove"', async () => {
    const { file } = await seedFile(true);
    const r = await run(['--sqlite', file, '--from', idA, '--json']);
    expect(r.code).toBe(3);
    const report = parseJson(r.stdout);
    expect(report.ok).toBe(false);
    expect(report.perKey.find((k) => k.fromKeyId === idA)).toMatchObject({ loadable: true, rewrapped: 2, after: 0 });
    expect(report.perKey.find((k) => k.fromKeyId === idC)).toMatchObject({ loadable: false, before: 1, rewrapped: 0, after: 1 });
    expect(report.remaining).toBe(1);
    const human = await run(['--sqlite', file, '--from', idA]);
    expect(human.code).toBe(3);
    expect(human.stdout).toContain(idC);
    expect(human.stdout).toMatch(/NOT LOADABLE|not loadable/);
    expect(human.stdout).not.toMatch(/safe to remove/i);
  });

  it('C8 a corrupted row exits 3 and names the failed row and reason', async () => {
    const { file } = await seedFile();
    const db = new Database(file);
    const row = db.prepare("SELECT value_enc FROM user_secrets WHERE user_id = 'u2' AND name = 'OPENAI_API_KEY'").get() as { value_enc: Buffer };
    const bad = Buffer.from(row.value_enc);
    bad[bad.length - 1] ^= 0x01;
    db.prepare("UPDATE user_secrets SET value_enc = ? WHERE user_id = 'u2' AND name = 'OPENAI_API_KEY'").run(bad);
    db.close();
    const r = await run(['--sqlite', file, '--json']);
    expect(r.code).toBe(3);
    const report = parseJson(r.stdout);
    const a = report.perKey.find((k) => k.fromKeyId === idA)!;
    expect(a.rewrapped).toBe(1);
    expect(a.after).toBe(1);
    expect(a.failed[0]).toEqual({ userId: 'u2', name: 'OPENAI_API_KEY', reason: 'auth_failed' });
    const verify = new Database(file, { readonly: true });
    expect(verify.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'secret_rewrap_failed'").get()).toEqual({ n: 1 });
    verify.close();
  });
});
