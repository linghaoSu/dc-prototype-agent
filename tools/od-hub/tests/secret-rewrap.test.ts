import { describe, expect, it } from 'vitest';

import { MemoryHubStore } from '../src/server/memory-store.js';
import { tailOf } from '../src/server/secret-names.js';
import { RewrapError, SecretRewrapService, type RewrapReport } from '../src/server/secret-rewrap-service.js';
import { SqliteHubStore } from '../src/server/sqlite-store.js';
import type { AuthenticatedPrincipal, HubStore, UserSecretRow } from '../src/server/store.js';
import { createTokenCipher } from '../src/server/token-cipher.js';
import { UserSecretsService } from '../src/server/user-secrets-service.js';

/**
 * F13d rewrap algorithm (spec §2.2): envelope-only, per-row CAS, state is the
 * data, refuse before touching, updated_at untouched. Per HubStore implementation.
 */
const implementations: Array<[string, () => HubStore]> = [
  ['MemoryHubStore', () => new MemoryHubStore({}, { now: () => CLOCK.now })],
  ['SqliteHubStore(:memory:)', () => new SqliteHubStore(':memory:', { now: () => CLOCK.now })],
];

const CLOCK = { now: new Date('2026-09-08T00:00:00.000Z') };
const kA = Buffer.alloc(32, 1);
const kB = Buffer.alloc(32, 2);
const kC = Buffer.alloc(32, 3);
const cipherA = createTokenCipher({ current: kA });
const cipherB = createTokenCipher({ current: kB, previous: [kA] });
const cipherC = createTokenCipher({ current: kC });
const idA = cipherA.keyId;
const idB = cipherB.keyId;
const idC = cipherC.keyId;
const AUDIT = { actorUserId: 'u1', ip: null, userAgent: null };

interface Fixture {
  store: HubStore;
  /** Plaintext by `${userId}/${name}`. */
  plain: Map<string, string>;
  logs: string[];
  service(cipher?: ReturnType<typeof createTokenCipher>, storeOverride?: HubStore): SecretRewrapService;
}

/** 3 rows under A (u1×2, u2×1), 2 under B, 1 under unknown C. */
async function seed(make: () => HubStore): Promise<Fixture> {
  const store = make();
  const logs: string[] = [];
  const plain = new Map<string, string>();
  for (const id of ['u1', 'u2', 'u3']) await store.createUser({ id, email: `${id}@example.test`, name: id.toUpperCase() });
  const under = async (cipher: ReturnType<typeof createTokenCipher>, userId: string, name: string, value: string) => {
    const svc = new UserSecretsService({ store, cipher, now: () => CLOCK.now, log: () => {} });
    await svc.setSecret(userId, name, value, { ...AUDIT, actorUserId: userId });
    plain.set(`${userId}/${name}`, value);
  };
  await under(cipherA, 'u1', 'OPENAI_API_KEY', 'sk-alpha-secret-1111');
  await under(cipherA, 'u1', 'ANTHROPIC_API_KEY', 'sk-alpha-secret-2222');
  await under(cipherA, 'u2', 'OPENAI_API_KEY', 'sk-alpha-secret-3333');
  await under(cipherB, 'u2', 'CODEX_API_KEY', 'sk-bravo-secret-4444');
  await under(cipherB, 'u3', 'GEMINI_API_KEY', 'sk-bravo-secret-5555');
  await under(cipherC, 'u3', 'OPENAI_API_KEY', 'sk-charlie-secret-6666');
  return {
    store,
    plain,
    logs,
    service: (cipher = cipherB, storeOverride?: HubStore) =>
      new SecretRewrapService({ store: storeOverride ?? store, cipher, now: () => CLOCK.now, log: (line) => logs.push(line) }),
  };
}

async function allRows(store: HubStore): Promise<UserSecretRow[]> {
  const out: UserSecretRow[] = [];
  for (const { keyId } of await store.countUserSecretsByKeyId()) out.push(...(await store.listUserSecretsByKeyId(keyId, null, 1000)));
  return out.sort((a, b) => `${a.userId}/${a.name}`.localeCompare(`${b.userId}/${b.name}`));
}

const snapshot = (rows: UserSecretRow[]) => rows.map((r) => [r.userId, r.name, r.keyId, r.valueEnc.toString('base64'), r.updatedAt]);
const keyReport = (report: RewrapReport, keyId: string) => report.perKey.find((k) => k.fromKeyId === keyId)!;
const principal = (userId: string): AuthenticatedPrincipal => ({
  user: { id: userId, gitlabId: null, gitlabUsername: null, email: `${userId}@x`, name: userId, avatarUrl: null, createdAt: '', updatedAt: '' },
  apiKey: { id: 'key_r', keyHash: '', userId, kind: 'runtime', deviceLabel: null, createdAt: '', lastSeenAt: null, expiresAt: null, revokedAt: null },
});

describe.each(implementations)('%s secret rewrap', (_name, make) => {
  it('R1 mixed key ids: A rows move to B, B rows stay byte-identical with updatedAt untouched, unknown C is reported not touched; remaining counts C', async () => {
    const f = await seed(make);
    const before = snapshot(await allRows(f.store));
    const report = await f.service().rewrap({ fromKeyIds: 'all-retired', toKeyId: 'current', batch: 200, dryRun: false, source: 'cli' });
    expect(report.toKeyId).toBe(idB);
    expect(report.dryRun).toBe(false);
    expect(report.perKey.map((k) => k.fromKeyId).sort()).toEqual([idA, idC].sort());
    expect(keyReport(report, idA)).toMatchObject({ loadable: true, before: 3, rewrapped: 3, changed: 0, missing: 0, tailMismatch: 0, failed: [], after: 0 });
    expect(keyReport(report, idC)).toMatchObject({ loadable: false, before: 1, rewrapped: 0, after: 1, failed: [] });
    expect(report.remaining).toBe(1);
    expect(report.durationMs).toBeGreaterThanOrEqual(0);
    const after = await allRows(f.store);
    // Every row that was under A is now under B and decrypts to the seeded plaintext.
    for (const row of after.filter((r) => !(r.userId === 'u3' && r.name === 'OPENAI_API_KEY'))) {
      expect(row.keyId).toBe(idB);
      expect(cipherB.decrypt(row.valueEnc, row.keyId)).toBe(f.plain.get(`${row.userId}/${row.name}`));
    }
    // Rows already under B: byte-identical. updatedAt unchanged everywhere (W5).
    const afterSnap = snapshot(after);
    for (const [i, row] of before.entries()) {
      expect(afterSnap[i]![4]).toBe(row[4]);
      if (row[2] === idB) expect(afterSnap[i]).toEqual(row);
    }
    // Unknown C row is untouched.
    expect(afterSnap.find((r) => r[0] === 'u3' && r[1] === 'OPENAI_API_KEY')).toEqual(before.find((r) => r[0] === 'u3' && r[1] === 'OPENAI_API_KEY'));
    expect(await f.store.countUserSecretsByKeyId()).toEqual([{ keyId: idB, count: 5 }, { keyId: idC, count: 1 }].sort((a, b) => a.keyId.localeCompare(b.keyId)));
    // W3: rerun is a no-op with no new audit row.
    const auditCount = (await f.store.listAudit()).length;
    const again = await f.service().rewrap({ fromKeyIds: [idA], toKeyId: 'current', batch: 200, dryRun: false, source: 'cli' });
    expect(keyReport(again, idA)).toMatchObject({ before: 0, rewrapped: 0, after: 0 });
    expect((await f.store.listAudit()).length).toBe(auditCount);
    await f.store.close();
  });

  it('R2 batch boundary: 11 rows with batch=5 → 3 list calls, no row visited twice, after 0', async () => {
    const store = make();
    await store.createUser({ id: 'u1', email: 'a@x', name: 'A' });
    const svc = new UserSecretsService({ store, cipher: cipherA, now: () => CLOCK.now, log: () => {} });
    for (let i = 0; i < 11; i += 1) await svc.setSecret('u1', `BYOK_API_KEY:p${String(i).padStart(2, '0')}`, `value-${i}-xxxx`, AUDIT);
    const visited: string[] = [];
    const listCalls: Array<{ after: unknown; limit: number }> = [];
    const spied: HubStore = Object.create(store, {
      listUserSecretsByKeyId: {
        value: async (keyId: string, after: { userId: string; name: string } | null, limit: number) => {
          listCalls.push({ after, limit });
          const page = await store.listUserSecretsByKeyId(keyId, after, limit);
          visited.push(...page.map((r) => `${r.userId}/${r.name}`));
          return page;
        },
      },
    });
    const service = new SecretRewrapService({ store: spied, cipher: cipherB, now: () => CLOCK.now, log: () => {} });
    const report = await service.rewrap({ fromKeyIds: [idA], toKeyId: 'current', batch: 5, dryRun: false, source: 'cli' });
    expect(listCalls.map((c) => c.limit)).toEqual([5, 5, 5]);
    expect(listCalls[0]!.after).toBeNull();
    expect(new Set(visited).size).toBe(11);
    expect(visited).toHaveLength(11);
    expect(keyReport(report, idA)).toMatchObject({ before: 11, rewrapped: 11, after: 0 });
    expect(report.remaining).toBe(0);
    await store.close();
  });

  it('R3 dry-run: zero replace calls, envelopes byte-identical, no audit rows', async () => {
    const f = await seed(make);
    const before = snapshot(await allRows(f.store));
    const auditBefore = (await f.store.listAudit()).length;
    let replaceCalls = 0;
    const spied: HubStore = Object.create(f.store, {
      replaceUserSecretEnvelope: { value: async () => { replaceCalls += 1; return 'replaced' as const; } },
    });
    const report = await f.service(cipherB, spied).rewrap({ fromKeyIds: 'all-retired', toKeyId: 'current', batch: 2, dryRun: true, source: 'cli' });
    expect(report.dryRun).toBe(true);
    expect(replaceCalls).toBe(0);
    expect(keyReport(report, idA)).toMatchObject({ loadable: true, before: 3, rewrapped: 0, after: 3 });
    expect(keyReport(report, idC)).toMatchObject({ loadable: false, before: 1, after: 1 });
    expect(report.remaining).toBe(4);
    expect(snapshot(await allRows(f.store))).toEqual(before);
    expect((await f.store.listAudit()).length).toBe(auditBefore);
    await f.store.close();
  });

  it('R4 integrity: a corrupted middle row fails alone with auth_failed + one secret_rewrap_failed row; others rewrap; rerun reports the same single failure', async () => {
    const f = await seed(make);
    // Corrupt one ciphertext byte of the middle A row (u1/OPENAI_API_KEY sorts second under A).
    const rows = await f.store.listUserSecretsByKeyId(idA, null, 10);
    expect(rows.map((r) => `${r.userId}/${r.name}`)).toEqual(['u1/ANTHROPIC_API_KEY', 'u1/OPENAI_API_KEY', 'u2/OPENAI_API_KEY']);
    const victim = rows[1]!;
    const corrupted = Buffer.from(victim.valueEnc);
    corrupted[corrupted.length - 1] ^= 0xff;
    expect(await f.store.replaceUserSecretEnvelope({ userId: victim.userId, name: victim.name, expectedKeyId: idA, expectedValueEnc: victim.valueEnc, valueEnc: corrupted, keyId: idA })).toBe('replaced');
    const report = await f.service().rewrap({ fromKeyIds: [idA], toKeyId: 'current', batch: 200, dryRun: false, source: 'cli' });
    const a = keyReport(report, idA);
    expect(a).toMatchObject({ before: 3, rewrapped: 2, after: 1 });
    expect(a.failed).toEqual([{ userId: 'u1', name: 'OPENAI_API_KEY', reason: 'auth_failed' }]);
    // 1 failed A row + the seeded unloadable C row (always reported, W4).
    expect(report.remaining).toBe(2);
    const failedRows = (await f.store.listAudit()).filter((r) => r.action === 'secret_rewrap_failed');
    expect(failedRows).toHaveLength(1);
    expect(failedRows[0]).toMatchObject({ actorUserId: null, workspaceId: null, target: 'OPENAI_API_KEY', details: { userId: 'u1', name: 'OPENAI_API_KEY', fromKeyId: idA, reason: 'auth_failed', source: 'cli' } });
    expect((await f.store.listAudit()).filter((r) => r.action === 'secrets_rewrapped')[0]!.details).toMatchObject({ count: 2, failed: 1 });
    // The failed row still reads `unavailable` through the user path.
    const secrets = new UserSecretsService({ store: f.store, cipher: cipherB, now: () => CLOCK.now, log: () => {} });
    const revealed = await secrets.reveal(principal('u1'), ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY'], { kind: 'run', daemonInstanceId: 'd1' }, AUDIT);
    expect(revealed.values).toEqual({ ANTHROPIC_API_KEY: 'sk-alpha-secret-2222' });
    expect(revealed.reasons).toEqual({ OPENAI_API_KEY: 'unavailable' });
    // Rerun: terminates, reports the same single failure, nothing else changes.
    const again = await f.service().rewrap({ fromKeyIds: [idA], toKeyId: 'current', batch: 1, dryRun: false, source: 'cli' });
    expect(keyReport(again, idA)).toMatchObject({ before: 1, rewrapped: 0, after: 1, failed: [{ userId: 'u1', name: 'OPENAI_API_KEY', reason: 'auth_failed' }] });
    expect((await f.store.listAudit()).filter((r) => r.action === 'secret_rewrap_failed')).toHaveLength(2);
    await f.store.close();
  });

  it('R5 refusals: from_key_not_loadable, from_is_current, to_key_not_current — no store writes, no audit', async () => {
    const f = await seed(make);
    const before = snapshot(await allRows(f.store));
    const auditBefore = (await f.store.listAudit()).length;
    const run = (input: Parameters<SecretRewrapService['rewrap']>[0]) => f.service().rewrap(input);
    await expect(run({ fromKeyIds: [idC], toKeyId: 'current', batch: 200, dryRun: false, source: 'cli' })).rejects.toMatchObject({ reason: 'from_key_not_loadable', keyId: idC });
    await expect(run({ fromKeyIds: [idB], toKeyId: 'current', batch: 200, dryRun: false, source: 'cli' })).rejects.toMatchObject({ reason: 'from_is_current', keyId: idB });
    await expect(run({ fromKeyIds: [idA], toKeyId: 'previous' as unknown as 'current', batch: 200, dryRun: false, source: 'cli' })).rejects.toBeInstanceOf(RewrapError);
    await expect(run({ fromKeyIds: [idA], toKeyId: 'previous' as unknown as 'current', batch: 200, dryRun: false, source: 'cli' })).rejects.toMatchObject({ reason: 'to_key_not_current' });
    await expect(run({ fromKeyIds: [idA], toKeyId: 'current', batch: 0, dryRun: false, source: 'cli' })).rejects.toThrow(/batch/);
    await expect(run({ fromKeyIds: [idA], toKeyId: 'current', batch: 1001, dryRun: false, source: 'cli' })).rejects.toThrow(/batch/);
    expect(snapshot(await allRows(f.store))).toEqual(before);
    expect((await f.store.listAudit()).length).toBe(auditBefore);
    await f.store.close();
  });

  it('R6 concurrent write between list and replace: PUT → changed (new value kept), DELETE → missing', async () => {
    const f = await seed(make);
    const secrets = new UserSecretsService({ store: f.store, cipher: cipherB, now: () => CLOCK.now, log: () => {} });
    const racing: HubStore = Object.create(f.store, {
      listUserSecretsByKeyId: {
        value: async (keyId: string, after: { userId: string; name: string } | null, limit: number) => {
          const page = await f.store.listUserSecretsByKeyId(keyId, after, limit);
          // The user edits one row and deletes another after the page was read.
          if (after === null) {
            await secrets.setSecret('u1', 'ANTHROPIC_API_KEY', 'sk-user-edited-9999', AUDIT);
            await secrets.deleteSecret('u2', 'OPENAI_API_KEY', { ...AUDIT, actorUserId: 'u2' });
          }
          return page;
        },
      },
    });
    const report = await f.service(cipherB, racing).rewrap({ fromKeyIds: [idA], toKeyId: 'current', batch: 200, dryRun: false, source: 'cli' });
    expect(keyReport(report, idA)).toMatchObject({ before: 3, rewrapped: 1, changed: 1, missing: 1, after: 0, failed: [] });
    const revealed = await secrets.reveal(principal('u1'), ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY'], { kind: 'run', daemonInstanceId: 'd1' }, AUDIT);
    expect(revealed.values).toEqual({ ANTHROPIC_API_KEY: 'sk-user-edited-9999', OPENAI_API_KEY: 'sk-alpha-secret-1111' });
    expect(await f.store.getUserSecrets('u2', ['OPENAI_API_KEY'])).toEqual([]);
    expect((await f.store.listAudit()).filter((r) => r.action === 'secrets_rewrapped')[0]!.details).toMatchObject({ count: 1, changed: 1, missing: 1 });
    await f.store.close();
  });

  it('R9 explicit --from still reports every unloadable key id present in the table (W4): C is loadable:false and counts toward remaining', async () => {
    const f = await seed(make);
    const report = await f.service().rewrap({ fromKeyIds: [idA], toKeyId: 'current', batch: 200, dryRun: false, source: 'cli' });
    expect(report.perKey.map((k) => k.fromKeyId).sort()).toEqual([idA, idC].sort());
    expect(keyReport(report, idA)).toMatchObject({ loadable: true, before: 3, rewrapped: 3, after: 0 });
    expect(keyReport(report, idC)).toMatchObject({ loadable: false, before: 1, rewrapped: 0, after: 1, failed: [] });
    expect(report.remaining).toBe(1);
    expect(f.logs.some((l) => l.includes(idC) && /not loadable/.test(l))).toBe(true);
    // Rows under a loadable key that was NOT targeted are neither touched nor listed.
    const partial = await seed(make);
    const twoRetired = createTokenCipher({ current: kC, previous: [kA, kB] });
    const r2 = await partial.service(twoRetired).rewrap({ fromKeyIds: [idA], toKeyId: 'current', batch: 200, dryRun: true, source: 'cli' });
    expect(r2.perKey.map((k) => k.fromKeyId)).toEqual([idA]);
    expect(r2.remaining).toBe(3);
    await f.store.close();
    await partial.store.close();
  });

  it('R7 resumable: a crash after page 1 leaves consistent rows; the rerun completes to the R1 end state', async () => {
    const f = await seed(make);
    let replaces = 0;
    const crashing: HubStore = Object.create(f.store, {
      replaceUserSecretEnvelope: {
        value: async (input: Parameters<HubStore['replaceUserSecretEnvelope']>[0]) => {
          replaces += 1;
          if (replaces > 1) throw new Error('simulated crash');
          return f.store.replaceUserSecretEnvelope(input);
        },
      },
    });
    await expect(f.service(cipherB, crashing).rewrap({ fromKeyIds: [idA], toKeyId: 'current', batch: 1, dryRun: false, source: 'cli' })).rejects.toThrow('simulated crash');
    expect((await f.store.countUserSecretsByKeyId()).find((k) => k.keyId === idA)?.count).toBe(2);
    const report = await f.service().rewrap({ fromKeyIds: 'all-retired', toKeyId: 'current', batch: 200, dryRun: false, source: 'cli' });
    expect(keyReport(report, idA)).toMatchObject({ before: 2, rewrapped: 2, after: 0 });
    expect(report.remaining).toBe(1);
    for (const row of await f.store.listUserSecretsByKeyId(idB, null, 100)) {
      expect(cipherB.decrypt(row.valueEnc, row.keyId)).toBe(f.plain.get(`${row.userId}/${row.name}`));
    }
    await f.store.close();
  });

  it('R8 old key removable: after a clean rewrap a cipher without A reveals everything (no secret_unavailable)', async () => {
    const f = await seed(make);
    await f.service().rewrap({ fromKeyIds: [idA], toKeyId: 'current', batch: 200, dryRun: false, source: 'cli' });
    const onlyB = new UserSecretsService({ store: f.store, cipher: createTokenCipher({ current: kB }), now: () => CLOCK.now, log: () => {} });
    for (const [userId, names] of [['u1', ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY']], ['u2', ['CODEX_API_KEY', 'OPENAI_API_KEY']], ['u3', ['GEMINI_API_KEY']]] as const) {
      const res = await onlyB.reveal(principal(userId), names, { kind: 'run', daemonInstanceId: 'd1' }, { ...AUDIT, actorUserId: userId });
      expect(res.unavailable).toEqual([]);
      for (const name of names) expect(res.values[name]).toBe(f.plain.get(`${userId}/${name}`));
    }
    expect((await f.store.listAudit()).filter((r) => r.action === 'secret_unavailable')).toEqual([]);
    await f.store.close();
  });

  it('R9 audit: one secrets_rewrapped per from key, actor null, details name both keys; no plaintext anywhere in audit or logs', async () => {
    const f = await seed(make);
    await f.service().rewrap({ fromKeyIds: 'all-retired', toKeyId: 'current', batch: 2, dryRun: false, source: 'cli' });
    const rows = (await f.store.listAudit()).filter((r) => r.action === 'secrets_rewrapped');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actorUserId: null, workspaceId: null, target: idA, details: { fromKeyId: idA, toKeyId: idB, count: 3, changed: 0, missing: 0, failed: 0, tailMismatch: 0, batch: 2, source: 'cli' } });
    const everything = `${JSON.stringify(await f.store.listAudit())}\n${f.logs.join('\n')}`;
    for (const value of f.plain.values()) {
      expect(everything).not.toContain(value);
      expect(everything).not.toContain(Buffer.from(value).toString('base64'));
    }
    expect(everything).not.toContain(kA.toString('base64'));
    expect(everything).not.toContain(kB.toString('base64'));
    // Tail mismatch is a counter, not a failure.
    expect(tailOf('sk-alpha-secret-1111')).toBe('1111');
    await f.store.close();
  });
});
