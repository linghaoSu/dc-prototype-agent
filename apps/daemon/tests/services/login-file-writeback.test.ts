// F15 §8 D-wb-a/b/c (service level) — `services/login-file-writeback.ts`:
// exactly one CAS PUT with the rotated bytes and expectedRevision; hub 503 →
// `unavailable` diagnostic and nothing else; 409 → `conflict`; unchanged file →
// zero PUTs and one `unchanged` diagnostic (#89); deferred (Tier B live sibling) is retried by
// `flushPending`; the diagnostic never carries bytes.

import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { LoginWritebackDiagnostic } from '@open-design/contracts';

import { sealRunActor } from '../../src/auth/principal.js';
import { createLoginFileWriteBacks } from '../../src/services/login-file-writeback.js';
import { loginFileSpec, materializeLoginFiles, type HomeAccess } from '../../src/services/login-files.js';
import type { LoginFileWriteBackResult, RunCredentialSource } from '../../src/services/run-credentials.js';
import type { RunActor } from '../../src/auth/principal.js';
import type { ReadBack } from '../../src/services/login-files.js';
import { __resetUserRuntimeHomesForTests, ensureUserRuntimeHomes } from '../../src/services/user-runtime-homes.js';

const sha = (v: string) => createHash('sha256').update(v, 'utf8').digest('hex');
const CODEX_AUTH = JSON.stringify({ tokens: { access_token: 'eyJ-secret-token-ALPHA' }, last_refresh: '2026-09-01T00:00:00Z' });
const ROTATED = JSON.stringify({ tokens: { access_token: 'eyJ-secret-token-BETA' }, last_refresh: '2026-09-02T00:00:00Z' });
const actor = sealRunActor({ hubUserId: 'alice', hubUrl: 'h', username: 'alice', origin: 'principal', runtimeKey: 'odr_' + 'k'.repeat(40) });
const spec = loginFileSpec('codex', 'auth.json')!;

function fakeSource(answer: LoginFileWriteBackResult['kind'] = 'ok') {
  const puts: Array<{ agent: string; fileKey: string; revision: number; bytes: string; runId?: string }> = [];
  const source = {
    policy: 'strict',
    async writeBackLoginFile(_actor: RunActor | null, file: ReadBack, ctx: { runId?: string }) {
      puts.push({ agent: file.spec.agent, fileKey: file.spec.fileKey, revision: file.revision, bytes: file.value!.toString('utf8'), ...(ctx.runId ? { runId: ctx.runId } : {}) });
      return { kind: answer };
    },
  } as unknown as RunCredentialSource;
  return { source, puts };
}

describe('F15 login-file write-back service', () => {
  let dataDir: string;
  const daemon: HomeAccess = { readableOwners: [process.getuid?.() ?? 0], swap: null, liveRunElsewhere: false };
  beforeEach(() => {
    __resetUserRuntimeHomesForTests();
    dataDir = mkdtempSync(path.join(os.tmpdir(), 'od-login-wb-'));
  });
  afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

  async function seed(revision = 1) {
    const homes = ensureUserRuntimeHomes(dataDir, 'alice');
    const materialized = await materializeLoginFiles(homes, [{ spec, value: Buffer.from(CODEX_AUTH), fingerprint: sha(CODEX_AUTH), revision }], { hubUserId: 'alice', runId: 'r1', attempt: 1, access: daemon });
    return { homes, materialized, target: spec.subjectPath(homes) };
  }

  it('D-wb-a: rotated file → exactly one PUT with the new bytes + expectedRevision; diagnostic ok; nothing leaks', async () => {
    const { materialized, target } = await seed(4);
    const { source, puts } = fakeSource('ok');
    const diagnostics: LoginWritebackDiagnostic[] = [];
    const wb = createLoginFileWriteBacks({ dataDir, runCredentials: source, homeAccess: () => daemon, emit: (_run, d) => diagnostics.push(d) });
    const run = { id: 'r1', actor };
    wb.noteMaterialized(run, materialized);
    writeFileSync(target, ROTATED);
    await wb.afterAttempt(run);
    expect(puts).toEqual([{ agent: 'codex', fileKey: 'auth.json', revision: 4, bytes: ROTATED, runId: 'r1' }]);
    expect(diagnostics).toEqual([{ type: 'login_writeback', agent: 'codex', fileKey: 'auth.json', outcome: 'ok' }]);
    expect(JSON.stringify(diagnostics)).not.toContain('secret-token');
    // A second afterAttempt for the same run does nothing (record consumed).
    await wb.afterAttempt(run);
    expect(puts).toHaveLength(1);
  });

  it('D-wb-b/c: unchanged → no PUT, an `unchanged` diagnostic; 503 → unavailable; 409 → conflict; `{}` → invalid without a PUT', async () => {
    const { materialized, target } = await seed();
    for (const [answer, rewrite, expected] of [
      ['ok', null, null],
      ['unavailable', ROTATED, 'unavailable'],
      ['conflict', ROTATED, 'conflict'],
      ['ok', '{}', 'invalid'],
    ] as const) {
      const { source, puts } = fakeSource(answer);
      const diagnostics: LoginWritebackDiagnostic[] = [];
      const wb = createLoginFileWriteBacks({ dataDir, runCredentials: source, homeAccess: () => daemon, emit: (_run, d) => diagnostics.push(d) });
      const run = { id: `r-${answer}-${expected}`, actor };
      wb.noteMaterialized(run, materialized);
      writeFileSync(target, rewrite ?? CODEX_AUTH);
      await wb.afterAttempt(run);
      if (expected === null) {
        expect(puts).toEqual([]);
        expect(diagnostics).toEqual([{ type: 'login_writeback', agent: 'codex', fileKey: 'auth.json', outcome: 'unchanged' }]);
      } else if (expected === 'invalid') {
        expect(puts).toEqual([]);
        expect(diagnostics.map((d) => d.outcome)).toEqual(['invalid']);
        expect(diagnostics[0]!.reason).toBe('invalid');
      } else {
        expect(puts).toHaveLength(1);
        expect(diagnostics.map((d) => d.outcome)).toEqual([expected]);
      }
    }
  });

  it('deferred (Tier B, sibling live) → recorded, no PUT; flushPending at destroy performs the write-back once', async () => {
    const { materialized, target } = await seed(2);
    const { source, puts } = fakeSource('ok');
    const diagnostics: LoginWritebackDiagnostic[] = [];
    let live = true;
    const swap: NonNullable<HomeAccess['swap']> = async (_t, fn) => { await fn(); };
    const wb = createLoginFileWriteBacks({
      dataDir,
      runCredentials: source,
      homeAccess: () => ({ readableOwners: daemon.readableOwners, swap, liveRunElsewhere: live }),
      emit: (_run, d) => diagnostics.push(d),
    });
    const run = { id: 'r1', actor };
    wb.noteMaterialized(run, materialized);
    writeFileSync(target, ROTATED);
    await wb.afterAttempt(run);
    expect(puts).toEqual([]);
    expect(diagnostics.map((d) => d.outcome)).toEqual(['deferred']);
    expect(wb.pendingCount('alice')).toBe(1);
    // M5: a flush while the home is still busy (destroy on a busy subject) re-defers and keeps the record.
    await wb.flushPending('alice');
    expect(puts).toEqual([]);
    expect(wb.pendingCount('alice')).toBe(1);
    live = false;
    await wb.flushPending('alice');
    expect(puts).toEqual([{ agent: 'codex', fileKey: 'auth.json', revision: 2, bytes: ROTATED, runId: 'r1' }]);
    expect(wb.pendingCount('alice')).toBe(0);
    await wb.flushPending('alice');
    expect(puts).toHaveLength(1);
  });

  it('M4: a same-run retry materialize waits for the in-flight read-back+PUT, and its own record survives that attempt end', async () => {
    const { homes, materialized, target } = await seed(1);
    const puts: string[] = [];
    let releasePut!: () => void;
    const putGate = new Promise<void>((r) => { releasePut = r; });
    const source = {
      policy: 'strict',
      async writeBackLoginFile(_a: RunActor | null, file: ReadBack) {
        puts.push(file.value!.toString('utf8'));
        await putGate;
        return { kind: 'ok' as const };
      },
    } as unknown as RunCredentialSource;
    const wb = createLoginFileWriteBacks({ dataDir, runCredentials: source, homeAccess: () => daemon, emit: () => {} });
    const run = { id: 'r1', actor };
    wb.noteMaterialized(run, materialized);
    writeFileSync(target, ROTATED);
    const p1 = wb.afterAttempt(run);
    await new Promise((r) => setTimeout(r, 10));
    expect(puts).toEqual([ROTATED]);
    // Retry attempt: materialize of the stale hub copy must not overwrite the rotated file while the PUT is in flight.
    let retryDone = false;
    const p2 = materializeLoginFiles(homes, [{ spec, value: Buffer.from(CODEX_AUTH), fingerprint: sha(CODEX_AUTH), revision: 1 }], { hubUserId: 'alice', runId: 'r1', attempt: 2, access: daemon })
      .then((m) => { retryDone = true; return m; });
    await new Promise((r) => setTimeout(r, 20));
    expect(retryDone).toBe(false);
    expect(readFileSync(target, 'utf8')).toBe(ROTATED);
    releasePut();
    const materialized2 = await p2;
    expect(retryDone).toBe(true);
    wb.noteMaterialized(run, materialized2);
    await p1;
    // Attempt 1's completion must not have consumed attempt 2's record.
    const V3 = JSON.stringify({ tokens: { access_token: 'eyJ-secret-token-GAMMA' } });
    writeFileSync(target, V3);
    await wb.afterAttempt(run);
    expect(puts).toEqual([ROTATED, V3]);
  });

  it('runs without an actor or without materialized files are no-ops', async () => {
    const { source, puts } = fakeSource('ok');
    const wb = createLoginFileWriteBacks({ dataDir, runCredentials: source, homeAccess: () => daemon, emit: () => { throw new Error('must not emit'); } });
    wb.noteMaterialized({ id: 'x', actor: null }, undefined);
    await wb.afterAttempt({ id: 'x', actor: null });
    await wb.afterAttempt({ id: 'never-noted', actor });
    expect(puts).toEqual([]);
  });
});
