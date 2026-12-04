// F13e §2.1 — the ONLY module in the daemon that spawns `git` for project
// history (guard G1 "project history git seam"). Every invocation is
// `execFile` with an allowlisted subcommand, an env built from scratch, and a
// per-call `-c` neutralization set: the in-tree `.git` is writable by agents
// inside the F13c subject, so repo-local config, hooks, and the shared index are
// treated as hostile input rather than trusted state.
//
// F14c §2 extends the same seam for remote verbs: an explicit `gitDir`
// (GitLab clones keep their git dir outside the rw-mounted work tree, I4), a
// leased credential delivered ONLY through `OD_GIT_CREDENTIAL` + a daemon-owned
// askpass (I1), the remote neutralization set (I2), stderr scrubbing (I10) and
// the push gate (I5). Managed in-tree repos never pass `gitDir` or
// `credential`, so their argv/env are byte-identical to F13e (I7).

import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { CREDENTIAL_ENV_NAMES } from '@open-design/contracts';

export const GIT_SUBCOMMANDS = [
  'init',
  'rev-parse',
  'read-tree',
  'update-index',
  'write-tree',
  'commit-tree',
  'update-ref',
  'log',
  'diff-tree',
  'ls-tree',
  'cat-file',
  'check-ignore',
  'count-objects',
  'gc',
  'fsck',
  'rev-list',
  'hash-object',
  // R3a: complete local graph transfer through stdin only; never a file transport.
  'pack-objects',
  'unpack-objects',
  // F14c remote seam.
  'remote',
  'fetch',
  'push',
  'ls-remote',
  'for-each-ref',
  'merge-base',
  'merge-tree',
  'symbolic-ref',
  // F14h design-system versions: `tag -a (-m <msg> | -F -) v<semver> <commit>` only.
  'tag',
] as const;

export type GitSubcommand = (typeof GIT_SUBCOMMANDS)[number];

/** Verbs that may carry a leased credential and always get the remote neutralization set. */
export const REMOTE_SUBCOMMANDS: ReadonlySet<GitSubcommand> = new Set<GitSubcommand>(['remote', 'fetch', 'push', 'ls-remote']);

/** Documented as never allowlisted (F14 D6): porcelain that rewrites the work tree or merges. */
export const FORBIDDEN_GIT_SUBCOMMANDS = ['merge', 'checkout', 'pull', 'clone', 'rebase', 'reset', 'stash', 'submodule', 'config', 'credential'] as const;
type ForbiddenGitSubcommand = (typeof FORBIDDEN_GIT_SUBCOMMANDS)[number];
// Type-level disjointness: a forbidden verb that lands in GIT_SUBCOMMANDS fails to compile here.
type AssertDisjoint = Extract<GitSubcommand, ForbiddenGitSubcommand> extends never ? true : never;
const forbiddenDisjoint: AssertDisjoint = true;
void forbiddenDisjoint;

/** Env keys that may appear in a git child's environment (H5). */
export const GIT_ENV_ALLOWLIST: ReadonlySet<string> = new Set([
  'PATH',
  'HOME',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_CONFIG_GLOBAL',
  'GIT_TERMINAL_PROMPT',
  'GIT_ASKPASS',
  'GIT_OPTIONAL_LOCKS',
  'LC_ALL',
  'TZ',
  'TMPDIR',
  'GIT_INDEX_FILE',
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_AUTHOR_DATE',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
  'GIT_COMMITTER_DATE',
  // F14c: external git dir (GitLab clones) and the leased credential.
  'GIT_DIR',
  'GIT_WORK_TREE',
  'OD_GIT_CREDENTIAL',
  // Windows needs these for process creation.
  'SYSTEMROOT',
  'SystemRoot',
  'COMSPEC',
  'PATHEXT',
]);

export const PROJECT_VERSION_ID_RE = /^[0-9a-f]{40}$/u;

export class ProjectHistoryError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: Record<string, unknown>;
  constructor(code: string, status: number, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ProjectHistoryError';
    this.code = code;
    this.status = status;
    if (details) this.details = details;
  }
}

export function assertVersionId(value: unknown): string {
  if (typeof value !== 'string' || !PROJECT_VERSION_ID_RE.test(value)) {
    throw new ProjectHistoryError('HISTORY_INVALID_VERSION_ID', 400, 'invalid version id');
  }
  return value;
}

export interface GitIdentity {
  name: string;
  email: string;
  /** Unix seconds; omitted → git's now. */
  date?: number;
}

/** Server-only expected-absent own-line capability, never a caller-provided SHA. */
export interface OwnBranchCreateTicket {
  readonly ref: string;
  readonly mintedAt: number;
}
const ownCreateTickets = new WeakSet<OwnBranchCreateTicket>();
export function mintOwnBranchCreateTicket(spec: import('../gitlab/refs.js').PushRefspec): OwnBranchCreateTicket {
  const [ref, destination, extra] = spec.split(':');
  if (!ref || ref !== destination || extra !== undefined || !/^refs\/heads\/od\/\d+-[a-z0-9._-]+\/[a-z0-9][a-z0-9-]{0,62}$/u.test(ref)) throw new Error('own creation requires a branded own refspec');
  const ticket = Object.freeze({ ref, mintedAt: Date.now() });
  ownCreateTickets.add(ticket);
  return ticket;
}

export interface GitRunOptions {
  cwd: string;
  /** Extra env: GIT_INDEX_FILE, identity. Keys must be in GIT_ENV_ALLOWLIST; never GIT_DIR/GIT_WORK_TREE/OD_GIT_CREDENTIAL. */
  env?: Record<string, string>;
  stdin?: Buffer | string;
  timeoutMs?: number;
  /** Exit codes accepted as non-error (e.g. `check-ignore` 1 = nothing ignored). */
  okExitCodes?: readonly number[];
  /**
   * F14c: git dir outside the work tree (`GIT_DIR=<gitDir>`, `GIT_WORK_TREE=<cwd>`).
   * Only GitLab clones set this; managed repos stay in-tree.
   */
  gitDir?: string;
  /** F14c: leased token, remote verbs only; delivered as `OD_GIT_CREDENTIAL` to the daemon askpass. */
  credential?: { token: string };
  /** F14c: required for `push`; the argv must be exactly `--porcelain -- <url> <spec>`. */
  pushRefspec?: string;
  /**
   * F14d J1: `'own'` (default) accepts only `<own ref>:<own ref>`; `'bootstrap'`
   * accepts only `refs/heads/<default>:refs/heads/<default>` together with a
   * `bootstrapTicket` claimed within the last 10 minutes.
   */
  pushKind?: 'own' | 'own-create' | 'bootstrap' | 'tag';
  bootstrapTicket?: BootstrapTicketShape;
  /** Exact own ref and fixed empty remote expectation; consumed before spawn. */
  ownCreateTicket?: OwnBranchCreateTicket;
  /**
   * F14g §3.2: `merge-tree` only — `-c attr.tree=<sha>` so `.gitattributes`
   * is read from THIS commit's tree (ours), never from the subject-writable
   * work tree (git ≥ 2.43; older git ignores the unknown key and falls back to
   * the work tree, which the daemon restores before every commit).
   */
  attrTree?: string;
  /**
   * B5: `merge-tree` only — run it the way GitLab's own merge does, WITHOUT the
   * `merge.ours.driver` pair, so a `merge=ours` path falls back to git's text
   * merge. Used to find paths the daemon keeps as "yours" but the provider
   * would refuse; never used to write a tree anyone commits.
   */
  withoutOursDriver?: boolean;
  /**
   * F14h H4: what the repo handle's record says the remote is. `pushKind:'tag'`
   * is accepted only for `'design-system'`; a project repo can never express a
   * tag push. Default `'project'`.
   */
  repoKind?: 'project' | 'design-system';
}

/**
 * Structural view of `scaffold-store.ts`'s branded `BootstrapTicket`: the seam
 * stays free of gitlab/ imports and checks only what it can — the claim age.
 */
export interface BootstrapTicketShape {
  readonly projectId: string;
  /** Unix ms of the SQL CAS claim. */
  readonly claimedAt: number;
}

export const BOOTSTRAP_TICKET_TTL_MS = 10 * 60_000;

export interface GitResult {
  stdout: Buffer;
  stderr: Buffer;
  exitCode: number;
}

export interface GitCallRecord {
  argv: string[];
  /** Safe to dump: `OD_GIT_CREDENTIAL` is replaced by `<redacted:N>`. */
  env: Record<string, string>;
  cwd: string;
  hadCredential: boolean;
}

export interface GitToolConfig {
  gitBin: string;
  /** `RUNTIME_DATA_DIR/git-home` — empty HOME for git; owns `no-hooks/` and the askpass stubs. */
  gitHome: string;
  configGlobal: string;
  /** F13e exit-1 stub: every non-credentialed call. */
  askpass: string;
  /** F14c: prints `oauth2` / `$OD_GIT_CREDENTIAL`; swapped in only when `credential` is set. */
  askpassCredential: string;
  /** F13c/F14c: subject-side no-credentials stub (`git-home/no-credentials`, 0755), process mode. */
  noCredentials: string;
  hooksPath: string;
  /** `OD_GITLAB_CA_BUNDLE` → `http.sslCAInfo`; null when unset or unusable. */
  caBundle: string | null;
  /**
   * e2e only (`OD_GITLAB_ALLOW_INSECURE_TEST=1`): the fake GitLab is plain
   * http, so `protocol.http.allow=always` is added and an `http:` url may
   * appear in argv. Never set in production; a startup warning names it.
   */
  allowInsecureRemote: boolean;
}

export const GIT_TIMEOUTS = {
  read: 20_000,
  commit: 60_000,
  gc: 120_000,
  remote: 120_000,
  fetchFull: 600_000,
  push: 300_000,
  lsRemote: 30_000,
} as const;

/** I2 — appended for remote verbs (+ `for-each-ref`); every pair is defence in depth against a hostile repo config. */
export function remoteNeutralizationArgs(cfg: Pick<GitToolConfig, 'caBundle' | 'allowInsecureRemote'>): string[] {
  const pairs: Array<[string, string]> = [
    ['protocol.allow', 'never'],
    ['protocol.https.allow', 'always'],
    ['http.followRedirects', 'initial'],
    ['credential.helper', ''],
    ['push.default', 'nothing'],
    ['fetch.prune', 'true'],
    ['submodule.recurse', 'false'],
    ['http.proxy', ''],
    ['http.sslVerify', 'true'],
    ['http.extraHeader', ''],
    ['core.askPass', ''],
    ['core.sshCommand', ''],
    ['http.lowSpeedLimit', '1000'],
    ['http.lowSpeedTime', '60'],
  ];
  if (cfg.caBundle) pairs.push(['http.sslCAInfo', cfg.caBundle]);
  if (cfg.allowInsecureRemote) pairs.push(['protocol.http.allow', 'always']);
  return pairs.flatMap(([key, value]) => ['-c', `${key}=${value}`]);
}

const REMOTE_NEUTRALIZED: ReadonlySet<string> = new Set<string>([...REMOTE_SUBCOMMANDS, 'for-each-ref']);

/**
 * F14g §3.2 (judge F1) — `merge=ours` in `.gitattributes` names a merge
 * DRIVER, and git only honours it when `merge.ours.driver` is configured. The
 * daemon makes system/global config unreadable and never writes repo-local
 * `merge.*`, so without this pair a both-changed `*.js` produced a marker hunk
 * instead of keeping ours. `true` is the builtin idiom: the driver "command"
 * exits 0 and leaves `%A` (ours) in place — no external program ever runs
 * (D6). Applied to `merge-tree` ONLY, so every other verb's argv is unchanged.
 */
export const MERGE_TREE_NEUTRALIZED: ReadonlySet<GitSubcommand> = new Set<GitSubcommand>(['merge-tree']);
export function mergeTreeNeutralizationArgs(attrTree?: string, opts: { withoutOursDriver?: boolean } = {}): string[] {
  const pairs = opts.withoutOursDriver ? [] : ['-c', 'merge.ours.driver=true', '-c', 'merge.ours.name=keep ours (Design Loom)'];
  if (attrTree) pairs.push('-c', `attr.tree=${attrTree}`);
  return pairs;
}
const PUSH_FORBIDDEN_FLAGS = new Set(['--force', '-f', '--delete', '-d', '--mirror', '--all', '--tags', '--force-with-lease', '--prune', '--branches']);
const ENV_ALLOWLIST_PLAIN_ONLY_FROM_RUN = new Set(['GIT_DIR', 'GIT_WORK_TREE', 'OD_GIT_CREDENTIAL']);
const URL_USERINFO_RE = /\/\/[^/@\s]*@/u;

/** Very small structural URL check shared with refs.ts (kept here so the seam has no gitlab/ import). */
function assertArgvUrl(url: string, allowInsecure: boolean): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('remote url is not an absolute URL');
  }
  if (parsed.username || parsed.password || URL_USERINFO_RE.test(url)) throw new Error('remote url must not carry credentials');
  if (parsed.protocol !== 'https:' && !(allowInsecure && parsed.protocol === 'http:')) throw new Error('remote url must be https');
  if (parsed.search || parsed.hash) throw new Error('remote url must not carry a query or fragment');
}

/** Default-branch name grammar (mirrors `refs.ts` `isDefaultBranchName`; duplicated so the seam has no gitlab/ import). */
const DEFAULT_BRANCH_RE = /^[a-z0-9][a-z0-9._-]{0,254}$/u;
function isDefaultBranchNameShape(name: string): boolean {
  return DEFAULT_BRANCH_RE.test(name) && !name.startsWith('od/') && !name.includes('..') && !name.endsWith('.lock');
}
/** F14h/F16: `refs/tags/v<major>.<minor>.<patch>` or `refs/tags/v<n>` (mirrors `refs.ts` `isTagRefspecShape`; duplicated so the seam has no gitlab/ import). */
const DS_TAG_REF_RE = /^refs\/tags\/v(?:(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)|[1-9]\d*)$/u;
const DS_TAG_NAME_RE = /^v(?:(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)|[1-9]\d*)$/u;
const SHA40_RE = /^[0-9a-f]{40}$/u;

/**
 * F14h H2 — `tag` argv must be exactly `-a -m <message> <v-name> <40-hex>` or
 * `-a -F - <v-name> <40-hex>` (message on stdin). No `-f`, no `-d`, no listing,
 * no symbolic target: a tag never moves and is only ever created on an object
 * id the caller already verified.
 */
function assertTagShape(args: readonly string[], opts: GitRunOptions): void {
  if (opts.credential) throw new Error('tag never carries a credential');
  const viaStdin = args.length === 5 && args[0] === '-a' && args[1] === '-F' && args[2] === '-';
  const viaMessage = args.length === 5 && args[0] === '-a' && args[1] === '-m' && typeof args[2] === 'string' && args[2].length > 0;
  if (!viaStdin && !viaMessage) throw new Error('tag argv must be exactly -a (-m <message> | -F -) <name> <commit>');
  if (viaStdin && opts.stdin === undefined) throw new Error('tag -F - needs the message on stdin');
  if (!DS_TAG_NAME_RE.test(args[3]!)) throw new Error('tag name must be v<major>.<minor>.<patch> or v<n>');
  if (!SHA40_RE.test(args[4]!)) throw new Error('tag target must be a 40-hex object id');
}

/**
 * I5 / F14d J1 — push argv must be exactly `--porcelain -- <url> <spec>`.
 * `pushKind:'own'` (default): `spec` is `<own ref>:<own ref>`.
 * `pushKind:'bootstrap'`: `spec` is `refs/heads/<default>:refs/heads/<default>`
 * AND a `bootstrapTicket` claimed within `BOOTSTRAP_TICKET_TTL_MS` is present.
 * The argv shape is identical for both kinds; nothing else can target `main`.
 */
function assertPushShape(args: readonly string[], opts: GitRunOptions, allowInsecure: boolean, now = Date.now()): void {
  const spec = opts.pushRefspec;
  if (typeof spec !== 'string' || spec.length === 0) throw new Error('push requires a branded pushRefspec');
  if (spec.startsWith('+') || spec.startsWith(':') || !spec.includes(':')) throw new Error('push refspec shape refused');
  const [src, dst] = spec.split(':');
  if (!src || src !== dst) throw new Error('push refspec shape refused');
  const kind = opts.pushKind ?? 'own';
  if (kind !== 'own-create' && opts.ownCreateTicket) throw new Error('an own creation ticket only rides with pushKind own-create');
  if (kind === 'own-create') {
    const ticket = opts.ownCreateTicket;
    if (!ticket || !ownCreateTickets.has(ticket) || ticket.ref !== src || now - ticket.mintedAt > 30_000 || now < ticket.mintedAt
      || opts.bootstrapTicket || !opts.credential) throw new Error('own creation requires an unused server ticket and leased credential');
    const expectedAbsent = `--force-with-lease=${src}:`;
    if (args.length !== 5 || args[0] !== '--porcelain' || args[1] !== expectedAbsent || args[2] !== '--' || args[4] !== spec) throw new Error('own creation argv must carry only the fixed expected-absent condition');
    assertArgvUrl(args[3]!, allowInsecure);
    return;
  }
  if (kind === 'tag') {
    // F14h H2/H4: only a design-system repo may push a version tag, and only as `refs/tags/v<x>:refs/tags/v<x>`.
    if (opts.repoKind !== 'design-system') throw new Error('tag push is only allowed on a design-system repo');
    if (opts.bootstrapTicket) throw new Error('a bootstrap ticket only rides with pushKind bootstrap');
    if (!DS_TAG_REF_RE.test(src)) throw new Error('tag push refspec shape refused');
  } else if (kind === 'bootstrap') {
    const ticket = opts.bootstrapTicket;
    if (!ticket || typeof ticket !== 'object' || typeof ticket.projectId !== 'string' || ticket.projectId.length === 0 || typeof ticket.claimedAt !== 'number' || !Number.isFinite(ticket.claimedAt)) {
      throw new Error('bootstrap push requires a claimed BootstrapTicket');
    }
    if (now - ticket.claimedAt > BOOTSTRAP_TICKET_TTL_MS || ticket.claimedAt - now > 60_000) throw new Error('bootstrap ticket expired');
    if (!src.startsWith('refs/heads/') || !isDefaultBranchNameShape(src.slice('refs/heads/'.length))) throw new Error('bootstrap push may only target the default branch');
  } else {
    if (kind !== 'own') throw new Error('push kind refused');
    if (opts.bootstrapTicket) throw new Error('a bootstrap ticket only rides with pushKind bootstrap');
    if (!src.startsWith('refs/heads/od/')) throw new Error('push refspec shape refused');
  }
  for (const arg of args) {
    if (PUSH_FORBIDDEN_FLAGS.has(arg) || arg.startsWith('+') || arg.startsWith('--force') || arg.startsWith('--delete') || arg.startsWith('--mirror') || arg.startsWith('--all') || arg.startsWith('--tags')) {
      throw new Error(`push flag refused: ${arg}`);
    }
  }
  if (args.length !== 4 || args[0] !== '--porcelain' || args[1] !== '--' || args[3] !== spec) throw new Error('push argv must be exactly --porcelain -- <url> <refspec>');
  assertArgvUrl(args[2]!, allowInsecure);
}

/** I10 — replaces the credential (and its last 8 chars) in text destined for errors or logs. */
export function scrubCredential(text: string, token: string | undefined): string {
  if (!token) return text;
  let out = text.split(token).join('<credential>');
  const tail = token.slice(-8);
  if (tail.length >= 4) out = out.split(tail).join('<credential>');
  return out;
}

/** Test/dump helper: `OD_GIT_CREDENTIAL` → `<redacted:N>`. */
export function redactGitEnv(env: Record<string, string>): Record<string, string> {
  if (!('OD_GIT_CREDENTIAL' in env)) return { ...env };
  return { ...env, OD_GIT_CREDENTIAL: `<redacted:${env.OD_GIT_CREDENTIAL!.length}>` };
}

export const GIT_MAX_BUFFER = 64 * 1024 * 1024;

function neutralizationArgs(repoRoot: string, cfg: GitToolConfig): string[] {
  const pairs: Array<[string, string]> = [
    ['core.hooksPath', cfg.hooksPath],
    ['core.fsmonitor', 'false'],
    ['core.pager', 'cat'],
    ['core.autocrlf', 'false'],
    ['core.safecrlf', 'false'],
    ['core.symlinks', 'false'],
    ['core.quotepath', 'off'],
    ['core.longpaths', 'true'],
    ['commit.gpgsign', 'false'],
    ['gc.auto', '0'],
    ['log.showSignature', 'false'],
    ['diff.external', ''],
    ['diff.noprefix', 'false'],
    ['safe.directory', repoRoot],
  ];
  return pairs.flatMap(([key, value]) => ['-c', `${key}=${value}`]);
}

/** Baseline env (H5): built from scratch, never a `process.env` spread. */
export function baseGitEnv(cfg: GitToolConfig): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: cfg.gitHome,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: cfg.configGlobal,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: cfg.askpass,
    GIT_OPTIONAL_LOCKS: '0',
    LC_ALL: 'C',
    TZ: 'UTC',
    TMPDIR: os.tmpdir(),
  };
  if (process.platform === 'win32') {
    for (const key of ['SYSTEMROOT', 'SystemRoot', 'COMSPEC', 'PATHEXT']) {
      const value = process.env[key];
      if (typeof value === 'string') env[key] = value;
    }
  }
  return env;
}

export function identityEnv(author: GitIdentity, committer: GitIdentity): Record<string, string> {
  const env: Record<string, string> = {
    GIT_AUTHOR_NAME: author.name,
    GIT_AUTHOR_EMAIL: author.email,
    GIT_COMMITTER_NAME: committer.name,
    GIT_COMMITTER_EMAIL: committer.email,
  };
  if (typeof author.date === 'number' && Number.isFinite(author.date)) env.GIT_AUTHOR_DATE = `${Math.floor(author.date)} +0000`;
  if (typeof committer.date === 'number' && Number.isFinite(committer.date)) env.GIT_COMMITTER_DATE = `${Math.floor(committer.date)} +0000`;
  return env;
}

// Pathspecs are always `:(literal,top)<path>` magic. GIT_LITERAL_PATHSPECS is
// deliberately NOT set: git parses no magic at all under it, so the two are
// mutually exclusive and the explicit per-path form is the one that composes.
export function literalPathspec(relPath: string): string {
  return `:(literal,top)${relPath}`;
}

export type GitExecFile = typeof execFile;

export interface GitTool {
  readonly config: GitToolConfig;
  run(subcommand: GitSubcommand, args: readonly string[], opts: GitRunOptions): Promise<GitResult>;
  /** Test seam: every spawn, in order. */
  readonly calls: GitCallRecord[];
}

async function fileExists(p: string): Promise<boolean> {
  try {
    const st = await fs.stat(p);
    return st.isFile();
  } catch {
    return false;
  }
}

/** `OD_GIT_BIN` when it names an absolute existing regular file; else `git` on PATH. */
export async function resolveGitBin(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const candidate = env.OD_GIT_BIN;
  if (typeof candidate === 'string' && path.isAbsolute(candidate) && (await fileExists(candidate))) return candidate;
  return 'git';
}

export const ASKPASS_CREDENTIAL_POSIX = '#!/bin/sh\ncase "$1" in *sername*) printf \'oauth2\\n\';; *) printf \'%s\\n\' "$OD_GIT_CREDENTIAL";; esac\n';
// F7 fix: string substitution, no pipe. `%P:sername=%` removes the substring; unequal → the prompt asked for a username.
export const ASKPASS_CREDENTIAL_WINDOWS = '@echo off\r\nset "P=%~1"\r\nif /i not "%P:sername=%"=="%P%" (echo oauth2) else (echo %OD_GIT_CREDENTIAL%)\r\n';
export const NO_CREDENTIALS_POSIX = '#!/bin/sh\nexit 1\n';
export const NO_CREDENTIALS_WINDOWS = '@echo off\r\nexit /b 1\r\n';

/**
 * `OD_GITLAB_CA_BUNDLE` must name an absolute existing regular file; anything
 * else is a startup warning and `null` (`http.sslVerify=false` is unreachable).
 */
export async function resolveCaBundle(env: NodeJS.ProcessEnv = process.env, warn: (message: string) => void = (m) => console.warn(m)): Promise<string | null> {
  const raw = env.OD_GITLAB_CA_BUNDLE;
  if (typeof raw !== 'string' || raw.length === 0) return null;
  if (!path.isAbsolute(raw) || !(await fileExists(raw))) {
    warn(`[gitlab] OD_GITLAB_CA_BUNDLE ignored: not an absolute path to an existing file`);
    return null;
  }
  return raw;
}

/** Creates `git-home/` 0700 (+ `no-hooks/`, the F13e exit-1 askpass, the F14c credential askpass, the process-mode no-credentials stub, empty global config on Windows). */
export async function prepareGitHome(dataDir: string, options: { env?: NodeJS.ProcessEnv; warn?: (message: string) => void } = {}): Promise<Omit<GitToolConfig, 'gitBin'>> {
  const gitHome = path.join(dataDir, 'git-home');
  const hooksPath = path.join(gitHome, 'no-hooks');
  await fs.mkdir(hooksPath, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') await fs.chmod(gitHome, 0o700).catch(() => undefined);
  const win = process.platform === 'win32';
  const askpass = path.join(gitHome, win ? 'askpass.cmd' : 'askpass.sh');
  if (!(await fileExists(askpass))) {
    await fs.writeFile(askpass, win ? NO_CREDENTIALS_WINDOWS : NO_CREDENTIALS_POSIX, { mode: 0o755 });
  }
  const askpassCredential = path.join(gitHome, win ? 'askpass-credential.cmd' : 'askpass-credential.sh');
  // Always rewritten: the script is daemon-owned and its shape may change between releases.
  await fs.writeFile(askpassCredential, win ? ASKPASS_CREDENTIAL_WINDOWS : ASKPASS_CREDENTIAL_POSIX, { mode: 0o700 });
  if (!win) await fs.chmod(askpassCredential, 0o700).catch(() => undefined);
  const noCredentials = path.join(gitHome, win ? 'no-credentials.cmd' : 'no-credentials');
  await fs.writeFile(noCredentials, win ? NO_CREDENTIALS_WINDOWS : NO_CREDENTIALS_POSIX, { mode: 0o755 });
  if (!win) await fs.chmod(noCredentials, 0o755).catch(() => undefined);
  let configGlobal = os.devNull;
  if (win) {
    configGlobal = path.join(gitHome, 'gitconfig.empty');
    if (!(await fileExists(configGlobal))) await fs.writeFile(configGlobal, '');
  }
  const env = options.env ?? process.env;
  const warn = options.warn ?? ((m: string) => console.warn(m));
  const caBundle = await resolveCaBundle(env, warn);
  const allowInsecureRemote = env.OD_GITLAB_ALLOW_INSECURE_TEST === '1';
  if (allowInsecureRemote) warn('[gitlab] OD_GITLAB_ALLOW_INSECURE_TEST=1: plain-http GitLab remotes are allowed (test harness only)');
  return { gitHome, configGlobal, askpass, askpassCredential, noCredentials, hooksPath, caBundle, allowInsecureRemote };
}

export function parseGitVersion(text: string): [number, number] | null {
  const m = /git version (\d+)\.(\d+)/u.exec(text);
  if (!m) return null;
  return [Number(m[1]), Number(m[2])];
}

export interface CreateGitToolOptions {
  config: GitToolConfig;
  execFileImpl?: GitExecFile;
  /**
   * #27: narrow this instance to a subset of `GIT_SUBCOMMANDS`; everything
   * else answers "not allowlisted" without spawning. A verb outside
   * `GIT_SUBCOMMANDS` (or an empty list) is a programming error and throws here.
   */
  subcommands?: readonly GitSubcommand[];
}

export function createGitTool(options: CreateGitToolOptions): GitTool {
  const { config } = options;
  const exec = options.execFileImpl ?? execFile;
  const calls: GitCallRecord[] = [];
  if (options.subcommands !== undefined) {
    const known = new Set<string>(GIT_SUBCOMMANDS);
    const unknown = options.subcommands.filter((verb) => !known.has(verb));
    if (options.subcommands.length === 0 || unknown.length > 0) {
      throw new Error(`git tool subcommands must be a non-empty subset of GIT_SUBCOMMANDS${unknown.length ? ` (not allowed: ${unknown.join(', ')})` : ''}`);
    }
  }
  const subcommands = new Set<string>(options.subcommands ?? GIT_SUBCOMMANDS);

  async function run(subcommand: GitSubcommand, args: readonly string[], opts: GitRunOptions): Promise<GitResult> {
    if (!subcommands.has(subcommand)) throw new Error(`git subcommand not allowlisted: ${subcommand}`);
    if (subcommand === 'pack-objects' && (args.join(' ') !== '--stdout --revs' || typeof opts.stdin !== 'string' || !/^[0-9a-f]{40}\n$/u.test(opts.stdin))) throw new Error('pack-objects accepts one daemon-resolved commit on stdin only');
    if (subcommand === 'unpack-objects' && (args.join(' ') !== '-r' || !Buffer.isBuffer(opts.stdin) || opts.stdin.length > GIT_MAX_BUFFER || opts.stdin.subarray(0, 4).toString('ascii') !== 'PACK')) throw new Error('unpack-objects accepts a bounded pack on stdin only');
    for (const arg of args) {
      if (typeof arg !== 'string' || arg.includes('\0')) throw new Error('invalid git argument');
    }
    for (const key of Object.keys(opts.env ?? {})) {
      if (ENV_ALLOWLIST_PLAIN_ONLY_FROM_RUN.has(key)) throw new Error(`git env key ${key} is set by run() only`);
    }
    const isRemote = REMOTE_SUBCOMMANDS.has(subcommand);
    if (opts.credential && !isRemote) throw new Error(`credential is only allowed for remote subcommands (${subcommand})`);
    if (opts.credential && (typeof opts.credential.token !== 'string' || opts.credential.token.length === 0)) throw new Error('empty credential');
    if (subcommand === 'push') assertPushShape(args, opts, config.allowInsecureRemote);
    if (opts.attrTree !== undefined && (subcommand !== 'merge-tree' || !PROJECT_VERSION_ID_RE.test(opts.attrTree))) throw new Error('attrTree is a 40-hex id for merge-tree only');
    if (opts.withoutOursDriver !== undefined && subcommand !== 'merge-tree') throw new Error('withoutOursDriver is for merge-tree only');
    if (subcommand === 'tag') assertTagShape(args, opts);
    if (typeof opts.gitDir === 'string' && (!path.isAbsolute(opts.gitDir) || opts.gitDir.includes('\0'))) throw new Error('gitDir must be an absolute path');
    const env = { ...baseGitEnv(config), ...(opts.env ?? {}) };
    if (opts.gitDir) {
      env.GIT_DIR = opts.gitDir;
      env.GIT_WORK_TREE = opts.cwd;
    }
    const token = opts.credential?.token;
    if (token) {
      env.GIT_ASKPASS = config.askpassCredential;
      env.OD_GIT_CREDENTIAL = token;
    }
    for (const key of Object.keys(env)) {
      if (!GIT_ENV_ALLOWLIST.has(key) || CREDENTIAL_ENV_NAMES.has(key)) throw new Error(`git env key not allowlisted: ${key}`);
    }
    const argv = [
      ...neutralizationArgs(opts.cwd, config),
      ...(opts.gitDir ? ['-c', `safe.directory=${opts.gitDir}`] : []),
      ...(REMOTE_NEUTRALIZED.has(subcommand) ? remoteNeutralizationArgs(config) : []),
      ...(MERGE_TREE_NEUTRALIZED.has(subcommand) ? mergeTreeNeutralizationArgs(opts.attrTree, { withoutOursDriver: opts.withoutOursDriver === true }) : []),
      subcommand,
      ...args,
    ];
    for (const arg of argv) {
      if (token && arg.includes(token)) throw new Error('credential must not appear in argv');
      if (/^http\.extraHeader=.+/u.test(arg) || /^Authorization:/iu.test(arg)) throw new Error('http.extraHeader / Authorization must not appear in argv');
    }
    if (subcommand === 'push' && opts.pushKind === 'own-create') {
      // All shape/env/credential checks above ran without consuming it. A
      // ticket is spent once at the actual child-spawn boundary.
      if (!opts.ownCreateTicket || !ownCreateTickets.delete(opts.ownCreateTicket)) throw new Error('own creation ticket was already consumed');
    }
    calls.push({ argv, env: redactGitEnv(env), cwd: opts.cwd, hadCredential: Boolean(token) });
    const okExit = new Set(opts.okExitCodes ?? [0]);
    return await new Promise<GitResult>((resolve, reject) => {
      const child = exec(
        config.gitBin,
        argv,
        {
          cwd: opts.cwd,
          env,
          maxBuffer: GIT_MAX_BUFFER,
          timeout: opts.timeoutMs ?? GIT_TIMEOUTS.read,
          windowsHide: true,
          encoding: 'buffer',
        },
        (error, stdout, stderr) => {
          const outBuf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout ?? ''));
          const errBuf = Buffer.isBuffer(stderr) ? stderr : Buffer.from(String(stderr ?? ''));
          const err = error as (NodeJS.ErrnoException & { code?: number | string; killed?: boolean; signal?: string }) | null;
          if (err) {
            const code = typeof err.code === 'number' ? err.code : null;
            if (code !== null && okExit.has(code)) {
              resolve({ stdout: outBuf, stderr: errBuf, exitCode: code });
              return;
            }
            const rawStderr = errBuf.toString('utf8');
            const failure = isRemote
              // I10: remote failures carry scrubbed stderr and drop `cause` (the exec error echoes argv/env).
              ? new GitCommandError(subcommand, code, scrubCredential(rawStderr, token), undefined)
              : new GitCommandError(subcommand, code, rawStderr, err);
            reject(failure);
            return;
          }
          resolve({ stdout: outBuf, stderr: errBuf, exitCode: 0 });
        },
      );
      if (child.stdin) {
        if (opts.stdin !== undefined) {
          child.stdin.on('error', () => {});
          child.stdin.end(opts.stdin);
        } else {
          child.stdin.end();
        }
      }
    });
  }

  return { config, run, calls };
}

export class GitCommandError extends Error {
  readonly subcommand: string;
  readonly exitCode: number | null;
  readonly stderr: string;
  readonly cause?: unknown;
  constructor(subcommand: string, exitCode: number | null, stderr: string, cause?: unknown) {
    super(`git ${subcommand} failed${exitCode !== null ? ` (exit ${exitCode})` : ''}: ${stderr.trim().slice(0, 500)}`);
    this.name = 'GitCommandError';
    this.subcommand = subcommand;
    this.exitCode = exitCode;
    this.stderr = stderr;
    if (cause !== undefined) this.cause = cause;
  }
}

export function isGitMissingError(err: unknown): boolean {
  const cause = (err as { cause?: { code?: string } } | null)?.cause;
  return cause?.code === 'ENOENT' || (err as { code?: string } | null)?.code === 'ENOENT';
}

/** Splits `-z` output into fields, dropping the trailing empty element. */
export function splitNul(buf: Buffer): string[] {
  const text = buf.toString('utf8');
  if (text.length === 0) return [];
  const parts = text.split('\0');
  if (parts[parts.length - 1] === '') parts.pop();
  return parts;
}

/**
 * #27 G3 — the single-user read credential source's `git credential fill`
 * (specs/current/agent-gitlab-access.md §4). It lives here because this module
 * is the only one that spawns `git`; it is NOT part of `GitTool` (whose verb set
 * keeps `credential` forbidden): it never touches a repository, runs with the
 * USER's HOME (that is where their credential helper is configured), prompts
 * disabled, and an env built from scratch. Single-user only — on a single-user
 * daemon the agent runs as the same OS user and could ask the helper itself,
 * so this is a uniform tool surface, not a security boundary.
 *
 * Returns the helper's password, or null when no helper answers. The value is
 * read from stdout and returned; nothing here logs or keeps it.
 */
export async function gitCredentialFill(input: {
  gitBin: string;
  /** Instance URL; only its protocol and host (with port) are sent. */
  url: string;
  env: { PATH?: string | undefined; HOME?: string | undefined };
  timeoutMs?: number;
}): Promise<string | null> {
  const url = new URL(input.url);
  const protocol = url.protocol.replace(/:$/u, '');
  const host = url.host;
  if (!/^https?$/u.test(protocol) || !host || /[\r\n\0]/u.test(host)) throw new Error('git credential fill needs an http(s) URL');
  const env: Record<string, string> = { GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '', GCM_INTERACTIVE: 'never' };
  if (input.env.PATH) env.PATH = input.env.PATH;
  if (input.env.HOME) env.HOME = input.env.HOME;
  return await new Promise<string | null>((resolve) => {
    const child = execFile(
      input.gitBin,
      ['-c', 'core.askPass=', 'credential', 'fill'],
      { env, timeout: input.timeoutMs ?? GIT_TIMEOUTS.read, maxBuffer: 64 * 1024, windowsHide: true, encoding: 'utf8' },
      (error, stdout) => {
        if (error) {
          resolve(null);
          return;
        }
        const password = String(stdout).split('\n').find((line) => line.startsWith('password='))?.slice('password='.length).replace(/\r$/u, '') ?? '';
        resolve(password.length > 0 ? password : null);
      },
    );
    child.stdin?.on('error', () => {});
    child.stdin?.end(`protocol=${protocol}\nhost=${host}\n\n`);
  });
}
