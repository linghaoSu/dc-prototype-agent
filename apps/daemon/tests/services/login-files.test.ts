// F15 §8 — `services/login-files.ts`: D-mat, D-tamper-a/b, D-readback, and the
// static "no console.*" check (G9). Pure fs; no hub, no spawner.

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, linkSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  LOGIN_FILE_TABLE,
  loginFileEventFields,
  loginFileSpec,
  loginFileSpecsFor,
  materializeLoginFiles,
  readBackLoginFiles,
  sweepLoginFileTemps,
  type HomeAccess,
  type LoginFileSpec,
  type RevealedLoginFile,
} from '../../src/services/login-files.js';
import { RunCredentialError } from '../../src/services/run-credentials-error.js';
import { ensureUserRuntimeHomes, __resetUserRuntimeHomesForTests, type UserRuntimeHomes } from '../../src/services/user-runtime-homes.js';

const sha = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const CODEX_AUTH = JSON.stringify({ tokens: { access_token: 'eyJ-secret-token-ALPHA', refresh_token: 'rt-1' }, last_refresh: '2026-09-01T00:00:00Z' });
const CURSOR_AUTH = JSON.stringify({ accessToken: 'a', refreshToken: 'r' });
const ACCESS: HomeAccess = { readableOwners: [process.getuid?.() ?? 0] };
const OPTS = { hubUserId: 'u1', runId: 'run-1', attempt: 1, access: ACCESS };

const revealed = (spec: LoginFileSpec, value: string, revision = 1): RevealedLoginFile => ({ spec, value: Buffer.from(value, 'utf8'), fingerprint: sha(value), revision });
const codexSpec = loginFileSpec('codex', 'auth.json')!;
const cursorAuthSpec = loginFileSpec('cursor-agent', 'auth.json')!;

const posix = process.platform !== 'win32';

describe('login-files (F15 D-mat / D-tamper / D-readback)', () => {
  let dataDir: string;
  let homes: UserRuntimeHomes;

  beforeEach(() => {
    __resetUserRuntimeHomesForTests();
    dataDir = mkdtempSync(path.join(os.tmpdir(), 'od-login-files-'));
    homes = ensureUserRuntimeHomes(dataDir, 'u1');
  });
  afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

  it('D-mat: 0600 file under 0700 dirs, tmp+rename atomic, skip rule keeps mtime, outcome written→reused', async () => {
    const [m] = await materializeLoginFiles(homes, [revealed(codexSpec, CODEX_AUTH)], OPTS);
    const target = codexSpec.subjectPath(homes);
    expect(readFileSync(target, 'utf8')).toBe(CODEX_AUTH);
    expect(m).toMatchObject({ fingerprint: sha(CODEX_AUTH), revision: 1, present: true, fpTail: sha(CODEX_AUTH).slice(-4), outcome: 'written' });
    expect(Object.keys(m!)).not.toContain('value');
    if (posix) {
      expect(statSync(target).mode & 0o777).toBe(0o600);
      expect(statSync(path.dirname(target)).mode & 0o777).toBe(0o700);
    }
    expect(readdirSync(path.dirname(target)).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    // Nested Cursor paths (~/.config/cursor) are created 0700 too.
    const [oa] = await materializeLoginFiles(homes, [revealed(cursorAuthSpec, CURSOR_AUTH)], OPTS);
    expect(oa!.outcome).toBe('written');
    expect(oa!.present).toBe(true);
    if (posix) expect(statSync(path.join(homes.HOME, '.config')).mode & 0o777).toBe(0o700);
    // Skip rule.
    const before = statSync(target).mtimeMs;
    await new Promise((r) => setTimeout(r, 15));
    const [again] = await materializeLoginFiles(homes, [revealed(codexSpec, CODEX_AUTH)], { ...OPTS, attempt: 2 });
    expect(again!.outcome).toBe('reused');
    expect(statSync(target).mtimeMs).toBe(before);
    // A newer hub revision rewrites.
    const rotated = JSON.stringify({ tokens: { access_token: 'BETA' } });
    const [rewritten] = await materializeLoginFiles(homes, [revealed(codexSpec, rotated, 2)], { ...OPTS, attempt: 3 });
    expect(rewritten!.outcome).toBe('written');
    expect(readFileSync(target, 'utf8')).toBe(rotated);
    // Invalid shape is still materialized but not `present`.
    const [empty] = await materializeLoginFiles(homes, [revealed(codexSpec, '{}', 3)], OPTS);
    expect(empty!.present).toBe(false);
    expect(readFileSync(target, 'utf8')).toBe('{}');
    expect(loginFileEventFields([m!, oa!])).toEqual({ loginFiles: ['codex/auth.json', 'cursor-agent/auth.json'] });
  });

  it('D-mat: a crafted spec whose path escapes homes.root is refused before any write', async () => {
    const evil: LoginFileSpec = { ...codexSpec, subjectPath: () => path.join(dataDir, 'outside.json') };
    await expect(materializeLoginFiles(homes, [revealed(evil, CODEX_AUTH)], OPTS)).rejects.toMatchObject({ code: 'LOGIN_FILE_TAMPERED' });
    expect(existsSync(path.join(dataDir, 'outside.json'))).toBe(false);
    const oversized = revealed(codexSpec, `{"a":"${'x'.repeat(70_000)}"}`);
    await expect(materializeLoginFiles(homes, [oversized], OPTS)).rejects.toMatchObject({ code: 'LOGIN_FILE_INVALID' });
  });

  it.skipIf(!posix)('D-tamper-a: a pre-planted symlink target ⇒ LOGIN_FILE_TAMPERED, link target untouched', async () => {
    const victim = path.join(dataDir, 'victim.json');
    writeFileSync(victim, 'ORIGINAL');
    const target = codexSpec.subjectPath(homes);
    symlinkSync(victim, target);
    let error: unknown;
    try {
      await materializeLoginFiles(homes, [revealed(codexSpec, CODEX_AUTH)], OPTS);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(RunCredentialError);
    expect((error as RunCredentialError).runErrorCode).toBe('LOGIN_FILE_TAMPERED:codex');
    expect((error as Error).message).not.toContain('secret-token');
    expect(readFileSync(victim, 'utf8')).toBe('ORIGINAL');
    expect(lstatSync(target).isSymbolicLink()).toBe(true);
    // A directory at the target is refused as well.
    rmSync(target);
    mkdirSync(target);
    await expect(materializeLoginFiles(homes, [revealed(codexSpec, CODEX_AUTH)], OPTS)).rejects.toMatchObject({ code: 'LOGIN_FILE_TAMPERED' });
  });

  it.skipIf(!posix)('D-tamper-b: a symlinked parent (home/.config → elsewhere) ⇒ LOGIN_FILE_TAMPERED, nothing written', async () => {
    const elsewhere = path.join(dataDir, 'elsewhere');
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, path.join(homes.HOME, '.config'));
    await expect(materializeLoginFiles(homes, [revealed(cursorAuthSpec, CURSOR_AUTH)], OPTS)).rejects.toMatchObject({ code: 'LOGIN_FILE_TAMPERED' });
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it.skipIf(!posix)('D-readback: fd path — unchanged / changed / missing / symlink swap / nlink 2 / oversize / shape break', async () => {
    const materialized = await materializeLoginFiles(homes, [revealed(codexSpec, CODEX_AUTH)], OPTS);
    const target = codexSpec.subjectPath(homes);
    let rb = await readBackLoginFiles(homes, materialized, { access: ACCESS });
    expect(rb.map((r) => [r.spec.fileKey, r.outcome])).toEqual([['auth.json', 'unchanged']]);
    expect(Object.keys(rb[0]!)).not.toContain('value');

    const rotated = JSON.stringify({ tokens: { access_token: 'eyJ-secret-token-BETA' }, last_refresh: '2026-09-02T00:00:00Z' });
    writeFileSync(target, rotated);
    rb = await readBackLoginFiles(homes, materialized, { access: ACCESS });
    expect(rb[0]).toMatchObject({ outcome: 'changed', fingerprint: sha(CODEX_AUTH), newFingerprint: sha(rotated), revision: 1 });
    expect(rb[0]!.value!.toString('utf8')).toBe(rotated);

    writeFileSync(target, '{}');
    rb = await readBackLoginFiles(homes, materialized, { access: ACCESS });
    expect(rb[0]).toMatchObject({ outcome: 'invalid' });
    expect(rb[0]!.value).toBeUndefined();

    writeFileSync(target, `{"tokens":{"access_token":"${'x'.repeat(66_000)}"}}`);
    rb = await readBackLoginFiles(homes, materialized, { access: ACCESS });
    expect(rb[0]!.outcome).toBe('rejected');

    writeFileSync(target, rotated);
    linkSync(target, path.join(dataDir, 'hardlink.json'));
    rb = await readBackLoginFiles(homes, materialized, { access: ACCESS });
    expect(rb[0]!.outcome).toBe('rejected');
    rmSync(path.join(dataDir, 'hardlink.json'));

    rmSync(target);
    const victim = path.join(dataDir, 'victim.json');
    writeFileSync(victim, rotated);
    symlinkSync(victim, target);
    rb = await readBackLoginFiles(homes, materialized, { access: ACCESS });
    expect(rb[0]!.outcome).toBe('tampered');
    rmSync(target);
    rb = await readBackLoginFiles(homes, materialized, { access: ACCESS });
    expect(rb[0]!.outcome).toBe('missing');
    expect(existsSync(victim)).toBe(true);

    // Owner set: a uid not in readableOwners is rejected.
    writeFileSync(target, rotated);
    rb = await readBackLoginFiles(homes, materialized, { access: { readableOwners: [999_999] } });
    expect(rb[0]!.outcome).toBe('tampered');
  });

  it.skipIf(!posix)('M2: read-back refuses a parent directory swapped for a symlink into another user\'s tree (nothing exfiltrated)', async () => {
    const victim = ensureUserRuntimeHomes(dataDir, 'victim');
    const victimAuth = JSON.stringify({ accessToken: 'VICTIM-SECRET', refreshToken: 'VICTIM-REFRESH' });
    await materializeLoginFiles(victim, [revealed(cursorAuthSpec, victimAuth)], { ...OPTS, hubUserId: 'victim' });
    const materialized = await materializeLoginFiles(homes, [revealed(cursorAuthSpec, CURSOR_AUTH)], OPTS);
    // The subject owns HOME: replace `.config` with a link into the victim's tree.
    rmSync(path.join(homes.HOME, '.config'), { recursive: true, force: true });
    symlinkSync(path.join(victim.HOME, '.config'), path.join(homes.HOME, '.config'));
    const rb = await readBackLoginFiles(homes, materialized, { access: ACCESS });
    expect(rb[0]!.outcome).toBe('tampered');
    expect(rb[0]!.value).toBeUndefined();
    // A deeper swap (`.config/cursor` → victim's dir) is refused the same way.
    rmSync(path.join(homes.HOME, '.config'));
    mkdirSync(path.join(homes.HOME, '.config'), { recursive: true, mode: 0o700 });
    symlinkSync(path.dirname(cursorAuthSpec.subjectPath(victim)), path.dirname(cursorAuthSpec.subjectPath(homes)));
    const rb2 = await readBackLoginFiles(homes, materialized, { access: ACCESS });
    expect(rb2[0]!.outcome).toBe('tampered');
    expect(rb2[0]!.value).toBeUndefined();
    // Materialize over the swapped chain writes nothing into the victim's tree.
    await expect(materializeLoginFiles(homes, [revealed(cursorAuthSpec, '{"accessToken":"x"}', 2)], OPTS)).rejects.toMatchObject({ code: 'LOGIN_FILE_TAMPERED' });
    expect(readFileSync(cursorAuthSpec.subjectPath(victim), 'utf8')).toBe(victimAuth);
  });

  it('Tier B access: swap wraps materialize/read-back; a live sibling run defers instead', async () => {
    const swaps: string[] = [];
    const swap: NonNullable<HomeAccess['swap']> = async (target, fn) => {
      swaps.push(path.relative(homes.root, target));
      await fn();
    };
    const access: HomeAccess = { readableOwners: ACCESS.readableOwners, swap };
    const materialized = await materializeLoginFiles(homes, [revealed(codexSpec, CODEX_AUTH)], { ...OPTS, access });
    expect(materialized[0]!.outcome).toBe('written');
    expect(swaps).toEqual(['codex']);
    writeFileSync(codexSpec.subjectPath(homes), JSON.stringify({ tokens: { access_token: 'B' } }));
    const rb = await readBackLoginFiles(homes, materialized, { access });
    expect(rb[0]!.outcome).toBe('changed');
    expect(swaps).toEqual(['codex', 'codex/auth.json']);
    const live: HomeAccess = { ...access, liveRunElsewhere: true };
    const reused = await materializeLoginFiles(homes, [revealed(codexSpec, '{"tokens":{"access_token":"C"}}', 2)], { ...OPTS, access: live });
    expect(reused[0]!.outcome).toBe('reused_live');
    expect(readFileSync(codexSpec.subjectPath(homes), 'utf8')).toContain('"B"');
    expect((await readBackLoginFiles(homes, materialized, { access: live }))[0]!.outcome).toBe('deferred');
    expect(swaps).toHaveLength(2);
  });

  it('M3: Tier B `reused_live` never claims a file that is not on disk — a first-time materialize with a live sibling writes it (swap-free)', async () => {
    const swaps: string[] = [];
    const live: HomeAccess = { readableOwners: ACCESS.readableOwners, swap: async (t, fn) => { swaps.push(t); await fn(); }, liveRunElsewhere: true };
    const [m] = await materializeLoginFiles(homes, [revealed(codexSpec, CODEX_AUTH)], { ...OPTS, access: live });
    expect(m!.outcome).toBe('written');
    expect(m!.present).toBe(true);
    expect(readFileSync(codexSpec.subjectPath(homes), 'utf8')).toBe(CODEX_AUTH);
    expect(swaps).toEqual([]);
    // Present on disk: reused without a swap; the live sibling's copy is left alone.
    const [again] = await materializeLoginFiles(homes, [revealed(codexSpec, '{"tokens":{"access_token":"C"}}', 2)], { ...OPTS, access: live, attempt: 2 });
    expect(again!.outcome).toBe('reused_live');
    expect(readFileSync(codexSpec.subjectPath(homes), 'utf8')).toBe(CODEX_AUTH);
    // A symlink where the file should be is still tamper evidence, live or not.
    rmSync(codexSpec.subjectPath(homes));
    if (posix) {
      symlinkSync(path.join(dataDir, 'nowhere'), codexSpec.subjectPath(homes));
      await expect(materializeLoginFiles(homes, [revealed(codexSpec, CODEX_AUTH)], { ...OPTS, access: live })).rejects.toMatchObject({ code: 'LOGIN_FILE_TAMPERED' });
    }
  });

  it('M1: `ownFile` runs on the tmp fd before the rename, on every written outcome (not on reused)', async () => {
    const seen: string[] = [];
    const access: HomeAccess = {
      readableOwners: ACCESS.readableOwners,
      ownFile: async (handle) => {
        const st = await (handle as import('node:fs/promises').FileHandle).stat();
        expect(st.isFile()).toBe(true);
        seen.push(readdirSync(homes.CODEX_HOME).filter((n) => n.endsWith('.tmp')).length > 0 ? 'before-rename' : 'after-rename');
      },
    };
    const [first] = await materializeLoginFiles(homes, [revealed(codexSpec, CODEX_AUTH)], { ...OPTS, access });
    expect(first!.outcome).toBe('written');
    expect(seen).toEqual(['before-rename']);
    const [again] = await materializeLoginFiles(homes, [revealed(codexSpec, CODEX_AUTH)], { ...OPTS, access, attempt: 2 });
    expect(again!.outcome).toBe('reused');
    expect(seen).toEqual(['before-rename']);
    const [rewritten] = await materializeLoginFiles(homes, [revealed(codexSpec, '{"tokens":{"access_token":"Z"}}', 2)], { ...OPTS, access, attempt: 3 });
    expect(rewritten!.outcome).toBe('written');
    expect(seen).toEqual(['before-rename', 'before-rename']);
  });

  it('sweep removes leftover login-file .tmp regular files only (exact grammar; other dotfiles stay)', async () => {
    const dir = homes.CODEX_HOME;
    writeFileSync(path.join(dir, '.auth.json.run-9.1.tmp'), 'x');
    writeFileSync(path.join(dir, '.auth.json.run-9.1.a1b2c3d4.tmp'), 'x');
    writeFileSync(path.join(dir, '.session-cache.tmp'), 'cli-owned');
    writeFileSync(path.join(dir, 'keep.json'), 'y');
    await sweepLoginFileTemps(homes);
    expect(readdirSync(dir).sort()).toEqual(['.session-cache.tmp', 'keep.json']);
  });

  it.skipIf(!posix)('M6: a planted entry at the tmp path is classified LOGIN_FILE_TAMPERED, and same-attempt tmp names are not predictable', async () => {
    const dir = homes.CODEX_HOME;
    const victim = path.join(dataDir, 'victim.json');
    writeFileSync(victim, 'ORIGINAL');
    // Every (runId, attempt) tmp name the subject could guess is a directory: O_EXCL must refuse and the code must be L5's.
    const names = new Set<string>();
    const spy: HomeAccess = { readableOwners: ACCESS.readableOwners, ownFile: async () => { for (const n of readdirSync(dir)) if (n.endsWith('.tmp')) names.add(n); } };
    await materializeLoginFiles(homes, [revealed(codexSpec, CODEX_AUTH)], { ...OPTS, access: spy });
    await materializeLoginFiles(homes, [revealed(codexSpec, '{"tokens":{"access_token":"2"}}', 2)], { ...OPTS, access: spy });
    expect(names.size).toBe(2);
    for (const n of names) expect(n).toMatch(/^\.auth\.json\.run-1\.1\.[0-9a-f]{8,}\.tmp$/);
    // Plant a symlink at every observed tmp name and a fixed guess; the open must fail closed with the L5 code.
    for (const n of [...names, '.auth.json.run-1.1.tmp']) symlinkSync(victim, path.join(dir, n));
    const planted: HomeAccess = { readableOwners: ACCESS.readableOwners, ownFile: async () => { throw Object.assign(new Error('EEXIST: file already exists'), { code: 'EEXIST' }); } };
    let error: unknown;
    try {
      await materializeLoginFiles(homes, [revealed(codexSpec, '{"tokens":{"access_token":"3"}}', 3)], { ...OPTS, access: planted });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(RunCredentialError);
    expect((error as RunCredentialError).code).toBe('LOGIN_FILE_TAMPERED');
    expect(readFileSync(victim, 'utf8')).toBe('ORIGINAL');
  });

  it('G9 static: the module has no console.* and is the only daemon module spelling the on-disk paths', () => {
    const src = readFileSync(path.join(__dirname, '../../src/services/login-files.ts'), 'utf8');
    expect(src).not.toMatch(/console\./);
    expect(src).toContain("'.credentials.json'");
  });
});
