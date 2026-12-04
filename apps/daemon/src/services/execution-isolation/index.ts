/**
 * Execution isolation layer (F13c).
 *
 * Every agent child process the daemon starts is spawned, signalled, probed
 * and reaped through ONE `ExecutionIsolation` instance. Two implementations
 * share the contract:
 *
 * - `process` (`./process.ts`) — today's behaviour byte-for-byte: a detached
 *   host child whose process group the daemon may signal. Constructed
 *   unconditionally in single-user mode; nothing else is even loaded.
 * - `kubernetes` (`./kubernetes.ts`) — a per-project Pod on the daemon's
 *   persistent volume. Runs are exec streams fenced by the immutable Pod UID.
 *
 * Ownership is opaque to callers: `run.processGroupId` stores
 * `encodeOwnership(ownership)` — a number for host pgids, a string token for
 * Pod attempts. Every termination step decodes the token and dispatches
 * to the implementation; `process.kill(-pgid)` exists only in `process.ts`
 * (enforced by `pnpm guard` "execution isolation kill path").
 */
import type { ChildProcess } from 'node:child_process';
import path from 'node:path';
import type { AgentRuntimeEnvironment, ApiErrorCode, AuthIsolationKind } from '@open-design/contracts';

import type { CommandInvocation } from '@open-design/platform';

import type { RunActor } from '../../auth/principal.js';
import type { AgentLaunchResolution } from '../../runtimes/launch.js';
import type { RuntimeAgentDef, RuntimeExecOptions } from '../../runtimes/types.js';
import type { KubernetesClient } from './kubernetes-client.js';
import { createProcessIsolation } from './process.js';

/** `process` | `kubernetes` (the uid mode was retired; preflight refuses it). */
export type IsolationKind = AuthIsolationKind;

export type RunOwnership =
  | { kind: 'process'; pgid: number | null }
  | { kind: 'kubernetes'; subjectId: string; podUid: string; runId: string; attempt: number; pidFile: string /* HOST path */ };

export type IsolationErrorCode = Extract<ApiErrorCode, `ISOLATION_${string}`>;

export class IsolationError extends Error {
  readonly code: IsolationErrorCode;
  readonly retryable: boolean;

  constructor(code: IsolationErrorCode, message: string, retryable = false) {
    super(message);
    this.name = 'IsolationError';
    this.code = code;
    this.retryable = retryable;
  }
}

export function isIsolationError(value: unknown): value is IsolationError {
  return value instanceof IsolationError
    || (typeof value === 'object' && value !== null && (value as { name?: unknown }).name === 'IsolationError'
      && typeof (value as { code?: unknown }).code === 'string');
}

/** Run error code for a prepare/spawn failure: the IsolationError code, else `ISOLATION_UNAVAILABLE`. */
export function isolationErrorCode(error: unknown): IsolationErrorCode {
  return isIsolationError(error) ? error.code : 'ISOLATION_UNAVAILABLE';
}

export const KUBERNETES_OWNERSHIP_PREFIX = 'od-pod:';

/**
 * Serialized ownership stored on `run.processGroupId`: a number (or null) for
 * process, `od-pod:<subjectId>:<podUid>:<runId>:<attempt>` for Kubernetes. The
 * token embeds `<runId>/pid.<attempt>` implicitly, so an escalation
 * timer that captured a dead generation's token can never hit the successor.
 */
export function encodeOwnership(ownership: RunOwnership): number | string | null {
  if (ownership.kind === 'process') return ownership.pgid;
  return `${KUBERNETES_OWNERSHIP_PREFIX}${ownership.subjectId}:${ownership.podUid}:${ownership.runId}:${ownership.attempt}`;
}

/**
 * Inverse of `encodeOwnership`. `kind` is the daemon's active isolation kind;
 * a numeric token decodes to the process kind's host-pgid shape. A string token that
 * does not match the active mode's grammar decodes to `null` (never signalled).
 * Legacy Docker `od-exec:` tokens are deliberately never adopted as Pods.
 */
export function decodeOwnership(value: number | string | null | undefined, kind: IsolationKind): RunOwnership | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') {
    if (kind === 'kubernetes' || !Number.isInteger(value) || value <= 0) return null;
    return { kind: 'process', pgid: value };
  }
  if (kind !== 'kubernetes' || typeof value !== 'string' || !value.startsWith(KUBERNETES_OWNERSHIP_PREFIX)) return null;
  const parts = value.slice(KUBERNETES_OWNERSHIP_PREFIX.length).split(':');
  if (parts.length !== 4) return null;
  const [subjectId = '', podUid = '', runId = '', attemptRaw = ''] = parts;
  const attempt = Number(attemptRaw);
  if (![subjectId, podUid, runId].every((part) => /^[A-Za-z0-9_.-]{1,128}$/u.test(part))
    || !/^\d+$/.test(attemptRaw) || !Number.isSafeInteger(attempt)) return null;
  // `pidFile` is a host path the Kubernetes implementation re-derives from its own
  // roots; the token deliberately carries no filesystem path.
  return { kind: 'kubernetes', subjectId, podUid, runId, attempt, pidFile: '' };
}

export interface IsolationHandle {
  readonly kind: IsolationKind;
  /** `'process'` | `od-user-<hubUserId>` | `od-user-<hubUserId>-<projectId>` */
  readonly subjectId: string;
  readonly hubUserId: string | null;
  /** non-null only in per-project scope */
  readonly projectId: string | null;
  /** Cache scope for capabilities/detection: `''` | `kubernetes:<imageDigest>` */
  readonly cacheScope: string;
  readonly hostRoots: { home: string; runTmp: string; odData: string } | null;
  /**
   * Subject-side constants applied last in `spawn()`: HOME, PATH, OD_BIN,
   * OD_NODE_BIN, OD_HYPERFRAMES_BIN, OD_DATA_DIR, OD_DAEMON_URL,
   * OD_ISOLATION_SUBJECT. `{}` for process.
   */
  readonly envOverrides: Readonly<Record<string, string>>;
}

export interface PrepareInput {
  actor: RunActor | null;
  projectId: string | null;
  /** host cwd from ensureProject; null for no-project runs */
  projectDir: string | null;
  /**
   * F14c: what kind of project `projectDir` is, so the impl never reads
   * metadata. `'gitlab'` refuses the `projectsDir/<id>` fallback
   * (`ISOLATION_PROJECT_DIR_REQUIRED`) and `scope:'user'`
   * (`ISOLATION_SCOPE_UNSUPPORTED`). Optional for older callers (= unknown).
   */
  projectKind?: 'managed' | 'imported' | 'gitlab' | null;
  /** linkedDirs, imported baseDir */
  extraRoots: ReadonlyArray<{ host: string; mode: 'ro' | 'rw' }>;
  reason: 'run' | 'login-prewarm' | 'restart-prewarm' | 'probe';
}

export interface IsolationSpawnOptions {
  runId: string;
  /** run.retryAttemptCount ?? 0 */
  attempt: number;
  /** fully assembled host env; impl applies mapEnv */
  env: NodeJS.ProcessEnv;
  /** HOST cwd; impl applies mapPath */
  cwd: string;
  stdio: ['pipe' | 'ignore', 'pipe', 'pipe'];
  /** Complete plain-text stdin; framed protocols retain the live pipe. */
  stdinPrompt?: string;
  windowsVerbatimArguments?: boolean | undefined;
  lifecycle?: { mark(name: string): void };
}

export interface IsolationSpawnResult {
  child: ChildProcess;
  ownership: RunOwnership;
  subjectEnv: NodeJS.ProcessEnv;
  promptDeliveredAtSpawn?: boolean;
}

export interface IsolationPreflightReport {
  warnings: string[];
  image?: { ref: string; digest: string } | null;
  /** Interpreters the agent image reported at preflight; prompts name them so agents do not probe. */
  agentRuntime?: AgentRuntimeEnvironment | null;
}

export interface IsolationSubjectStatus {
  subjectId: string;
  hubUserId: string;
  projectId: string | null;
  state: 'running' | 'stopped' | 'missing';
  liveRuns: number;
  lastActivityAt: number;
  imageDigest?: string;
}

export interface IsolationSubjectActionResult {
  /** Subject ids that were removed by this call. */
  removed: string[];
  /** Always false since the uid mode was retired; kept for the route/CLI contract. */
  leaseReleased: boolean;
}

/**
 * F14c §6.4 — a realpath'd rw source under `<dataDir>/users/` must belong to
 * `hubUserId`: the first segment after `users/` is the owner. Closes the
 * `users/V/clones/p → users/U/clones/p` symlink case that a bare "is under the
 * data root" allowlist accepts. Paths outside `users/` are not this check's
 * business and pass.
 */
export function assertOwnUserTree(realPath: string, usersRoot: string, hubUserId: string): void {
  const prefix = path.resolve(usersRoot) + path.sep;
  const resolved = path.resolve(realPath);
  if (!resolved.startsWith(prefix)) return;
  const owner = resolved.slice(prefix.length).split(path.sep)[0];
  if (owner !== hubUserId) throw new IsolationError('ISOLATION_PATH_UNMOUNTED', 'a run path belongs to another user');
}

/**
 * F14c §6.3 — subject-side git env, applied AFTER `mapEnv` so an
 * `agentCliEnv` `GIT_ASKPASS=/evil` cannot win. `askpass` is the mode-specific
 * no-credentials stub (exit 1), traversable by the run uid.
 */
export function subjectGitEnv(askpass: string): Readonly<Record<string, string>> {
  return Object.freeze({ GIT_ASKPASS: askpass, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' });
}

/** F14c §6.1 — `projectKind:'gitlab'` refuses the projects-dir fallback and the shared `scope:'user'`. */
export function assertGitLabProjectPrepare(input: Pick<PrepareInput, 'projectKind' | 'projectDir' | 'projectId'>, scope: 'user' | 'project'): void {
  if (input.projectKind !== 'gitlab') return;
  if (!input.projectDir) throw new IsolationError('ISOLATION_PROJECT_DIR_REQUIRED', 'a GitLab-backed project needs its clone work tree as the run directory');
  if (scope === 'user') throw new IsolationError('ISOLATION_SCOPE_UNSUPPORTED', 'per-user clones cannot be mounted into a shared user-scope subject');
}

/** The per-user runtime trees an operator `purge` deletes (AGENTS.md data contract). */
export const USER_RUNTIME_TREE_NAMES = ['home', 'claude', 'codex', 'run-tmp', 'run-inputs', 'od-data', 'clones'] as const;

export type IsolationSubjectEvent = {
  type: 'created' | 'started' | 'reused' | 'stopped' | 'removed' | 'force_stopped' | 'exec_failed' | 'recreated';
  subjectId: string;
  hubUserId: string;
  runIds?: string[];
  durationMs?: number;
  reason?: string;
};

/**
 * Classification of a Pod-exec client exit. `null` means "the agent's
 * own exit code" (no reclassification).
 */
export type IsolationExecExitClass =
  | { code: 'ISOLATION_EXEC_FAILED' | 'ISOLATION_AGENT_NOT_IN_IMAGE' | 'ISOLATION_EXEC_LOST'; message: string }
  | { signal: NodeJS.Signals }
  | null;

export interface ExecutionIsolation {
  readonly kind: IsolationKind;
  /** throws IsolationError on hard failure */
  preflight(): Promise<IsolationPreflightReport>;
  /** daemon listener origin; Kubernetes uses its configured Service origin */
  setDaemonUrl(url: string): void;
  /** idempotent, memoized in-flight per subjectId */
  prepare(input: PrepareInput): Promise<IsolationHandle>;
  /** synchronous, like `child_process.spawn` */
  spawn(handle: IsolationHandle, invocation: CommandInvocation, opts: IsolationSpawnOptions): IsolationSpawnResult;
  /** throws IsolationError('ISOLATION_PATH_UNMOUNTED') */
  mapPath(handle: IsolationHandle, hostPath: string): string;
  /** pure */
  mapEnv(handle: IsolationHandle, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
  /** created 0700 on first call */
  runTmpDir(handle: IsolationHandle, runId: string): { host: string; subject: string };
  signal(ownership: RunOwnership, signal: NodeJS.Signals): Promise<boolean>;
  isAlive(ownership: RunOwnership): Promise<boolean>;
  waitForExit(ownership: RunOwnership, timeoutMs: number): Promise<boolean>;
  /**
   * Windows-only host process-tree teardown (process kind). Other kinds
   * resolve to `null` so the caller falls through to the direct-child path.
   */
  terminateWin32Tree(
    child: ChildProcess | null,
    opts: {
      gracefulWaitMs: number;
      termGraceMs: number;
      killGraceMs: number;
      onGraceElapsed?: () => void;
      /** After a signal was actually delivered to the still-owned direct child. */
      onChildSignal?: () => void;
    },
  ): Promise<{ quiescent: boolean; forced: boolean; remainingPids: number[]; error?: string } | null>;
  resolveAgentLaunch(
    handle: IsolationHandle,
    def: RuntimeAgentDef,
    configuredEnv: Record<string, string | undefined>,
  ): AgentLaunchResolution;
  /** null handle = shared probe subject */
  exec(
    handle: IsolationHandle | null,
    cmd: string,
    args: string[],
    opts: RuntimeExecOptions,
  ): Promise<{ stdout: string; stderr: string }>;
  /**
   * Reclassify a Pod-exec client exit: 125/126 → EXEC_FAILED, 127 with
   * no agent output → AGENT_NOT_IN_IMAGE, 128+n after a daemon signal → the
   * signal; client death while the agent is alive → EXEC_LOST. Process
   * returns null (no reclassification).
   */
  classifyExecExit(
    ownership: RunOwnership,
    exit: { code: number | null; signal: NodeJS.Signals | null; agentOutputBytes: number },
  ): Promise<IsolationExecExitClass>;
  release(handle: IsolationHandle, runId: string): Promise<void>;
  /**
   * F15 §5.5: how the daemon may touch login files inside this user's home.
   * Both kinds: daemon-owned, no swap. `runId` is the caller's own run, which
   * does not count as "elsewhere".
   */
  homeAccess(hubUserId: string, runId: string | null): LoginFileHomeAccess;
  /**
   * Interactive agent login: a throwaway Pod that mounts ONLY the
   * user's own runtime home (no workspace, no data projection, no daemon URL)
   * and runs `command` with stdio piped. `null` on kinds that have no
   * Pod to run it in (process): the caller answers
   * `ISOLATION_UNSUPPORTED_SURFACE`.
   */
  startLoginSubject?(input: LoginSubjectInput): ChildProcess | null;
  /** Force-remove a login Pod by name (idempotent). */
  removeLoginSubject?(name: string): Promise<void>;
  /**
   * `destroy` first awaits `deps.beforeDestroy?.(hubUserId)` (F15 G5: the
   * server flushes pending login-file write-backs) before any tree is touched.
   */
  destroy(hubUserId: string, reason: 'logout' | 'revoked' | 'idle' | 'shutdown' | 'admin'): Promise<void>;
  /**
   * Operator `stop` (§6 routes): `destroy(hubUserId, 'admin')` that REFUSES
   * with `ISOLATION_SUBJECT_BUSY` while the user has a live run instead of
   * deferring. Homes are kept.
   */
  stop(hubUserId: string): Promise<IsolationSubjectActionResult>;
  /**
   * Operator `purge` (§5): `stop` plus deletion of every per-user runtime
   * tree (`users/<id>/{home,claude,codex,run-tmp,run-inputs,od-data}`).
   * Refuses `ISOLATION_SUBJECT_BUSY` while a run is
   * live. The process kind has nothing to purge and answers an empty result.
   */
  purge(hubUserId: string): Promise<IsolationSubjectActionResult>;
  shutdown(): Promise<void>;
  subjects(): IsolationSubjectStatus[];
  on(event: 'subject', cb: (e: IsolationSubjectEvent) => void): () => void;
}

export interface LoginSubjectInput {
  hubUserId: string;
  /** Unique Pod name; the caller keeps it for `removeLoginSubject`. */
  name: string;
  /** argv inside the image, executable first. */
  command: string[];
  /** Extra env (never a credential). */
  env?: Record<string, string>;
}

/** Structural twin of `services/login-files.ts` `HomeAccess` (kept here so the isolation layer does not import it). */
export interface LoginFileHomeAccess {
  readableOwners: readonly number[];
  swap?: ((target: string, fn: () => Promise<void>) => Promise<void>) | null;
  liveRunElsewhere?: boolean;
  /** Optional hook run on the staging fd before rename (F15 M1); no current kind provides one. */
  ownFile?: ((handle: { chown: (uid: number, gid: number) => Promise<void> }) => Promise<void>) | null;
}

export interface IsolationResourceDirs {
  skills: string;
  designSystems: string;
  craft: string;
  designTemplates: string;
  userSkills: string;
  userDesignSystems: string;
  userDesignTemplates: string;
  projectRoot: string;
}

/**
 * Minimal SQLite surface the isolation layer needs (`exec` for migrations,
 * `prepare` for statements). `better-sqlite3`'s Database satisfies it;
 * tests pass an in-memory instance.
 */
export interface IsolationDb {
  exec(sql: string): unknown;
  prepare(sql: string): {
    run(...params: unknown[]): unknown;
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
  };
  transaction?<T extends (...args: never[]) => unknown>(fn: T): T;
}

export interface CreateExecutionIsolationDeps {
  kind: IsolationKind;
  /** RUNTIME_DATA_DIR */
  dataDir: string;
  /** PROJECTS_DIR */
  projectsDir: string;
  resourceDirs: IsolationResourceDirs;
  odNextRunInputsRoot: string;
  uploadDir: string;
  daemonInstanceId: string;
  db: IsolationDb | null;
  /** read ONCE here, never inside methods */
  env: NodeJS.ProcessEnv;
  now?: () => number;
  log?: (line: string) => void;
  /** tests */
  spawnImpl?: typeof import('node:child_process').spawn;
  /** tests */
  kubernetes?: KubernetesClient;
  /** bare-host daemon build revision (compared against the image label) */
  daemonRevision?: string | null;
  /** test seam: platform override */
  platform?: NodeJS.Platform;
  /** test seam: `process.getuid()` override */
  hostUid?: number;
  /** test seam: filesystem realpath override (defaults to `fs.realpathSync`) */
  realpath?: (p: string) => string;
  /**
   * F14c §6.3 (process kind, multi-user only): the daemon-owned no-credentials
   * askpass (`git-home/no-credentials`) applied to every agent child. Unset on
   * a single-user daemon so its env stays byte-identical (I7).
   */
  subjectGitAskpass?: string | null;
  /** F15 G5: awaited at the top of `destroy` (never on a timer while a subject is alive). Errors are swallowed. */
  beforeDestroy?: (hubUserId: string, reason: 'logout' | 'revoked' | 'idle' | 'shutdown' | 'admin') => Promise<void>;
  /**
   * F15 M5: fired (not awaited) by `release` when a user's last live run is
   * gone — the server re-arms deferred login-file write-backs there instead of
   * waiting for `destroy`. Kubernetes kind only; the process kind has no
   * per-user live set.
   */
  afterLastRelease?: (hubUserId: string) => Promise<void>;
}

/** Daemon-owned home: the only readable owner is the daemon itself. */
export function daemonOwnedHomeAccess(hostUid: number = process.getuid?.() ?? 0): LoginFileHomeAccess {
  return { readableOwners: [hostUid], swap: null, liveRunElsewhere: false };
}

/** Fire-and-forget `afterLastRelease` (F15 M5). Errors are swallowed. */
export function fireAfterLastRelease(deps: Pick<CreateExecutionIsolationDeps, 'afterLastRelease' | 'log'>, hubUserId: string): void {
  if (!deps.afterLastRelease) return;
  void deps.afterLastRelease(hubUserId).catch((error) => {
    deps.log?.(`[isolation] afterLastRelease(${hubUserId}) failed: ${(error as Error).message}`);
  });
}

/** Wrap `destroy` so `beforeDestroy` runs first (F15 G5). */
export async function runBeforeDestroy(deps: Pick<CreateExecutionIsolationDeps, 'beforeDestroy' | 'log'>, hubUserId: string, reason: 'logout' | 'revoked' | 'idle' | 'shutdown' | 'admin'): Promise<void> {
  if (!deps.beforeDestroy) return;
  try {
    await deps.beforeDestroy(hubUserId, reason);
  } catch (error) {
    deps.log?.(`[isolation] beforeDestroy(${hubUserId}) failed: ${(error as Error).message}`);
  }
}

/**
 * Construct the isolation implementation for `deps.kind`. `process` is a
 * static import; `kubernetes` is dynamic so a single-user daemon never loads
 * the Kubernetes client.
 */
export async function createExecutionIsolation(deps: CreateExecutionIsolationDeps): Promise<ExecutionIsolation> {
  switch (deps.kind) {
    case 'process':
      return createProcessIsolation(deps);
    case 'kubernetes': {
      const { createKubernetesIsolation } = await import('./kubernetes.js');
      return createKubernetesIsolation(deps);
    }
    default: {
      const exhaustive: never = deps.kind;
      throw new IsolationError('ISOLATION_UNAVAILABLE', `unknown execution isolation kind: ${String(exhaustive)}`);
    }
  }
}

/** Simple typed event fan-out shared by the implementations. */
export function createSubjectEventBus(): {
  emit(event: IsolationSubjectEvent): void;
  on(cb: (e: IsolationSubjectEvent) => void): () => void;
} {
  const listeners = new Set<(e: IsolationSubjectEvent) => void>();
  return {
    emit(event) {
      for (const cb of [...listeners]) {
        try {
          cb(event);
        } catch {
          // Observers never break the isolation layer.
        }
      }
    },
    on(cb) {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
  };
}
