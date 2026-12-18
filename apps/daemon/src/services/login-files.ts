/**
 * User-owned agent login files on the daemon side (F15 §5.1).
 *
 * Pure filesystem + a fixed table. This module is the ONLY place the on-disk
 * location of a login file is spelled (G9: `pnpm guard` refuses the path
 * literals elsewhere); it never talks to the hub, never touches Express, and
 * never logs (no console output — bytes must not be able to leak through a log
 * line). Callers hand it revealed bytes and get value-free metadata back;
 * the only value-carrying shape is `ReadBack.value`, which the write-back
 * closure consumes and drops.
 *
 * Safety model (G3/G4/D5): a subject that can run code as the run actor owns
 * the per-user home and could plant symlinks there. The parent chain from the
 * home root down to the file's directory is opened component by component
 * (`O_DIRECTORY|O_NOFOLLOW`, `fstat` cross-checked against `lstat`), and every
 * file operation — the final `lstat`, the `O_EXCL|O_NOFOLLOW` tmp open, the
 * rename, and the read-back open — is addressed relative to that held
 * directory fd (openat semantics through `/proc/self/fd/<n>/<name>` on Linux,
 * the only platform a multi-user daemon runs on; elsewhere the walk is by path
 * and re-verified). Read-back decides on the fd only (`S_ISREG`, `nlink === 1`,
 * bounded size, owner set). Any surprise is `LOGIN_FILE_TAMPERED` and the run
 * does not start (L5); on read-back it is reported as `tampered` and nothing is
 * uploaded.
 */
import { createHash, randomBytes } from 'node:crypto';
import { constants as fsConstants, promises as fs } from 'node:fs';
import path from 'node:path';

import { LOGIN_FILE_MAX_BYTES, loginFilePresent } from '@open-design/contracts';

import { RunCredentialError } from './run-credentials-error.js';
import type { UserRuntimeHomes } from './user-runtime-homes.js';

export type LoginFileAgent = 'codex' | 'claude' | 'cursor-agent' | 'antigravity';
export type LoginFileMethod = 'oauth_file' | 'config';

export interface LoginFileSpec {
  agent: LoginFileAgent;
  fileKey: string;
  method: LoginFileMethod;
  /** Absolute on-disk path inside the per-user home root. */
  subjectPath: (homes: UserRuntimeHomes) => string;
  /** Structural "present" predicate (G10): shape only; values are never interpreted. */
  present: (json: unknown) => boolean;
}

/** The fixed `(agent, fileKey)` table; parity with hub `credential-file-names.ts` and contracts `HUB_CREDENTIAL_FILE_TABLE`. */
export const LOGIN_FILE_TABLE: readonly LoginFileSpec[] = [
  {
    agent: 'codex',
    fileKey: 'auth.json',
    method: 'oauth_file',
    subjectPath: (h) => path.join(h.CODEX_HOME, 'auth.json'),
    present: (json) => loginFilePresent('codex', 'auth.json', json),
  },
  {
    agent: 'claude',
    fileKey: '.credentials.json',
    method: 'oauth_file',
    subjectPath: (h) => path.join(h.CLAUDE_CONFIG_DIR, '.credentials.json'),
    present: (json) => loginFilePresent('claude', '.credentials.json', json),
  },
  {
    // Verified against the Cursor CLI (2026.11.17): on Linux its file store is
    // `$XDG_CONFIG_HOME/cursor/auth.json` ({accessToken, refreshToken, apiKey?}).
    // Runs and the login Pod pin XDG_CONFIG_HOME to HOME/.config.
    agent: 'cursor-agent',
    fileKey: 'auth.json',
    method: 'oauth_file',
    subjectPath: (h) => path.join(h.HOME, '.config', 'cursor', 'auth.json'),
    present: (json) => loginFilePresent('cursor-agent', 'auth.json', json),
  },
  {
    // Verified against Antigravity CLI (`agy` 1.6.0): with
    // AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 it reads/writes plain JSON at
    // `$HOME/.gemini/antigravity-cli/antigravity-oauth-token`.
    agent: 'antigravity',
    fileKey: 'antigravity-oauth-token',
    method: 'oauth_file',
    subjectPath: (h) => path.join(h.HOME, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
    present: (json) => loginFilePresent('antigravity', 'antigravity-oauth-token', json),
  },
];

/** Runtime agent id → login-file table agent, or null when the agent has no login files. */
export function loginFileAgentFor(agentId: string): LoginFileAgent | null {
  return LOGIN_FILE_TABLE.some((s) => s.agent === agentId) ? (agentId as LoginFileAgent) : null;
}

export function loginFileSpecsFor(agentId: string): LoginFileSpec[] {
  const agent = loginFileAgentFor(agentId);
  return agent ? LOGIN_FILE_TABLE.filter((s) => s.agent === agent) : [];
}

export function loginFileSpec(agent: string, fileKey: string): LoginFileSpec | null {
  return LOGIN_FILE_TABLE.find((s) => s.agent === agent && s.fileKey === fileKey) ?? null;
}

export function loginFileFingerprint(value: Buffer | string): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * P1: set when the file came from a routed credential (another owner's login
 * bound to a project / workspace / system scope, or the actor's own stored
 * login credential) instead of the actor's own F15 row. Write-back then goes
 * through the route, not `/me/credential-files`. Value-free.
 */
export interface LoginFileCredentialRef {
  credentialId: string;
  route: { projectId: string | null; workspaceId: string | null; runner: string };
  /** Whose login this is (#89): a run of anyone else borrows it, and the copy must not outlive the run. */
  ownerHubUserId?: string;
}

export interface RevealedLoginFile {
  spec: LoginFileSpec;
  value: Buffer;
  fingerprint: string;
  revision: number;
  credentialRef?: LoginFileCredentialRef;
}

/** Value-free record of one materialized file; safe on `run.*`, events, and the write-back queue. */
export interface MaterializedLoginFile {
  spec: LoginFileSpec;
  fingerprint: string;
  revision: number;
  /** `spec.present(JSON.parse(bytes))` at materialize time. */
  present: boolean;
  fpTail: string;
  /** `written` (tmp+rename), `reused` (skip rule), `reused_live` (uid Tier B with a live run). */
  outcome: 'written' | 'reused' | 'reused_live';
  credentialRef?: LoginFileCredentialRef;
}

/**
 * How the daemon may touch files inside this user's home (F15 §5.5). Derived
 * by the caller from the isolation kind; this module never consults isolation
 * state itself.
 */
export interface HomeAccess {
  /** uids an owned file may carry on read-back (`fstat`). */
  readableOwners: readonly number[];
  /**
   * uid Tier B: single-path ownership swap around an operation. `null` when
   * not needed (process/container/Tier A). `swap(path, fn)` must lchown to the
   * daemon, run `fn`, and lchown back — a planted symlink is never followed.
   */
  swap?: ((target: string, fn: () => Promise<void>) => Promise<void>) | null;
  /** uid Tier B: another run of this user is live, so a swap would race it. */
  liveRunElsewhere?: boolean;
  /**
   * uid (both tiers): hand a freshly written file to the subject. Called on the
   * still-open tmp fd BEFORE the rename (`fchown`), so the file the subject
   * finds at the table path is already its own; the prepare-time tree chown
   * never revisits a directory the leased uid already owns.
   */
  ownFile?: ((handle: { chown: (uid: number, gid: number) => Promise<void> }) => Promise<void>) | null;
}

export interface MaterializeOpts {
  hubUserId: string;
  runId: string;
  attempt: number;
  access: HomeAccess;
}

/**
 * Agents whose oauth login rotates its refresh token on every refresh (#89):
 * a refresh token is single-use, so two live copies of one login in two homes
 * means the second refresh replays a consumed token and the provider revokes
 * the whole token family. Cursor's login carries a refresh token too and is
 * treated the same way (not verified that it rotates; serializing is the safe side).
 */
const ROTATING_LOGIN_AGENTS: ReadonlySet<LoginFileAgent> = new Set(['codex', 'claude', 'cursor-agent', 'antigravity']);

export function isRotatingLogin(spec: Pick<LoginFileSpec, 'agent' | 'method'>): boolean {
  return spec.method === 'oauth_file' && ROTATING_LOGIN_AGENTS.has(spec.agent);
}

/**
 * The login a file IS, independent of whose home it is materialized into
 * (#89). A routed `legacy:file:<owner>:<agent>` credential is the owner's own
 * F15 row, so it names the same subject as the owner's personal file; another
 * routed credential is itself; an unrouted file is the actor's own row.
 */
export function loginFileLockSubject(hubUserId: string, credentialRef?: Pick<LoginFileCredentialRef, 'credentialId'> | null): string {
  if (!credentialRef) return `user:${hubUserId}`;
  const legacy = /^legacy:file:([^:]+):/.exec(credentialRef.credentialId);
  return legacy ? `user:${legacy[1]}` : `credential:${credentialRef.credentialId}`;
}

/**
 * Process-wide serialization per `(login, agent, fileKey)` (F15 M4, #89).
 * Materialize, read-back and the hub write-back of one login never interleave
 * — keyed on the LOGIN (`loginFileLockSubject`), not on the actor, so a
 * borrower's run and the owner's run of one shared login serialize too: a
 * retry's or another user's materialize waits for the previous read-back + PUT,
 * so a stale hub copy cannot clobber a CLI-rotated file mid-upload.
 */
const fileChains = new Map<string, Promise<unknown>>();

export function loginFileLockKey(subject: string, spec: Pick<LoginFileSpec, 'agent' | 'fileKey'>): string {
  return `${subject}\0${spec.agent}\0${spec.fileKey}`;
}

export async function withLoginFileLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = fileChains.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  fileChains.set(key, next);
  try {
    return await next;
  } finally {
    if (fileChains.get(key) === next) fileChains.delete(key);
  }
}

function tampered(agent: string, fileKey: string, detail: string): RunCredentialError {
  return new RunCredentialError('LOGIN_FILE_TAMPERED', `login file location for ${agent}/${fileKey} was altered (${detail}); the run was not started`, [agent]);
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

const PROC_SELF_FD = process.platform === 'linux' ? '/proc/self/fd' : null;

/**
 * A verified directory handle. `child(name)` addresses an entry relative to
 * the held fd: on Linux via the `/proc/self/fd/<n>/<name>` magic link, which
 * the kernel resolves against the open directory regardless of what the path
 * now names (openat semantics); elsewhere by path (best effort, single-user
 * development hosts).
 */
interface OpenedDir {
  handle: fs.FileHandle;
  path: string;
  child: (name: string) => string;
}

function childOf(dir: OpenedDir, name: string): string {
  return PROC_SELF_FD ? `${PROC_SELF_FD}/${dir.handle.fd}/${name}` : path.join(dir.path, name);
}

/** Open `p` as a real directory (never through a symlink at the final component) and prove the fd is the inode `lstat` saw. */
async function openRealDir(p: string, expected: { dev: number | bigint; ino: number | bigint } | null): Promise<OpenedDir | null> {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0);
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(p, flags);
  } catch {
    return null;
  }
  const st = await handle.stat().catch(() => null);
  if (!st || !st.isDirectory() || (expected && (st.dev !== expected.dev || st.ino !== expected.ino))) {
    await handle.close().catch(() => {});
    return null;
  }
  const dir: OpenedDir = { handle, path: p, child: (name) => childOf(dir, name) };
  return dir;
}

/**
 * Walk from `homes.root` (exclusive) down to `target`'s parent (inclusive),
 * one component at a time: each must be a real directory (`lstat` says so,
 * the `O_DIRECTORY|O_NOFOLLOW` fd agrees on dev/ino). With `create`, a missing
 * component is created 0700 relative to the verified parent; without it a
 * missing component yields `null`. Any symlink or non-directory is tamper
 * evidence. The caller owns the returned handle.
 */
async function openParentChain(homes: UserRuntimeHomes, target: string, spec: LoginFileSpec, mode: 'create' | 'existing'): Promise<OpenedDir | null> {
  if (!isInside(homes.root, target)) throw tampered(spec.agent, spec.fileKey, 'path escapes the home root');
  const rel = path.relative(homes.root, path.dirname(target));
  let cursor = await openRealDir(homes.root, null);
  if (!cursor) throw tampered(spec.agent, spec.fileKey, 'home root is not a directory');
  let handedOver = false;
  try {
    for (const segment of rel.split(path.sep).filter(Boolean)) {
      const at = cursor.child(segment);
      let st = await fs.lstat(at).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (st === null) {
        if (mode === 'existing') return null;
        await fs.mkdir(at, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'EEXIST') throw error;
        });
        st = await fs.lstat(at);
      }
      if (st.isSymbolicLink() || !st.isDirectory()) throw tampered(spec.agent, spec.fileKey, `${segment} is not a directory`);
      const next = await openRealDir(at, st);
      if (!next) throw tampered(spec.agent, spec.fileKey, `${segment} changed underneath`);
      next.path = path.join(cursor.path, segment);
      await cursor.handle.close().catch(() => {});
      cursor = next;
    }
    handedOver = true;
    return cursor;
  } finally {
    if (!handedOver) await cursor.handle.close().catch(() => {});
  }
}

/** Skip rule: the existing regular file already holds these bytes (decided on an O_NOFOLLOW fd). */
async function alreadyHolds(at: string, fingerprint: string): Promise<boolean> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(at, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch {
    return false;
  }
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size > LOGIN_FILE_MAX_BYTES) return false;
    const buffer = Buffer.alloc(st.size);
    const { bytesRead } = await handle.read(buffer, 0, st.size, 0);
    return bytesRead === st.size && loginFileFingerprint(buffer) === fingerprint;
  } catch {
    return false;
  } finally {
    await handle.close();
  }
}

async function writeAtomically(dir: OpenedDir, name: string, value: Buffer, spec: LoginFileSpec, opts: MaterializeOpts): Promise<void> {
  // `.<fileKey>.<runId>.<attempt>.<random>.tmp` (see LOGIN_FILE_TMP_PATTERN): the
  // random suffix keeps a subject that observed a prior attempt from pre-planting
  // the exact name; `O_EXCL` still refuses a guess and classifies it as tamper (M6).
  const tmpName = `.${spec.fileKey}.${opts.runId}.${opts.attempt}.${randomBytes(6).toString('hex')}.tmp`;
  const tmp = dir.child(tmpName);
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(tmp, flags, 0o600);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST' || code === 'ELOOP' || code === 'ENOTDIR') throw tampered(spec.agent, spec.fileKey, 'an entry was planted at the staging path');
    throw error;
  }
  try {
    await handle.writeFile(value);
    await handle.sync();
    if (opts.access.ownFile) await opts.access.ownFile(handle);
  } catch (error) {
    await handle.close().catch(() => {});
    await fs.rm(tmp, { force: true }).catch(() => {});
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST' || code === 'ELOOP') throw tampered(spec.agent, spec.fileKey, 'an entry was planted at the staging path');
    throw error;
  }
  await handle.close();
  try {
    await fs.rename(tmp, dir.child(name));
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
  await dir.handle.sync().catch(() => {});
}

function presentOf(spec: LoginFileSpec, value: Buffer): boolean {
  try {
    return spec.present(JSON.parse(value.toString('utf8')));
  } catch {
    return false;
  }
}

/**
 * Put every revealed file in place before spawn (G3). Refuses (and writes
 * nothing further) on the first tamper sign; files already materialized in
 * the same call stay, which is harmless (they are the hub's bytes at the
 * table's paths).
 */
export async function materializeLoginFiles(homes: UserRuntimeHomes, files: readonly RevealedLoginFile[], opts: MaterializeOpts): Promise<MaterializedLoginFile[]> {
  const out: MaterializedLoginFile[] = [];
  // M6: a prior attempt that died between the staging open and the rename left a plaintext tmp.
  if (files.length > 0) await sweepLoginFileTemps(homes).catch(() => {});
  for (const file of files) {
    const { spec } = file;
    if (file.value.length > LOGIN_FILE_MAX_BYTES) {
      throw new RunCredentialError('LOGIN_FILE_INVALID', `login file ${spec.agent}/${spec.fileKey} exceeds ${LOGIN_FILE_MAX_BYTES} bytes`, [spec.agent]);
    }
    const target = spec.subjectPath(homes);
    const meta = { spec, fingerprint: file.fingerprint, revision: file.revision, present: presentOf(spec, file.value), fpTail: file.fingerprint.slice(-4), ...(file.credentialRef ? { credentialRef: file.credentialRef } : {}) };
    const name = path.basename(target);
    const materialize = async (): Promise<MaterializedLoginFile['outcome']> => {
      const dir = (await openParentChain(homes, target, spec, 'create'))!;
      try {
        const at = dir.child(name);
        const st = await fs.lstat(at).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return null;
          throw error;
        });
        if (st !== null && (st.isSymbolicLink() || !st.isFile())) throw tampered(spec.agent, spec.fileKey, 'target is not a regular file');
        if (st !== null && await alreadyHolds(at, file.fingerprint)) return 'reused';
        await writeAtomically(dir, name, file.value, spec, opts);
        return 'written';
      } finally {
        await dir.handle.close().catch(() => {});
      }
    };
    const outcome = await withLoginFileLock(loginFileLockKey(loginFileLockSubject(opts.hubUserId, file.credentialRef), spec), async (): Promise<MaterializedLoginFile['outcome']> => {
      if (opts.access.swap) {
        if (opts.access.liveRunElsewhere) {
          // Tier B with a live sibling run: an EXISTING on-disk copy is the
          // freshest one, so it is reused without racing the swap (M3: only
          // when a regular file is really there). A missing file is written
          // swap-free — creating an entry needs no ownership flip, the daemon
          // holds CAP_DAC_OVERRIDE and `ownFile` hands it to the subject.
          const dir = (await openParentChain(homes, target, spec, 'existing'));
          if (dir) {
            try {
              const st = await fs.lstat(dir.child(name)).catch((error: NodeJS.ErrnoException) => {
                if (error.code === 'ENOENT') return null;
                throw error;
              });
              if (st !== null && (st.isSymbolicLink() || !st.isFile())) throw tampered(spec.agent, spec.fileKey, 'target is not a regular file');
              if (st !== null) return 'reused_live';
            } finally {
              await dir.handle.close().catch(() => {});
            }
          }
          return materialize();
        }
        let inner: MaterializedLoginFile['outcome'] = 'reused';
        await opts.access.swap(path.dirname(target), async () => {
          inner = await materialize();
        });
        return inner;
      }
      return materialize();
    });
    out.push({ ...meta, outcome });
  }
  return out;
}

/**
 * `tampered`: the path chain or the file itself is not what the daemon wrote
 * (symlink / non-regular / foreign owner / planted entry). `rejected`: a regular,
 * correctly-owned file the daemon still refuses to upload — hard-linked
 * (nlink > 1), over `LOGIN_FILE_MAX_BYTES`, or grown while being read. Both are
 * reported to the user as `invalid`; the distinction is diagnostic only.
 */
export type ReadBackOutcome = 'unchanged' | 'changed' | 'missing' | 'tampered' | 'rejected' | 'invalid' | 'deferred';

export interface ReadBack {
  spec: LoginFileSpec;
  /** Fingerprint the run started with (the hub's revision). */
  fingerprint: string;
  revision: number;
  outcome: ReadBackOutcome;
  /** Present only for `changed`; consumed and dropped by the write-back closure. */
  value?: Buffer;
  newFingerprint?: string;
  credentialRef?: LoginFileCredentialRef;
}

/**
 * fd-only read-back (G4/D5): `open(O_RDONLY|O_NOFOLLOW)` → `fstat` checks →
 * bounded read → hash → shape predicate. Never deletes and never uploads;
 * it only reports.
 */
async function readOne(homes: UserRuntimeHomes, target: string, m: MaterializedLoginFile, access: HomeAccess): Promise<ReadBack> {
  const base = { spec: m.spec, fingerprint: m.fingerprint, revision: m.revision };
  let dir: OpenedDir | null;
  try {
    dir = await openParentChain(homes, target, m.spec, 'existing');
  } catch {
    return { ...base, outcome: 'tampered' };
  }
  if (!dir) return { ...base, outcome: 'missing' };
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(dir.child(path.basename(target)), fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
  } catch (error) {
    await dir.handle.close().catch(() => {});
    const code = (error as NodeJS.ErrnoException).code;
    return { ...base, outcome: code === 'ENOENT' ? 'missing' : 'tampered' };
  }
  await dir.handle.close().catch(() => {});
  try {
    const st = await handle.stat();
    if (!st.isFile()) return { ...base, outcome: 'tampered' };
    if (process.platform !== 'win32' && !access.readableOwners.includes(st.uid)) return { ...base, outcome: 'tampered' };
    if (st.nlink !== 1 || st.size > LOGIN_FILE_MAX_BYTES) return { ...base, outcome: 'rejected' };
    const buffer = Buffer.alloc(st.size + 1);
    const { bytesRead } = await handle.read(buffer, 0, st.size + 1, 0);
    if (bytesRead > st.size) return { ...base, outcome: 'rejected' };
    const bytes = buffer.subarray(0, bytesRead);
    const newFingerprint = loginFileFingerprint(bytes);
    if (newFingerprint === m.fingerprint) return { ...base, outcome: 'unchanged' };
    if (!presentOf(m.spec, bytes)) return { ...base, outcome: 'invalid', newFingerprint };
    return { ...base, outcome: 'changed', value: Buffer.from(bytes), newFingerprint };
  } finally {
    await handle.close();
  }
}

export async function readBackLoginFiles(homes: UserRuntimeHomes, materialized: readonly MaterializedLoginFile[], opts: { access: HomeAccess }): Promise<ReadBack[]> {
  const out: ReadBack[] = [];
  for (const m of materialized) {
    const before = out.length;
    await readBackOne(homes, m, opts, out);
    if (m.credentialRef) for (let i = before; i < out.length; i += 1) out[i] = { ...out[i]!, credentialRef: m.credentialRef };
  }
  return out;
}

async function readBackOne(homes: UserRuntimeHomes, m: MaterializedLoginFile, opts: { access: HomeAccess }, out: ReadBack[]): Promise<void> {
  if (m.spec.method !== 'oauth_file') return;
  const target = m.spec.subjectPath(homes);
  if (!isInside(homes.root, target)) {
    out.push({ spec: m.spec, fingerprint: m.fingerprint, revision: m.revision, outcome: 'tampered' });
    return;
  }
  if (opts.access.swap) {
    if (opts.access.liveRunElsewhere) {
      out.push({ spec: m.spec, fingerprint: m.fingerprint, revision: m.revision, outcome: 'deferred' });
      return;
    }
    let result: ReadBack | null = null;
    await opts.access.swap(target, async () => {
      result = await readOne(homes, target, m, opts.access);
    });
    out.push(result ?? { spec: m.spec, fingerprint: m.fingerprint, revision: m.revision, outcome: 'tampered' });
    return;
  }
  out.push(await readOne(homes, target, m, opts.access));
}

/**
 * #89: remove a BORROWED login (another owner's, routed to this home) once its
 * run's write-back is settled, so the copy never outlives the run. A copy left
 * behind is a second live holder of a single-use refresh token: any later CLI
 * started in this home (the next run, an interactive `codex login`) refreshes
 * or revokes the owner's token family behind the owner's back. Removes only a
 * regular file whose bytes are still the ones this read-back saw (an unchanged
 * borrowed file, or the rotated bytes the hub now holds); never follows a
 * symlink. Returns whether a file was removed. Value-free.
 */
export async function discardBorrowedLoginFile(homes: UserRuntimeHomes, m: MaterializedLoginFile, expectedFingerprint: string, opts: { access: HomeAccess }): Promise<boolean> {
  const target = m.spec.subjectPath(homes);
  if (!isInside(homes.root, target)) return false;
  // uid Tier B with a sibling live run: the swap would race it; the copy stays until the next settled write-back.
  if (opts.access.swap && opts.access.liveRunElsewhere) return false;
  let removed = false;
  const unlink = async () => {
    let dir: OpenedDir | null;
    try {
      dir = await openParentChain(homes, target, m.spec, 'existing');
    } catch {
      return;
    }
    if (!dir) return;
    try {
      const at = dir.child(path.basename(target));
      const st = await fs.lstat(at).catch(() => null);
      if (!st || st.isSymbolicLink() || !st.isFile()) return;
      if (!(await alreadyHolds(at, expectedFingerprint))) return;
      await fs.rm(at, { force: true });
      removed = true;
    } finally {
      await dir.handle.close().catch(() => {});
    }
  };
  if (opts.access.swap) await opts.access.swap(path.dirname(target), unlink);
  else await unlink();
  return removed;
}

/** Distinct parent directories of every table entry (uid Tier A grants the daemon ACL on these at prepare). Pure path math. */
export function loginFileDirectories(homes: UserRuntimeHomes): string[] {
  return [...new Set(LOGIN_FILE_TABLE.map((s) => path.dirname(s.subjectPath(homes))))];
}

/** Exact staging-name grammar per table entry: `.<fileKey>.<runId>.<attempt>[.<random>].tmp`. */
function loginFileTmpPattern(fileKey: string): RegExp {
  const key = fileKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^\\.${key}\\.[A-Za-z0-9_-]+\\.\\d+(?:\\.[0-9a-f]+)?\\.tmp$`);
}

/**
 * Remove leftover staging files in the table's directories (crash between
 * open and rename). Only names matching the exact grammar for a table entry of
 * that directory are removed — a CLI's own `.something.tmp` is left alone —
 * and only regular files (never through a symlink). Called from `release` and
 * `destroy` of every isolation kind and before each materialize (M6).
 */
export async function sweepLoginFileTemps(homes: UserRuntimeHomes): Promise<void> {
  for (const dir of loginFileDirectories(homes)) {
    const patterns = LOGIN_FILE_TABLE.filter((s) => path.dirname(s.subjectPath(homes)) === dir).map((s) => loginFileTmpPattern(s.fileKey));
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile() || !patterns.some((re) => re.test(entry.name))) continue;
      await fs.rm(path.join(dir, entry.name), { force: true }).catch(() => {});
    }
  }
}

/** Names-only projection for the `credential_source` diagnostic (`codex/auth.json`). */
export function loginFileEventFields(m: readonly MaterializedLoginFile[]): { loginFiles: string[] } {
  return { loginFiles: m.map((x) => `${x.spec.agent}/${x.spec.fileKey}`).sort() };
}

/**
 * Interactive login (`services/agent-login.ts`): the fingerprint of an agent's
 * oauth login file right now (`null` when absent), and — after the login CLI
 * exited — its bytes through the same fd-only read-back a run uses. The value
 * is returned only when the file changed and passes the shape predicate.
 */
export async function snapshotLoginFile(homes: UserRuntimeHomes, agent: LoginFileAgent, access: HomeAccess): Promise<string | null> {
  const spec = LOGIN_FILE_TABLE.find((s) => s.agent === agent && s.method === 'oauth_file');
  if (!spec) return null;
  const [read] = await readBackLoginFiles(homes, [{ spec, fingerprint: '', revision: 0, present: false, fpTail: '', outcome: 'reused' }], { access });
  if (read) delete read.value;
  return read?.newFingerprint ?? null;
}

export async function readInteractiveLoginFile(homes: UserRuntimeHomes, agent: LoginFileAgent, before: string | null, access: HomeAccess): Promise<ReadBack | null> {
  const spec = LOGIN_FILE_TABLE.find((s) => s.agent === agent && s.method === 'oauth_file');
  if (!spec) return null;
  const [read] = await readBackLoginFiles(homes, [{ spec, fingerprint: before ?? '', revision: 0, present: false, fpTail: '', outcome: 'reused' }], { access });
  return read ?? null;
}
