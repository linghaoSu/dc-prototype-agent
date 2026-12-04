/**
 * `process` execution isolation (F13c §3) — today's behaviour, moved.
 *
 * `spawn` reproduces the option object the run seam in `server.ts` used to
 * build inline (pinned by `tests/execution-isolation/process.test.ts`), and
 * `signal` / `isAlive` carry the former `runs.ts` process-group helpers
 * verbatim. This module is the ONLY place in the daemon that
 * may call `process.kill(-pgid)` (guard rule "execution isolation kill path").
 */
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { collectProcessTreePids, listProcessSnapshots, stopProcesses } from '@open-design/platform';

import { execAgentFile } from '../../runtimes/invocation.js';
import { spawnAgentProcess } from '../../runtimes/agent-process.js';
import { resolveHostAgentLaunch } from '../../runtimes/launch.js';
import {
  createSubjectEventBus,
  daemonOwnedHomeAccess,
  runBeforeDestroy,
  subjectGitEnv,
  IsolationError,
  type CreateExecutionIsolationDeps,
  type ExecutionIsolation,
  type IsolationHandle,
  type RunOwnership,
} from './index.js';
import { sweepLoginFileTemps } from '../login-files.js';
import { ensureUserRuntimeHomes, isValidHubUserId, userRuntimeHomes } from '../user-runtime-homes.js';

export const PROCESS_HANDLE: IsolationHandle = Object.freeze({
  kind: 'process',
  subjectId: 'process',
  hubUserId: null,
  projectId: null,
  cacheScope: '',
  hostRoots: null,
  envOverrides: Object.freeze({}),
}) as IsolationHandle;

const PROCESS_PREPARED = Promise.resolve(PROCESS_HANDLE);

function ownershipPgid(ownership: RunOwnership): number | null {
  if (ownership.kind === 'kubernetes') return null;
  return Number.isInteger(ownership.pgid) ? (ownership.pgid as number) : null;
}

/**
 * `process.kill(-pgid, sig)`; `false` when the group is gone (ESRCH) or not
 * applicable (win32 / no pgid). Any other error still counts as "attempted" —
 * the group signal was the right action to take.
 */
export function signalHostProcessGroup(
  pgid: number | null,
  signal: NodeJS.Signals | 0,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === 'win32' || pgid === null || !Number.isInteger(pgid)) return false;
  try {
    process.kill(-pgid, signal);
    return true;
  } catch (err) {
    return (err as { code?: string })?.code !== 'ESRCH';
  }
}

export function hostProcessGroupIsAlive(pgid: number | null, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === 'win32' || pgid === null || !Number.isInteger(pgid)) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string })?.code !== 'ESRCH';
  }
}

export async function waitForHostProcessGroupExit(
  pgid: number | null,
  timeoutMs: number,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (Date.now() < deadline) {
    if (!hostProcessGroupIsAlive(pgid, platform)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !hostProcessGroupIsAlive(pgid, platform);
}

function childHasExited(child: ChildProcess | null | undefined): boolean {
  return !child || child.exitCode !== null || child.signalCode !== null;
}

function waitForChildExit(child: ChildProcess | null, timeoutMs: number): Promise<boolean> {
  if (childHasExited(child)) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const done = (value: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child?.off?.('close', onClose);
      child?.off?.('exit', onClose);
      resolve(value);
    };
    const onClose = () => done(true);
    const timer = setTimeout(() => done(childHasExited(child)), Math.max(0, timeoutMs));
    child?.once?.('close', onClose);
    child?.once?.('exit', onClose);
  });
}

/**
 * Windows process-tree teardown (moved from `runs.ts terminateProcessTree`):
 * snapshot the descendant tree of `child.pid`, bounded SIGTERM/SIGKILL, then
 * verify and reap any late descendant a wrapper created while handling
 * SIGTERM.
 */
export async function terminateWin32ProcessTree(
  child: ChildProcess,
  {
    gracefulWaitMs,
    termGraceMs,
    killGraceMs,
    onGraceElapsed,
    onChildSignal,
  }: { gracefulWaitMs: number; termGraceMs: number; killGraceMs: number; onGraceElapsed?: () => void; onChildSignal?: () => void },
): Promise<{ quiescent: boolean; forced: boolean; remainingPids: number[]; error?: string }> {
  const childPid = child.pid as number;
  const initialSnapshots = await listProcessSnapshots();
  let enumerationVerified = initialSnapshots.length > 0;
  let childExitedDuringGrace = childHasExited(child);
  if (gracefulWaitMs > 0) {
    childExitedDuringGrace = await waitForChildExit(child, gracefulWaitMs);
    if (!childExitedDuringGrace) onGraceElapsed?.();
  }
  const refreshedSnapshots = await listProcessSnapshots();
  enumerationVerified &&= refreshedSnapshots.length > 0;
  const snapshots = [...initialSnapshots, ...refreshedSnapshots];
  const pids = collectProcessTreePids(snapshots, [childPid])
    .filter((pid) => !childExitedDuringGrace || pid !== childPid);
  const terminationPids = pids.length > 0 || childExitedDuringGrace ? pids : [childPid];
  // Report only a signal actually delivered to the direct child while the
  // daemon still owned it (#8514): not one it exited from on its own.
  const childStillOwned = !childExitedDuringGrace && !childHasExited(child);
  const onSignal = (pid: number) => { if (childStillOwned && pid === childPid) onChildSignal?.(); };
  const result = await stopProcesses(terminationPids, { termGraceMs, killGraceMs, onSignal });

  const verificationSnapshots = await listProcessSnapshots();
  enumerationVerified &&= verificationSnapshots.length > 0;
  const livePids = new Set(verificationSnapshots.map((snapshot) => snapshot.pid));
  let remainingPids = collectProcessTreePids(
    [...snapshots, ...verificationSnapshots],
    [childPid, ...pids],
  ).filter((pid) => livePids.has(pid));
  let forcedPids = result.forcedPids;

  if (enumerationVerified && remainingPids.length > 0) {
    const followUp = await stopProcesses(remainingPids, { termGraceMs: 0, killGraceMs, onSignal });
    forcedPids = [...new Set([...forcedPids, ...followUp.forcedPids])];
    const finalSnapshots = await listProcessSnapshots();
    enumerationVerified &&= finalSnapshots.length > 0;
    const finalLivePids = new Set(finalSnapshots.map((snapshot) => snapshot.pid));
    remainingPids = collectProcessTreePids(
      [...snapshots, ...verificationSnapshots, ...finalSnapshots],
      [...pids, ...remainingPids],
    ).filter((pid) => finalLivePids.has(pid));
  }
  return {
    quiescent: enumerationVerified && remainingPids.length === 0,
    forced: forcedPids.length > 0,
    remainingPids,
    ...(!enumerationVerified ? { error: 'process enumeration unavailable' } : {}),
  };
}

export function createProcessIsolation(
  deps: Pick<CreateExecutionIsolationDeps, 'spawnImpl' | 'platform' | 'subjectGitAskpass' | 'beforeDestroy' | 'log'> & { dataDir?: string },
): ExecutionIsolation {
  const spawnImpl = deps.spawnImpl ?? nodeSpawn;
  // Injectable so process.test.ts can assert the win32 branch (detached:false,
  // pgid:null) on a POSIX runner.
  const platform = deps.platform ?? process.platform;
  const bus = createSubjectEventBus();
  const tmp = os.tmpdir();
  // F14c §6.3: on a multi-user process daemon the child gets the no-credentials
  // askpass; single-user keeps `PROCESS_HANDLE` (empty overrides) and the
  // caller's env object untouched.
  const handle: IsolationHandle = deps.subjectGitAskpass
    ? Object.freeze({ ...PROCESS_HANDLE, envOverrides: subjectGitEnv(deps.subjectGitAskpass) })
    : PROCESS_HANDLE;
  const prepared = Promise.resolve(handle);
  const applyOverrides = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
    (deps.subjectGitAskpass ? { ...env, ...handle.envOverrides } : env);
  // F14g §5.3 (process kind, multi-user only): a run WITH an actor gets a
  // per-user handle whose `runTmpDir(handle, runId)` is
  // `users/<hubUserId>/run-tmp/<runId>` (0700, removed by `release`) instead of
  // the shared `os.tmpdir()`, so two users' — or two runs' — scratch trees never
  // collide. No-actor callers (single-user, probes) keep `PROCESS_HANDLE`; #27
  // G2 gives them `os.tmpdir()/od-run-<runId>` (0700, removed by `release`)
  // instead of the shared `os.tmpdir()` itself, so a GitLab snapshot or any
  // other per-run scratch tree never outlives its run.
  const userHandles = new Map<string, IsolationHandle>();
  const userHandleFor = (hubUserId: string): IsolationHandle => {
    const hit = userHandles.get(hubUserId);
    if (hit) return hit;
    const homes = ensureUserRuntimeHomes(deps.dataDir!, hubUserId);
    const runTmp = path.join(homes.root, 'run-tmp');
    fs.mkdirSync(runTmp, { recursive: true, mode: 0o700 });
    // `subjectId` stays 'process' (run diagnostics and the termination choke point key on it); the
    // user shows in `hubUserId`/`hostRoots` only.
    const h: IsolationHandle = Object.freeze({
      ...handle,
      hubUserId,
      hostRoots: { home: homes.HOME, runTmp, odData: path.join(homes.root, 'od-data') },
    });
    userHandles.set(hubUserId, h);
    return h;
  };
  const perRunTmp = (h: IsolationHandle, runId: string): string => {
    if (!/^[A-Za-z0-9_.:-]{1,128}$/u.test(runId) || runId === '.' || runId === '..') throw new IsolationError('ISOLATION_PATH_UNMOUNTED', 'run id is not a plain path segment');
    return h.hubUserId && h.hostRoots ? path.join(h.hostRoots.runTmp, runId) : path.join(tmp, `od-run-${runId}`);
  };
  return {
    kind: 'process',
    preflight: async () => ({ warnings: [] }),
    setDaemonUrl() {},
    prepare: (input) => {
      const hubUserId = input.actor?.hubUserId ?? null;
      if (hubUserId && deps.dataDir && isValidHubUserId(hubUserId)) return Promise.resolve(userHandleFor(hubUserId));
      return prepared;
    },
    spawn(_handle, invocation, opts) {
      if (!deps.dataDir) throw new IsolationError('ISOLATION_UNAVAILABLE', 'a resolved daemon data root is required to spawn an agent');
      const env = applyOverrides(opts.env);
      const spawned = spawnAgentProcess({
        command: invocation.command,
        args: invocation.args,
        env,
        stdin: opts.stdinPrompt !== undefined ? { prompt: opts.stdinPrompt } : opts.stdio[0],
        runDir: path.join(deps.dataDir, 'runs', opts.runId),
        runId: opts.runId,
        spawnImpl,
        cwd: opts.cwd,
        detached: platform !== 'win32',
        // Required when invocation wraps a Windows .cmd/.bat shim through
        // cmd.exe; without this, Node re-escapes the inner command line and
        // breaks paths containing spaces (issue #315).
        windowsVerbatimArguments: opts.windowsVerbatimArguments,
      });
      const child = spawned.child;
      return {
        child,
        promptDeliveredAtSpawn: spawned.promptDeliveredAtSpawn,
        subjectEnv: env,
        ownership: {
          kind: 'process',
          pgid: platform !== 'win32' && typeof child.pid === 'number' ? child.pid : null,
        },
      };
    },
    mapPath: (_handle, hostPath) => hostPath,
    mapEnv: (_handle, env) => applyOverrides(env),
    runTmpDir: (h, runId) => {
      const host = perRunTmp(h, runId);
      let st: fs.Stats | null = null;
      try { st = fs.lstatSync(host); } catch { st = null; }
      if (st && (st.isSymbolicLink() || !st.isDirectory())) throw new IsolationError('ISOLATION_PATH_UNMOUNTED', 'run temp directory is not a plain directory');
      // The no-actor dir sits in the shared os.tmpdir() under a guessable name:
      // one another OS user created first (or opened up) is never written into.
      if (st && typeof process.getuid === 'function' && (st.uid !== process.getuid() || (st.mode & 0o077) !== 0)) {
        throw new IsolationError('ISOLATION_PATH_UNMOUNTED', 'run temp directory is not private to the daemon');
      }
      if (!st) fs.mkdirSync(host, { mode: 0o700 });
      return { host, subject: host };
    },
    signal: async (ownership, signal) => signalHostProcessGroup(ownershipPgid(ownership), signal, platform),
    isAlive: async (ownership) => hostProcessGroupIsAlive(ownershipPgid(ownership), platform),
    waitForExit: (ownership, timeoutMs) => waitForHostProcessGroupExit(ownershipPgid(ownership), timeoutMs, platform),
    terminateWin32Tree: async (child, opts) => {
      if (!child || !Number.isInteger(child.pid)) return null;
      return terminateWin32ProcessTree(child, opts);
    },
    resolveAgentLaunch: (_handle, def, configuredEnv) =>
      resolveHostAgentLaunch(def, configuredEnv as Record<string, string>),
    exec: async (_handle, cmd, args, opts) => {
      const result = await execAgentFile(cmd, args, opts);
      return { stdout: String(result.stdout ?? ''), stderr: String(result.stderr ?? '') };
    },
    classifyExecExit: async () => null,
    // Login-file staging leftovers are swept before every materialize and at
    // `destroy` (F15 M6). `release` removes the run's own scratch dir: the
    // per-user `run-tmp/<runId>`, or the no-actor `od-run-<runId>`.
    release: async (h, runId) => {
      let host: string;
      try { host = perRunTmp(h, runId); } catch { return; }
      try { fs.rmSync(host, { recursive: true, force: true }); } catch (err) { deps.log?.(`[isolation] cannot remove ${host}: ${(err as Error).message}`); }
    },
    homeAccess: () => daemonOwnedHomeAccess(),
    destroy: async (hubUserId, reason) => {
      await runBeforeDestroy(deps, hubUserId, reason);
      if (deps.dataDir && isValidHubUserId(hubUserId)) await sweepLoginFileTemps(userRuntimeHomes(deps.dataDir, hubUserId)).catch(() => {});
    },
    stop: async () => ({ removed: [], leaseReleased: false }),
    purge: async () => ({ removed: [], leaseReleased: false }),
    shutdown: async () => {},
    subjects: () => [],
    on: (_event, cb) => bus.on(cb),
  };
}
