# F13c — Execution isolation layer (final design)

> **Superseded design (2026-10-09).** The Docker execution backend, Compose
> deployment and GitHub image workflow described below have been removed.
> Current execution uses Kubernetes Pods; `process` retains local semantics.
> The `uid` mode was retired 2026-11-13 (Q8): `OD_EXECUTION_ISOLATION=uid` is
> refused at multi-user preflight with `ISOLATION_MODE_UNSUPPORTED`, and every
> uid section below is history. Read the [Kubernetes guide](../../multi-user.md) and
> [current delivery record](../../../../specs/current/design-loom-selfhost-refactor.md).
> This historical design does not define current data paths; the
> [root contract](../../../../AGENTS.md#daemon-data-directory-contract) is authoritative.

Base: candidate 3 (operator-first). Grafted: candidate 1's hardening (mount validation, no-follow writes, bypass-surface refusals, daemon-only env keys, no container-kill-first, dead-instance reconcile, per-project opt-in), candidate 2's cache keying trick, shared probe container, dynamic import, construction hoist, widened `processGroupId` contract. Anchors verified @ d20b69a11b.

## 1. Invariants

1. **One spawn, one kill path.** Agent children are spawned only by `services/execution-isolation/*.ts` (`server.ts:15337` becomes `executionIsolation.spawn(...)`). `process.kill(-pgid)` exists only in `services/execution-isolation/process.ts` and `uid.ts`; `runs.ts:1850/1894/1905` are deleted. `pnpm guard` check `execution isolation kill path` enforces both.
2. **Ownership is opaque.** `run.processGroupId: number | string | null` (contract widened, not deleted). Number = host pgid the process/uid impl may signal; string = isolation token only the container impl may act on. The docker client pid (`run.childPid`) is never signalled.
3. **Per-attempt refs.** Ownership tokens embed `<runId>/pid.<attempt>`, so escalation timers captured for a dead generation never hit the successor (#5202 preserved).
4. **Secrets never enter create-time container config or host argv.** Env travels via `--env-file` (0600, under `users/<id>/run-tmp/<runId>/`, deleted in `release`). Unit test: `docker create` argv ∩ `CREDENTIAL_ENV_NAMES` = ∅.
5. **Subject uid = daemon uid by default** (`process.getuid()`, 1001 in `deploy/Dockerfile:90`), because homes are created 0o700 by the daemon (`user-runtime-homes.ts:74-78`). Image label `org.opendesign.agent-uid` must match; preflight `ISOLATION_UID_MISMATCH` otherwise.
6. **Every bind source is realpath-validated** to lie under `RUNTIME_DATA_DIR` (or `OD_ISOLATION_MOUNT_ALLOWED_ROOTS`). Any unmapped host path fails the run with `ISOLATION_PATH_UNMOUNTED` before spawn.
7. **Daemon-side writes into agent-writable trees are no-follow** (`.mcp.json`, prompt file, `.od-skills`/`.od-frames` staging, agy log): `O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW` or `lstat`-refuse-symlink.
8. **Container stop/restart is never a per-run termination step.** Ladder: group signal → direct pid → `pkill` by `OD_RUN_ID` → *only if the exec channel itself is broken* (engine error / container not running while `docker top` non-empty) `docker stop -t 0` of that user's container with a warn event.
9. **Single-user (`!multiUser`) constructs the `process` impl unconditionally**; its `spawn` reproduces today's option object byte-for-byte; `prepare` returns a singleton; no docker module is loaded (dynamic import).
10. **Host-shell bypasses are closed in multi-user**: `terminals.ts:186`, `routes/host-tools.ts:250` → 403 `ISOLATION_UNSUPPORTED_SURFACE`; `connectionTest.ts:2719` agent mode and `memory-llm.ts:1117` route through the isolation subject.

## 2. `ExecutionIsolation` interface (exact TS)

Directory `apps/daemon/src/services/execution-isolation/`: `index.ts` (types, factory, `IsolationError`), `process.ts`, `container.ts`, `docker-client.ts`, `uid.ts`, `projection.ts`, `subject-registry.ts`.

```ts
import type { ChildProcess } from 'node:child_process';
import type { CommandInvocation } from '../../runtimes/invocation.js';
import type { RuntimeAgentDef, AgentLaunchResolution, RuntimeExecOptions } from '../../runtimes/types.js';
import type { RunActor } from '../../auth/run-actor.js';

export type IsolationKind = 'process' | 'container' | 'uid';

export type RunOwnership =
  | { kind: 'process'; pgid: number | null }
  | { kind: 'uid'; uid: number; pgid: number }
  | { kind: 'container'; subjectId: string; runId: string; attempt: number; pidFile: string /* HOST path */ };

/** Serialized form stored in run.processGroupId: number for process/uid, `od-exec:<subjectId>:<runId>:<attempt>` for container. */
export function encodeOwnership(o: RunOwnership): number | string | null;
export function decodeOwnership(v: number | string | null, kind: IsolationKind): RunOwnership | null;

export interface IsolationHandle {
  readonly kind: IsolationKind;
  readonly subjectId: string;                 // 'process' | 'od-user-<hubUserId>' | 'od-user-<hubUserId>-<projectId>' | 'uid:<n>'
  readonly hubUserId: string | null;
  readonly projectId: string | null;          // non-null only in per-project scope
  /** Cache scope for capabilities/detection: '' | `container:<imageDigest>` | `uid:<hostBinDigest>` */
  readonly cacheScope: string;
  readonly hostRoots: { home: string; runTmp: string; odData: string } | null;
  /** Subject-side constants applied last in spawn(): HOME, PATH, OD_BIN, OD_NODE_BIN, OD_HYPERFRAMES_BIN, OD_DATA_DIR, OD_DAEMON_URL, OD_ISOLATION_SUBJECT. {} for process. */
  readonly envOverrides: Readonly<Record<string, string>>;
}

export interface PrepareInput {
  actor: RunActor | null;
  projectId: string | null;
  projectDir: string | null;                  // host cwd from ensureProject; null for no-project runs
  extraRoots: ReadonlyArray<{ host: string; mode: 'ro' | 'rw' }>; // linkedDirs, imported baseDir
  reason: 'run' | 'login-prewarm' | 'restart-prewarm' | 'probe';
}

export interface IsolationSpawnOptions {
  runId: string;
  attempt: number;                            // run.retryAttemptCount ?? 0
  env: NodeJS.ProcessEnv;                     // fully assembled host env; impl applies mapEnv
  cwd: string;                                // HOST cwd; impl applies mapPath
  stdio: ['pipe' | 'ignore', 'pipe', 'pipe'];
  windowsVerbatimArguments?: boolean;
  lifecycle?: { mark(name: string): void };
}

export interface IsolationSpawnResult { child: ChildProcess; ownership: RunOwnership; subjectEnv: NodeJS.ProcessEnv; }

export interface IsolationPreflightReport { warnings: string[]; image?: { ref: string; digest: string } | null; }

export interface IsolationSubjectStatus {
  subjectId: string; hubUserId: string; projectId: string | null; state: 'running' | 'stopped' | 'missing';
  liveRuns: number; lastActivityAt: number; imageDigest?: string;
}
export type IsolationSubjectEvent = {
  type: 'created' | 'started' | 'reused' | 'stopped' | 'removed' | 'force_stopped' | 'exec_failed' | 'recreated';
  subjectId: string; hubUserId: string; runIds?: string[]; durationMs?: number; reason?: string;
};

export interface ExecutionIsolation {
  readonly kind: IsolationKind;
  preflight(): Promise<IsolationPreflightReport>;          // throws IsolationError on hard failure
  setDaemonUrl(url: string): void;                          // bare-host default host.docker.internal:<port>, known after listen
  prepare(input: PrepareInput): Promise<IsolationHandle>;   // idempotent, memoized in-flight per subjectId
  spawn(handle: IsolationHandle, invocation: CommandInvocation, opts: IsolationSpawnOptions): IsolationSpawnResult; // sync
  mapPath(handle: IsolationHandle, hostPath: string): string;            // throws IsolationError('ISOLATION_PATH_UNMOUNTED')
  mapEnv(handle: IsolationHandle, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv; // pure
  runTmpDir(handle: IsolationHandle, runId: string): { host: string; subject: string }; // created 0700 on first call
  antigravitySettingsPath(handle: IsolationHandle): string | undefined; // undefined for process
  signal(ownership: RunOwnership, signal: NodeJS.Signals): Promise<boolean>;
  isAlive(ownership: RunOwnership): Promise<boolean>;
  waitForExit(ownership: RunOwnership, timeoutMs: number): Promise<boolean>;
  resolveAgentLaunch(handle: IsolationHandle, def: RuntimeAgentDef, configuredEnv: Record<string, string | undefined>): AgentLaunchResolution;
  exec(handle: IsolationHandle | null, cmd: string, args: string[], opts: RuntimeExecOptions): Promise<{ stdout: string; stderr: string }>; // null handle = shared probe subject
  release(handle: IsolationHandle, runId: string): Promise<void>;
  destroy(hubUserId: string, reason: 'logout' | 'revoked' | 'idle' | 'shutdown' | 'admin'): Promise<void>;
  shutdown(): Promise<void>;
  subjects(): IsolationSubjectStatus[];
  on(event: 'subject', cb: (e: IsolationSubjectEvent) => void): () => void;
}

export interface CreateExecutionIsolationDeps {
  kind: IsolationKind;
  dataDir: string;                    // RUNTIME_DATA_DIR
  projectsDir: string;                // PROJECTS_DIR
  resourceDirs: { skills: string; designSystems: string; craft: string; designTemplates: string; userSkills: string; userDesignSystems: string; userDesignTemplates: string; projectRoot: string };
  odNextRunInputsRoot: string;
  uploadDir: string;
  daemonInstanceId: string;
  db: ProjectDb;
  env: NodeJS.ProcessEnv;             // read ONCE here, never inside methods
  now?: () => number;
  log?: (line: string) => void;
  spawnImpl?: typeof import('node:child_process').spawn;   // tests
  docker?: DockerClient;                                    // tests
  procReader?: { mounts(): string; selfStatus(): string };  // uid tests
}
export async function createExecutionIsolation(deps: CreateExecutionIsolationDeps): Promise<ExecutionIsolation>;
// 'process' → static import; 'container' → await import('./container.js'); 'uid' → await import('./uid.js')

export class IsolationError extends Error { constructor(public readonly code: IsolationErrorCode, message: string, public readonly retryable = false) {} }
```

`DockerClient` (`docker-client.ts`, ~150 LOC): `execFile('docker', …, { env: { DOCKER_HOST, DOCKER_CERT_PATH, DOCKER_TLS_VERIFY, PATH, HOME } })`; methods `version()`, `info()`, `imageInspect(ref)`, `inspect(name)`, `create(argv)`, `start`, `stop(name, t)`, `rm(name, force)`, `kill`, `top(name)`, `ps(labelFilter)`, `execSpawn(argv, stdio)` (returns `ChildProcess`), `execCollect(argv, timeoutMs)`. Fake for tests records argv and answers from scripted state.

## 3. process impl (`process.ts`)

- `prepare` → singleton handle `{kind:'process', subjectId:'process', hubUserId:null, projectId:null, cacheScope:'', hostRoots:null, envOverrides:{}}` (resolved promise).
- `spawn` → exactly:
  ```ts
  const child = spawnImpl(invocation.command, invocation.args, {
    env: opts.env, stdio: opts.stdio, cwd: opts.cwd, shell: false,
    detached: process.platform !== 'win32',
    windowsVerbatimArguments: opts.windowsVerbatimArguments,
  });
  return { child, subjectEnv: opts.env, ownership: { kind: 'process', pgid: process.platform !== 'win32' && typeof child.pid === 'number' ? child.pid : null } };
  ```
- `signal({pgid}, sig)`: today's `runs.ts:1846-1899` body verbatim (`process.kill(-pgid, sig)`, ESRCH → false; callers keep the `child.kill` fallback for this kind only). `isAlive` = `runs.ts:1902-1909` body (`process.kill(-pgid, 0)`). `waitForExit` polls 25 ms. Win32 `listProcessSnapshots` tree walk (`runs.ts:1991-2075`) moves here too as `terminateWin32Tree(child)`.
- `mapPath`/`mapEnv` identity; `runTmpDir` → `{host: os.tmpdir(), subject: os.tmpdir()}` (prompt-file keeps `mkdtemp` under it); `antigravitySettingsPath` → `undefined`; `resolveAgentLaunch` → `runtimes/launch.ts:15` verbatim; `exec` → `execAgentFile`; `release/destroy/shutdown` no-op; `preflight` → `{warnings:[]}`.

## 4. container impl (`container.ts`)

### Config (read once in factory)
`OD_AGENT_IMAGE` (required), `OD_AGENT_NETWORK` (default `od-agents`), `OD_ISOLATION_DAEMON_URL` (required when `/.dockerenv` exists; else default `http://host.docker.internal:<port>` via `setDaemonUrl`), `OD_ISOLATION_HOST_DATA_DIR` (required when containerized; bind-source prefix), `OD_ISOLATION_SUBJECT_SCOPE=user|project` (default `user`), `OD_ISOLATION_MOUNT_ALLOWED_ROOTS` (`:`-separated; linkedDirs/imported baseDir must realpath under one), `OD_AGENT_UID` (default `process.getuid()`), `OD_AGENT_GID`, `OD_ISOLATION_IDLE_TTL` (default `2h`), `OD_ISOLATION_RM_TTL` (`24h`), `OD_AGENT_MEMORY` (`2g`), `OD_AGENT_PIDS` (`512`), `OD_AGENT_CPUS` (unset), `OD_AGENT_TMP_SIZE` (`512m`), `OD_AGENT_SECCOMP` (default profile), `OD_AGENT_IMAGE_PROVIDES_RESOURCES` (`1` = bundled skills/design-systems/craft/design-templates come from the image; default `1` when containerized, `0` bare-host), `OD_ISOLATION_PREWARM_MAX` (`20`), `OD_ISOLATION_ALLOW_MOCKS` (e2e only), `DOCKER_HOST`. All of these plus `OD_AGENT_*` are added to `DAEMON_ONLY_ENV_KEYS` (`runtimes/env.ts:108-114`).

### Preflight (hard failures → codes in §9)
`docker version` reachable; `imageInspect(OD_AGENT_IMAGE)` → digest + labels; label `org.opendesign.agent-uid == OD_AGENT_UID`; label `org.opencontainers.image.revision != daemon build sha` → warning; platform `win32` refused; if containerized: `OD_ISOLATION_HOST_DATA_DIR` set, a historical bind-source canary validated that the container saw the same nonce (the retired mount example has been removed); `OD_SANDBOX_MODE` set → `ISOLATION_SANDBOX_CONFLICT`; reconcile orphans (below); create shared probe subject lazily.

### Subject naming and scope
`user` scope: `od-user-<hubUserId>`, mounts whole `PROJECTS_DIR` rw (§4.4 shape, risk 11 accepted, daemon-side authz is the gate). `project` scope (opt-in): `od-user-<hubUserId>-<projectId>` (+ `od-user-<hubUserId>-scratch` for no-project runs), mounts only `projects/<projectId>`. Both ids already match `^[A-Za-z0-9_-]{1,128}$` (`user-runtime-homes.ts:22`, project id validation) — assert with `isValidHubUserId` before any argv. Homes are shared across one user's subjects.

### prepare(input)
1. `ensureUserRuntimeHomes(dataDir, hubUserId)` + `mkdir 0700` `users/<id>/run-tmp`, `users/<id>/od-data`; rewrite projection (§7).
2. Validate `extraRoots`: `realpath` each; must be under `PROJECTS_DIR` or an allowed root, else throw `ISOLATION_PATH_UNMOUNTED` (name the path in the daemon log, code only in SSE).
3. Compute `mountsHash = sha256(JSON(orderedMounts) + imageDigest + uid + gid + networkName)`.
4. `docker inspect <name>`: missing → create+start; `State.Running` and labels match → reuse; stopped and labels match → `docker start`; label `org.opendesign.image` ≠ digest or `org.opendesign.mounts-hash` ≠ hash → if `liveRuns>0` reuse and mark `recreatePending`, else `rm -f` + create (`recreated` event).
5. Emit event, `lifecycle.mark('isolation_prepare_end')`, update `subject-registry` (SQLite `daemon_isolation_subjects(subject_id PK, kind, hub_user_id, project_id, image_digest, mounts_hash, created_at, last_used_at, state)`).

### `docker create` argv (exact)
```
docker create --name <name> --hostname <name>
  --label org.opendesign.role=agent-subject --label org.opendesign.hub-user=<id> [--label org.opendesign.project=<pid>]
  --label org.opendesign.daemon-instance=<daemonInstanceId> --label org.opendesign.daemon-url=<daemonUrlForSubject>
  --label org.opendesign.image=<digest> --label org.opendesign.mounts-hash=<sha>
  --init --user <uid>:<gid> --read-only
  --tmpfs /tmp:rw,nosuid,noexec,size=<OD_AGENT_TMP_SIZE> --tmpfs /od/scratch:rw,nosuid,size=256m
  --cap-drop ALL --security-opt no-new-privileges [--security-opt seccomp=<file>]
  --network <OD_AGENT_NETWORK> --memory <..> --pids-limit <..> [--cpus <..>]
  --log-driver none --add-host host.docker.internal:host-gateway
  -e HOME=/home/od -e OD_ISOLATION=container
  # Historical mount entries omitted; see the root data-directory contract.
  <OD_AGENT_IMAGE> sleep infinity
```
`hostSrc = hostDataDir ? realpath(p).replace(RUNTIME_DATA_DIR, OD_ISOLATION_HOST_DATA_DIR) : realpath(p)`; every `realpath(p)` must start with `RUNTIME_DATA_DIR + sep` (or an allowed root) — else `ISOLATION_PATH_UNMOUNTED`. Never `--privileged`, never `-v /var/run/docker.sock`, never `Binds` outside the table (unit-pinned).

### spawn
1. `runTmpDir(handle, runId)` → host `users/<id>/run-tmp/<runId>` (0700).
2. `subjectEnv = mapEnv(handle, opts.env)` (+ `OD_RUN_ID=<runId>`, `OD_ISOLATION_ATTEMPT=<attempt>`); written as `K=V` lines to `<runTmp>/.env.<attempt>` mode 0600 (`O_EXCL|O_NOFOLLOW`).
3. `pidFile = <runTmp>/pid.<attempt>` (host); subject path `/od/run-tmp/<runId>/pid.<attempt>`.
4. `child = docker.execSpawn(['exec','-i','--env-file',<hostEnvFile>,'-w',mapPath(opts.cwd),<name>,'/od/bin/od-exec-shim',<subjectPidFile>,'--',launchPath,...invocation.args], opts.stdio)`; `detached:false`, no `windowsVerbatimArguments`.
5. `/od/bin/od-exec-shim` (POSIX sh, in image, tested): `#!/bin/sh` / `echo $$ > "$1"; shift; [ "$1" = -- ] && shift; exec "$@"`. runc gives each `docker exec` a fresh session, so the shim pid is the session/process-group leader of the whole agent tree; pgid is read from `/proc/<pid>/stat` field 5 inside the namespace.
6. Return `{child, subjectEnv, ownership:{kind:'container', subjectId, runId, attempt, pidFile}}`; `liveRuns++`.
7. `child` exit code semantics: agent's code; 125 → `ISOLATION_EXEC_FAILED`; 126 → `ISOLATION_EXEC_FAILED`; 127 with zero agent output → `ISOLATION_AGENT_NOT_IN_IMAGE`; 128+n → `signalCode` inferred when `signal()` was called on this ownership (so `finishCanceledFromChildState` reports `canceled/SIGTERM|SIGKILL`). Client `error`/`close` 125 while `isAlive(ownership)` → fail `ISOLATION_EXEC_LOST` and run `terminateProcessTree`.

### pid discovery / signal / isAlive / wait
- `readPid(ownership)`: read host `pidFile`; wait up to 2 s (50 ms poll) if absent; cache per ownership.
- `signal(o, sig)`: `docker exec <name> sh -c 'pg=$(cut -d" " -f5 /proc/'$pid'/stat) && kill -'$sig' -- -$pg'`; exit≠0 → `docker exec <name> kill -<sig> <pid>`; pidfile never appeared → `docker exec <name> sh -c 'for p in /proc/[0-9]*; do tr "\0" "\n" < $p/environ 2>/dev/null | grep -qx OD_RUN_ID=<runId> && kill -<sig> -- -$(cut -d" " -f5 $p/stat); done'`. Returns true if any exec succeeded. Last resort only when `docker exec` itself fails with a daemon/engine error and `docker top <name>` still lists processes: `docker stop -t 0 <name>` + `force_stopped` event with `runIds` of that subject; the registry marks it stopped and next `prepare` restarts.
- `isAlive(o)`: `docker exec <name> kill -0 -- -<pg>` exit 0; container not running → false. One in-flight probe per ownership (memoized promise).
- `waitForExit(o, ms)`: poll `isAlive` every 100 ms.
- `docker top` is used only by e2e and `subjects()`.

### exec / probes / launch resolution
- Shared probe subject `od-probe-<digest12>`: same create flags, `--network none`, no user mounts, plus a private `--tmpfs /home/od:rw,nosuid,exec,size=<OD_AGENT_PROBE_HOME_SIZE>,uid,gid` (OpenCode writes `~/.local` and Copilot unpacks its native addon under `~/.cache` before answering `--version`; against the image's read-only `/home/od` both exit 1 and the card shows no version), created lazily at first `exec(null,…)`; `GET /api/agents`, `ensureDetectedRuntimeVersions`, `ensureDetectedRuntimeCapabilities` probe there (per image digest, not per user).
- `resolveAgentLaunch(handle, def)`: read `/od/image-manifest.json` once per digest (via probe exec); `manifest.agents[def.id]` missing or `def.containerUnsupported` → resolution with `launchPath:null` (existing `AGENT_NOT_INSTALLED` path, and `GET /api/agents` hides the def); host `app-config.agentCliEnv.*_BIN` ignored with one warn per key.
- `cacheScope = container:<imageDigest>`; also `OD_ISOLATION_SUBJECT=<imageDigest>` is merged into `configuredAgentEnv` at the run seam so `capabilityCacheKey` (`capabilities.ts:14`) and `runtimeVersionProbeContext.scope` (`detection.ts:419`) key by subject with zero change there; `capabilityCacheKey` additionally gains an explicit optional third `subjectScope` param (belt and braces).

### Idle TTL / destroy / shutdown / reconcile
- `release(handle, runId)`: rm `run-tmp/<runId>` (host), `liveRuns--`, `lastActivityAt=now`, apply `recreatePending` if `liveRuns==0`, deferred `destroy` if pending.
- Sweeper `setInterval(60 s).unref()`: `liveRuns==0 && now-lastActivityAt > IDLE_TTL` → `docker stop -t 5` (`stopped`); stopped longer than `RM_TTL` → `rm` (`removed`). Next `prepare` restarts/recreates.
- `destroy(hubUserId, 'logout'|'revoked'|'admin')`: for every subject of the user: if `liveRuns>0` → mark `destroyPending` (in-flight runs are not killed by a logout in another tab); else `rm -f`, rm `users/<id>/run-tmp/*` and `od-data`. Homes are kept. Wired to `onUserInvalidated` (`server.ts:3671`) and logout (`routes/auth.ts:253` via new `RegisterAuthRoutesDeps.onLogout`).
- `shutdown()`: after `runs.shutdownActive()`, `docker stop -t 5` every subject labelled with this `daemonInstanceId` (never rm).
- Boot reconcile: `docker ps -a --filter label=org.opendesign.role=agent-subject`; for containers with a foreign `daemon-instance`, probe `<daemon-url label>/api/health`; unreachable → `rm -f` (dead instance); reachable → leave (live sibling, blue/green).
- Prewarm: login callback success → `prepare({actor, projectId:null, reason:'login-prewarm'})` fire-and-forget; startup → for ≤ `PREWARM_MAX` users with unexpired `daemon_sessions`, sequential `prepare(reason:'restart-prewarm')`.

## 5. uid impl (`uid.ts`, Linux only, transitional)

- Pool `OD_ISOLATION_UID_POOL=1100-1355`; leases table `daemon_isolation_leases(hub_user_id TEXT PK, uid INTEGER UNIQUE NOT NULL, leased_at INTEGER, last_used_at INTEGER)` (`db.ts`, CREATE IF NOT EXISTS pattern next to `agent_sessions`). `prepare` leases lowest free uid in one transaction; none → `ISOLATION_POOL_EXHAUSTED`. Lease survives logout; `od daemon isolation purge <user>` releases after `chown -R` back and deletion.
- Preflight: platform ≠ linux → `ISOLATION_UID_UNSUPPORTED_PLATFORM`; `/proc/self/mounts` line `proc /proc` must contain `hidepid=2` or `hidepid=invisible` → else `ISOLATION_HIDEPID_MISSING`; `/proc/self/status CapEff` must include CAP_CHOWN(0), CAP_FOWNER(3), CAP_KILL(5), CAP_SETGID(6), CAP_SETUID(7), CAP_DAC_OVERRIDE(1) or euid 0 → else `ISOLATION_UID_PRIVILEGE_MISSING` (daemon should not be root; runbook uses `AmbientCapabilities=`); every pool uid resolves via `getent passwd` → else `ISOLATION_UID_POOL_INVALID`; `/proc/sys/kernel/yama/ptrace_scope ≥ 1` → warning; `setfacl` present → else warning `ISOLATION_ACL_MISSING` (team projects then fail `ISOLATION_PROJECT_ACCESS`).
- `prepare`: `chown -R uid:uid` + `chmod 0700` on `users/<id>/{home,claude,codex,run-tmp,od-data}` (only when owner differs); personal project dir → `chown -R uid`; team project → `setfacl -R -m u:<uid>:rwx -d -m u:<uid>:rwx`. Projection dir written as in §7.
- `spawn`: historical options + `{uid, gid: uid}`, `env: mapEnv(env)` (`HOME` etc. per-user from F11c; `OD_DATA_DIR` uses the sanctioned read-only projection, `TMPDIR → runTmp`), `detached:true`; ownership `{kind:'uid', uid, pgid: child.pid}`; `signal/isAlive` = `process.kill(-pgid)` inside `uid.ts` (allowed by guard). `mapPath` identity except rejects another user's tree. `runTmpDir` is per-user and per-run; its path follows the root contract. `exec` = `execAgentFile` with `{uid,gid}`; `cacheScope = uid:<hostBinDigest>`; `resolveAgentLaunch` = host resolution.
- Documented weaknesses (`/api/auth/me.isolation.notes[]` + runbook): shared network namespace, shared `/tmp` and `/dev/shm`, no cgroup limits, daemon holds ambient caps.

## 6. Seam edits (anchors @ d20b69a11b, `apps/daemon/src/`)

**server.ts**
- S1 Import near :273; drop `spawn` from the `node:child_process` import at :15 (only run spawn used it; `execFile` stays).
- S2 Hoist `daemonInstanceId` (:8503) above :8311. Before :8311: `const executionIsolation = await createExecutionIsolation({ kind: principalAuth?.isolation.kind ?? 'process', dataDir: RUNTIME_DATA_DIR, projectsDir: PROJECTS_DIR, resourceDirs: {...}, odNextRunInputsRoot: path.join(RUNTIME_DATA_DIR,'od-next-run-inputs'), uploadDir: UPLOAD_DIR, daemonInstanceId, db, env: process.env });` then `if (multiUser) { const r = await executionIsolation.preflight(); r.warnings.forEach(w => console.warn(w)); }`. Declare `let executionIsolation` near :3220 so the :3671 closure can reference it: `onUserInvalidated: (hubUserId) => { runCredentials.forgetUser(hubUserId); void executionIsolation.destroy(hubUserId,'revoked'); }`. After listen (:18859 region): `executionIsolation.setDaemonUrl(daemonUrl)`. `createChatRunService({..., isolation: executionIsolation})` at :8311. `shutdownDaemonRuns` (:18862) appends `await executionIsolation.shutdown()`.
- S3 `routes/auth.ts:253-260` logout → `await deps.onLogout?.(principal.hubUserId)` (server passes `destroy(id,'logout')`); callback success → `deps.onLoginPrewarm?.(actor)`. `/api/auth/me` `isolation` gains `image`, `subjects`, `notes`, `subjectScope`.
- S4 Hoist the `linkedDirs` IIFE (:11976-11980) above :11750 (pure). At :11750 (after `run.credentialSource`): `configuredAgentEnv` becomes `let`; `const isolationPrepare = executionIsolation.prepare({ actor: run.actor ?? null, projectId, projectDir: cwd, extraRoots: [...linkedDirs.map(host=>({host,mode:'ro'})), ...(importedBaseDir?[{host:importedBaseDir,mode:'rw'}]:[])], reason:'run' }); isolationPrepare.catch(()=>{}); lifecycle.mark('isolation_prepare_start');`
- S5 image staging: when `executionIsolation.kind==='container'`, stage `safeImages` into `runTmp.host/uploads/` so paths are mountable; `promptImagePaths` and `@path` use mapped paths after S6.
- S6 At :14438 (before agy log / prompt file): `let isolationHandle; try { isolationHandle = await isolationPrepare; } catch (e) { cleanupOdNextRunInputProjection(); revokeToolToken('isolation_unavailable'); return failRun(isolationErrorCode(e), e.message); } lifecycle.mark('isolation_prepare_end'); if (isolationHandle.envOverrides.OD_ISOLATION_SUBJECT) configuredAgentEnv = {...configuredAgentEnv, OD_ISOLATION_SUBJECT: isolationHandle.envOverrides.OD_ISOLATION_SUBJECT}; const runTmp = executionIsolation.runTmpDir(isolationHandle, run.id); const sp = (p) => executionIsolation.mapPath(isolationHandle, p);`
  - :14438-14441 `agentLogFilePath = path.join(runTmp.host, 'agy.log')` (host, kept for `waitForAgyToReadModel` :15380 and unlink :17974); buildArgs gets `sp(agentLogFilePath)`.
  - :14442 `preparePromptFileForAgent(def, composed, run.id, { baseDir: runTmp.host })`; buildArgs `promptFilePath: sp(promptFile.path)`; `promptFileBootstrap` (:1792) consumers use the mapped path.
  - :14548-14560 antigravity lock/write: `settingsPath = executionIsolation.antigravitySettingsPath(isolationHandle) ?? ANTIGRAVITY_SETTINGS_PATH` (host side of the per-user home: `<hostRoots.home>/.gemini/antigravity-cli/settings.json`); pass `antigravitySettingsPath: sp(settingsPath)` in runtimeContext only when defined (key-identical context in process mode).
  - :14598 `ensureDetectedRuntimeCapabilities(def.id, stripCredentialEnv(configuredAgentEnv), isolationHandle)`; :10987 `ensureDetectedRuntimeVersions(..., null)` (probe subject).
  - :14605 runtimeContext `cwd: sp(effectiveCwd)`; :14220 ACP `allowedDirectories` and :12575 `extraAllowedDirs` → `.map(sp)` (move :12575 consumer below S6; the `resolveChatExtraAllowedDirs` inputs `skillsDir/designSystemsDir/linkedDirs` mapped); :16569/:16618 ACP/pi `cwd: sp(effectiveCwd)`; prompt `cwdHint` (:11981), `linkedDirsHint` (:11984), skill-preamble roots → mapped (compose these after S6 or pass a thunk). HOST-side unchanged: `.mcp.json` write :14155-14192 (make no-follow: `lstat` refuse symlink + `fs.open(O_WRONLY|O_CREAT|O_TRUNC|O_NOFOLLOW)`), `stageActiveSkill` :12268, `materializeOdNextDeviceFrames` :12248 (cwd-aliases.ts:108 `lstat` `.od-skills/.od-frames`, refuse symlinks), `captureBaseline` :12292, `isManagedProjectCwd` :14157, `OD_TASK_INPUT_DIR` projection root :11911 (`projectionsRoot: users/<id>/run-inputs` for non-process kinds; env value :15325 → `sp(projectionDir)`, `projectionAccessRoot` :12582 → `sp`).
  - :12693 `agentLaunch = executionIsolation.resolveAgentLaunch(isolationHandle, def, configuredAgentEnv)` (needs handle → move below S6; it is only consumed by buildArgs/invocation later).
- S7 :15329 after `OD_TASK_INPUT_DIR` spread: keep `env` host-side; `createCommandInvocation({command: agentLaunch.launchPath, args, env})` unchanged.
- S8 :15337-15353 →
  ```ts
  const spawned = executionIsolation.spawn(isolationHandle, invocation, { runId: run.id, attempt: run.retryAttemptCount ?? 0, env, cwd: effectiveCwd, stdio: [stdinMode,'pipe','pipe'], windowsVerbatimArguments: invocation.windowsVerbatimArguments, lifecycle });
  lifecycle.mark('process_spawned');
  child = spawned.child; spawnedAgentEnv = spawned.subjectEnv;
  run.child = child; run.childPid = typeof child.pid === 'number' ? child.pid : null;
  run.processGroupId = encodeOwnership(spawned.ownership); run.isolationHandle = isolationHandle;
  ```
- S9 Kill sites: :13492-13512 snapshot `priorProcessGroupId = run.processGroupId` (already) → `terminateProcessTree(run, priorChild, priorProcessGroupId, …)` unchanged textually; :14848, :14875-14881, :14911, :14974, :16072, :16116 unchanged textually (dispatch moves into runs.ts). Close handlers :15516/:16507/:16792/:16915 add `void executionIsolation.release(isolationHandle, run.id)` after `revokeToolToken`; container exit reclassification (`classifyIsolationExecExit`) before `finish`.
- S10 Bypass surfaces: `terminals.ts:186` and `routes/host-tools.ts:250` → when `multiUser && executionIsolation.kind!=='process'` respond 403 `ISOLATION_UNSUPPORTED_SURFACE`; `connectionTest.ts:2719` agent mode → `prepare({actor, projectId:null, reason:'probe'})` + `executionIsolation.exec(handle,…)`; `memory-llm.ts:1117` → `spawn` through `run.isolationHandle` (caller :15283 threads it).

**runtimes/runs.ts** (`createChatRunService({..., isolation})`, :695): :1846 `signalChildProcess(child, pgid, sig)` → `const o = decodeOwnership(pgid, isolation.kind); if (o && o.kind!=='process') return isolation.signal(o, sig); …today's body but via isolation.signal for numeric…` — concretely all four helpers become `async` wrappers: `signalChildProcess` (keeps `child.kill` fallback only for `kind==='process'`), `signalProcessGroup` → `isolation.signal`, `processGroupIsAlive` → `isolation.isAlive`, `waitForProcessGroupExit` → `isolation.waitForExit`; `terminateProcessTree` (:1932-2075) gate at :1946 becomes `ownership !== null && (ownership.kind !== 'process' || Number.isInteger(ownership.pgid))`, win32 branch calls `isolation.terminateWin32Tree` (process only), add `await` at :1947, :1912-1919; `reapProcessGroup` (:2084) via `isolation.signal`; the three `process.kill(-` lines deleted; `statusBody` :1419 unchanged. Internal callers :2192/:2208/:2228 unchanged.

**runtimes/chat-run-records.ts**: `processGroupId: number | string | null`; add `isolationHandle?: IsolationHandle`; `prepareRestart` (:1272-1290) keeps `isolationHandle`. **contracts `api/chat.ts:760`**: `processGroupId?: number | string | null`; `ChatRunStatusResponse.isolation?: { kind: IsolationKind; subjectId: string }` (from `statusBody`).

**runtimes/prompt-file.ts:11-19**: `preparePromptFileForAgent(def, prompt, label, opts: { baseDir?: string } = {})` → `mkdtemp(path.join(opts.baseDir ?? os.tmpdir(), …))`; file written with `O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW`, 0600.

**runtimes/defs/antigravity.ts:45-49**: `ANTIGRAVITY_SETTINGS_PATH` stays as default; runtimeContext `antigravitySettingsPath` (:222) already honoured.

**runtimes/detection.ts**: `ensureDetectedRuntimeCapabilities(agentId, env, handle?)`, `ensureDetectedRuntimeVersions(..., handle?)`; `resolveAgentLaunch` → `isolation.resolveAgentLaunch(handle, def, env)` via injected `runtimeProbeTransport` (module-level setter `setRuntimeProbeTransport({resolveLaunch, exec})`, set only for non-process kinds); `execAgentFile` → transport `exec` when set. `runtimes/invocation.ts` `execAgentFile` gains `options.executor?`. `capabilities.ts` `capabilityCacheKey(agentId, env, subjectScope='')`.

**db.ts**: `daemon_isolation_subjects`, `daemon_isolation_leases`. **cli.ts** `SUBCOMMAND_MAP`: `od daemon isolation status|stop <user>|purge <user> [--json]` ↔ `routes/daemon-isolation.ts` `GET /api/daemon/isolation/subjects`, `POST /api/daemon/isolation/subjects/:hubUserId/{stop,purge}` (self or `OD_ADMIN_USERS`). **scripts/guard.ts** (register at :1653): under `apps/daemon/src/**` outside `services/execution-isolation/{process,uid}.ts`, violation for `/process\.kill\s*\(\s*-/`; violation for `/\bspawn\s*\(/` imported from `node:child_process` in `server.ts`; export `executionIsolationKillPathViolations(sources)`. **auth/multi-user-preflight.ts:25,296-299**: add codes; message names `OD_AGENT_IMAGE`/`OD_ISOLATION_DAEMON_URL`. **runtimes/types.ts** (~:236): `containerUnsupported?: boolean` on `RuntimeAgentDef`; set on agy, atomcode, codebuddy, trae-cli, grok-build, reasonix, aider.

## 7. Historical path and env mapping

The old subject mount table and proposed duplicate `AGENTS.md` data-path
contract have been removed. This retired Docker implementation is not a source
of deployment paths. Current projection, user homes, clones and login files
follow the [root contract](../../../../AGENTS.md#daemon-data-directory-contract).
The [Kubernetes guide](../../multi-user.md) owns the deployment boundary.

## 8. Deploy artifacts

**`deploy/agent-image/Dockerfile`** — base `node:24-bookworm-slim` (glibc). `ARG OD_AGENT_UID=1001 OD_AGENT_GID=1001 GIT_SHA`. Stage `daemon-build`: same pnpm deploy as `deploy/Dockerfile:35-37` → `/opt/od/daemon`; `/od/bin/od` = `exec node /opt/od/daemon/dist/cli.js "$@"`; hyperframes → `/od/bin/hyperframes`; bundled `skills/ design-systems/ craft/ design-templates/` → `/od/*`. Runtime: `apt-get install --no-install-recommends ca-certificates git curl ripgrep procps util-linux python3 poppler-utils`; `groupadd -g $OD_AGENT_GID od && useradd -u $OD_AGENT_UID -g od -m -d /home/od od`; CLIs pinned from `deploy/agent-image/versions.env` (`CLAUDE_CODE=@anthropic-ai/claude-code@x.y.z`, `CODEX=@openai/codex@…`, `OPENCODE=opencode-ai@…`, `GEMINI=@google/gemini-cli@…`, `QWEN=@qwen-code/qwen-code@…`, `CURSOR_AGENT`, `KIMI`, `HYPERFRAMES`) via `npm i -g --prefix /od/agents`; `/od/agents/bin/<def.bin>` for every def without `containerUnsupported`; `/od/bin/od-exec-shim`; `node /od/build/write-manifest.mjs` → `/od/image-manifest.json` `{schema:1, node, od, hyperframes, agents:{<id>:{bin,version}}}`; `/od/check-versions.mjs`. Labels `org.opendesign.agent-image=1`, `org.opendesign.agent-uid=$OD_AGENT_UID`, `org.opencontainers.image.revision=$GIT_SHA`. `ENV HOME=/home/od PATH=/od/bin:/od/agents/bin:…`, `USER od`, `WORKDIR /home/od`, `CMD ["sleep","infinity"]` (no tini in image; `--init` supplies docker-init). Build arg `OD_AGENT_IMAGE_MOCKS=1` copies `mocks/bin/*` over the CLI paths for the e2e lane.

**`deploy/docker-compose.multi-user.yml`** — services: `od-daemon` (deploy/Dockerfile target `multi-user` adding `docker-cli`; env `OD_MULTI_USER=1 OD_EXECUTION_ISOLATION=container OD_AGENT_IMAGE=${OD_AGENT_IMAGE} OD_AGENT_NETWORK=od-agents OD_ISOLATION_HOST_DATA_DIR=${OD_DATA_HOST_DIR} OD_ISOLATION_DAEMON_URL=http://od-daemon:7456 OD_AGENT_IMAGE_PROVIDES_RESOURCES=1 OD_BIND_HOST=0.0.0.0 OD_API_TOKEN OD_HUB_URL=http://od-hub:18790 OD_PUBLIC_ORIGIN OD_SESSION_ENC_KEY OD_ALLOWED_ORIGINS DOCKER_HOST=tcp://docker-proxy:2375`; a historical host bind (concrete mount example removed); networks `od-agents`, `od-control`, `od-hub`; `read_only`, `no-new-privileges`, no socket), `docker-proxy` (`tecnativa/docker-socket-proxy`; `/var/run/docker.sock:ro`; `CONTAINERS=1 EXEC=1 IMAGES=1 POST=1 PING=1 VERSION=1 INFO=1`, all else `0` incl. `BUILD COMMIT NETWORKS VOLUMES SWARM SYSTEM PLUGINS SECRETS AUTH DISTRIBUTION`; `LOG_LEVEL=warning`; network `od-control` only), `od-hub` (`include:` `deploy/od-hub/docker-compose.yml`), profile `prewarm` service `pull-agent-image`. Networks: `od-agents` bridge, `com.docker.network.bridge.enable_icc=false`; `od-control` `internal: true`; `od-hub`. `.env.example` documents every `OD_AGENT_*`/`OD_ISOLATION_*` var.

**`deploy/uid-pool/create-pool.sh`**, **`deploy/tests/agent-image.test.ts`**, **`deploy/tests/multi-user-compose.test.ts`** (source-level always; docker parts gated by `dockerAvailable()` as `od-hub-deploy.test.ts:200-233`).

**`docs/deployment/multi-user.md`** outline: topology; prerequisites (Docker ≥ 24, cgroup v2, `host-gateway`, bind-mounted data dir, uid alignment); security model (socket is root-equivalent, proxy limits surface only; rootless dedicated dockerd or remote `DOCKER_HOST=tcp+tls` recommended; what a compromised agent reaches: own home, `/workspace` per scope, daemon API with run-scoped token); subject scope choice (`user` vs `project`); image build/pin/upgrade/rollback (bump `versions.env` → CI publishes `od-agent:<version>` → set digest → restart → lazy recreate); lifecycle & GC (idle/rm TTL, logout, reconcile, `od daemon isolation …`); observability (`[isolation]` events, lifecycle marks, `/api/auth/me.isolation`); failure-mode table (§9); capacity knobs; uid mode (fstab `hidepid=2,gid=<daemon-gid>`, systemd `AmbientCapabilities=CAP_SETUID CAP_SETGID CAP_CHOWN CAP_FOWNER CAP_KILL CAP_DAC_OVERRIDE`, `acl`, `create-pool.sh`); audit correlation by `runId`; residual risks. No concrete data-dir paths in prose. Cross-link from `deploy/README.md`, design doc §8, and record §4.4 deviations (opaque token instead of `terminate/isAlive` names; `subjectScope` option; container-stop only on broken exec channel).

**`.github/workflows/docker-image.yml`**: job `agent-image-isolation` (paths `deploy/agent-image/**`, `apps/daemon/src/services/execution-isolation/**`, `e2e/tests/isolation/**`): build mocks image, `check-versions`, run docker-gated e2e with `OD_E2E_DOCKER=1`. Never in `ci.yml`.

## 9. Error codes (`packages/contracts/src/errors.ts` `API_ERROR_CODES`, :229 region; preflight codes in `auth/multi-user-preflight.ts:25`)

| code | when | action |
|---|---|---|
| `ISOLATION_DOCKER_UNREACHABLE` | preflight | proxy/`DOCKER_HOST` |
| `ISOLATION_IMAGE_MISSING` | preflight / prepare | pull/pin |
| `ISOLATION_UID_MISMATCH` | preflight | rebuild image with `--build-arg` |
| `ISOLATION_IMAGE_REVISION_MISMATCH` | warning | upgrade image |
| `ISOLATION_HOST_DATA_DIR_MISSING` / `_UNVERIFIED` | preflight | bind mount + env |
| `ISOLATION_DAEMON_URL_MISSING` | preflight | set compose URL |
| `ISOLATION_SANDBOX_CONFLICT` | preflight | unset `OD_SANDBOX_MODE` |
| `ISOLATION_UNAVAILABLE` | prepare (engine error), non-retryable | inspect engine |
| `ISOLATION_SUBJECT_FAILED` | create/start failed | docker events |
| `ISOLATION_PATH_UNMOUNTED` | mapPath / extraRoots | allowlist or unsupported |
| `ISOLATION_AGENT_NOT_IN_IMAGE` | exit 127, no output | versions.env |
| `ISOLATION_EXEC_FAILED` | exit 125/126 | proxy/engine |
| `ISOLATION_EXEC_LOST` | client died, agent alive | proxy restart mid-run |
| `ISOLATION_ACTOR_REQUIRED` | prepare with null actor in non-process kind | bug |
| `ISOLATION_UNSUPPORTED_SURFACE` | terminals/host-tools in multi-user | n/a |
| `ISOLATION_POOL_EXHAUSTED`, `ISOLATION_UID_POOL_INVALID`, `ISOLATION_HIDEPID_MISSING`, `ISOLATION_UID_PRIVILEGE_MISSING`, `ISOLATION_UID_UNSUPPORTED_PLATFORM`, `ISOLATION_ACL_MISSING`, `ISOLATION_PROJECT_ACCESS` | uid mode | runbook |

Web i18n: one generic key `chat.error.isolationUnavailable` ("The execution sandbox for your account is unavailable ({code})") in `types.ts` + 19 locales; CLI `--json` surfaces the code raw. New `cancelOrigin: 'isolation_destroyed'`.

## 10. Red specs (all red at d20b69a11b)

**Unit — `apps/daemon/tests/execution-isolation/`**
- `fake-docker-client.ts`: records argv; scripted `inspect`/`version`/`imageInspect`/`top`/exec exit codes; on `exec … od-exec-shim <pidfile>` writes the host pidfile.
- `process.test.ts`: spawn option object deep-equals the literal at server.ts:15337; ownership equals old ternary; `mapPath/mapEnv` identity; `runTmpDir==os.tmpdir()`; `signal` → `process.kill(-pgid, sig)` spy with ESRCH fallthrough; `prepare` singleton; `envOverrides` `{}`.
- `container.test.ts`: preflight codes (no image, uid label mismatch, containerized without host dir, canary mismatch, sandbox conflict, win32); create argv exact flags, no `--privileged`, no socket, no `-e` credential, mount list equals table for `user` and `project` scopes and never contains `RUNTIME_DATA_DIR` root / SQLite / other users; bind source symlink escape refused; linkedDir outside allowlist → `ISOLATION_PATH_UNMOUNTED`; idempotent + concurrent prepare = one create; stopped → start; digest/mounts-hash drift → rm+create (deferred while live); spawn argv exact, env file 0600 with rewritten env and no host paths, `pid.<attempt>` naming; `mapPath` throws for `os.tmpdir()`, `/etc/passwd`, `users/<other>`, `RUNTIME_DATA_DIR/app-config.json`; `signal` → `kill -TERM -- -<pg>` exec, fallbacks, `stop -t 0` only on engine error + non-empty top; `isAlive` mapping; idle/rm sweeper with fake clock; `destroy('logout')` rm and homes kept, deferred while live; `shutdown` stops not rm; reconcile removes only dead-instance containers; exit 127/125/`EXEC_LOST` classification; probe subject `--network none`.
- `uid.test.ts`: `/proc` mounts pass/fail, caps, platform; pool parse/lease/exhaustion via in-memory sqlite; spawn `{uid,gid,detached:true}`; `signal` = `process.kill(-pgid)`.
- `contract.test.ts`: parametrised over three impls: prepare→spawn→exit then close with exitCode→signal→isAlive false→release idempotent; ownership never a host pgid for non-process; `cacheScope` differs across digests/uids, `''` for process.
- `projection.test.ts`: deny-list; masked media-config has no `CREDENTIAL_ENV_NAMES` value.
- `prompt-file.test.ts`: `baseDir` honoured; `O_EXCL` fails on planted symlink. `mcp-json-nofollow.test.ts`: symlinked `.mcp.json` refused, target untouched. `cwd-aliases-nofollow.test.ts`.
- `runs.termination-through-isolation.test.ts`: `createChatRunService({isolation: spy})` string-token run → `terminateProcessTree/killChild/reapProcessGroup/shutdownActive` call only `isolation.*`; `process.kill` spy zero calls; numeric path: `retry-orphan-process-group.test.ts` + `tests/runtimes/runs.test.ts` green with no edits.
- `capabilities.subject-scope.test.ts`; `detection` transport delegation test.

**Server-level** `apps/daemon/tests/termination-choke-point.test.ts`: `startServer` with `isolationFactory` test seam wrapping the process impl in a recorder; cancel/watchdog/retry/shutdown with mock CLIs assert every teardown reached `isolation.signal` with the captured attempt's ownership and never a successor's.

**Guard** `e2e/tests/scripts/guard-f13c-kill-path.test.ts` (pattern `guard-f11c-boundaries.test.ts:13`): synthetic `process.kill(-x` in `server.ts` → violation; in `services/execution-isolation/process.ts` → none; `spawn(` from child_process in `server.ts` → violation.

**Deploy** `deploy/tests/agent-image.test.ts`, `multi-user-compose.test.ts`: versions.env parses; every non-`containerUnsupported` def bin has a symlink; compose `config` resolves; proxy `BUILD=0 SWARM=0 VOLUMES=0 NETWORKS=0 SYSTEM=0`, proxy on `od-control` only, `internal:true`; daemon mounts no socket; `enable_icc=false`. Docker-gated: build mocks image, `check-versions`, shim group-kill contract (`sh -c 'sleep 100 & sleep 100'` both die), uid label, `--read-only` write to bind-mounted home.

**e2e (docker-gated)** `e2e/tests/isolation/container-isolation.test.ts` (`describe.skipIf(!OD_E2E_DOCKER || !dockerAvailable())`; harness `createSmokeSuite` + `startFakeCollabHub` + `browserLogin` as `multi-user-credentials.test.ts:85-125`, env `OD_EXECUTION_ISOLATION=container`, `OD_AGENT_IMAGE=<mocks image>`, `OD_ISOLATION_ALLOW_MOCKS=1`, `OD_ISOLATION_IDLE_TTL=5s`, `OD_BIND_HOST=0.0.0.0`, `OD_API_TOKEN`, no `OD_MULTI_USER_ALLOW_SHARED_PROCESS`, `OD_MOCKS_ENV_DUMP_DIR` mapped into run scratch): (a) A and B runs → exactly two `od-user-*` containers; (b) in A: `/proc/1/environ` and listings of its home, projection and work tree contain no `SK_B`/B home; `/proc` shows only own tree; `docker inspect A Config.Env` no credential; `curl docker-proxy:2375/_ping` fails; no socket; (c) env dump: `OD_DATA_DIR` names the read-only projection, `OD_DAEMON_URL` the isolation URL, and `HOME`/`OD_PROJECT_DIR` the current subject scopes; prompt file is readable inside the container; (d) long trace with child `sleep` → cancel → `docker top A` lists only `sleep infinity`, client exited, status `canceled/SIGTERM|SIGKILL`; (e) idle → `State.Running=false`, next run restarts; (f) logout A → container removed, `users/A/home` present, B untouched; (g) `/api/auth/me.isolation.kind==='container'`, `GET /api/runs/:id.isolation.kind`; (h) boot with missing image → `ISOLATION_IMAGE_MISSING`; (i) `GET /api/agents` hides `containerUnsupported` defs. `e2e/lib/isolation-contract.ts` shared with `uid-isolation.test.ts` (Linux root job): hidepid absent → `ISOLATION_HIDEPID_MISSING`; with remount → mock records `id -u` = leased uid.

## 11. Single-user unchanged proof
`process.test.ts` option-object identity; existing daemon/e2e suites run with no `OD_EXECUTION_ISOLATION`; `retry-orphan-process-group.test.ts` and `runs.test.ts` unedited and green; no docker module imported (assert `require.cache`/dynamic import not triggered in a process-mode boot test); `pnpm guard`, `pnpm typecheck`, `pnpm --filter @open-design/daemon test`, `pnpm --filter @open-design/contracts test`, `pnpm --filter @open-design/web typecheck`, `node --test deploy/tests/*.test.ts`.

## 12. Out of scope
Per-run containers; network egress policy per user; deleting `users/<id>` on logout (retention decision); per-user antigravity model lock (daemon-global lock over-serialises, stays correct); interactive terminals/host-tools inside the subject (refused now, follow-up); project-dir write audit of daemon file APIs beyond existing realpath guards (`projects.ts:251/813/1466`); Windows daemon + container mode; Engine API/hijack transport (CLI + env-file chosen; revisit only if argv/latency becomes a measured problem); authz plugin for the socket.

## 13. Open questions
1. Default `OD_ISOLATION_SUBJECT_SCOPE`: `user` (§4.4 shape, whole `projects/` rw) vs `project` (closes cross-user project reads, more containers/cold starts). Design ships `user` default with `project` opt-in; maintainer decision before GA.
2. Should logout delete `users/<id>/run-inputs` and `od-data` immediately even while a run is live (currently deferred)?
3. i18n copy for the generic isolation error (19 locales) — product wording.
4. Whether `GET /api/projects/:id` should warm `prepare` in `project` scope.
5. Retention/GDPR: `od daemon isolation purge` deletes homes — needs admin-role definition beyond `OD_ADMIN_USERS`.

## 14. Implementation notes (branch `work-f13c-2`)

What landed, and where it deviates from §2–§9. Anchors moved a few lines since d20b69a11b; grep for the identifiers.

**Landed as specified**
- `services/execution-isolation/{index,process,container,uid,docker-client,projection,subject-registry,nofollow}.ts`; the factory is a `switch` with a `never` default, `container`/`uid` behind dynamic imports.
- `server.ts`: `startServer({ isolationFactory })` test seam (default `createExecutionIsolation`); the single agent `spawn(` replaced by `executionIsolation.spawn` (S8); `prepare` started right after `projectRecord`/`cwd`/`linkedDirs` resolve (S4) and awaited before the agy log / prompt file (S6); `runTmpDir` hosts both; `mapPath` applied to `cwd`, `promptImagePaths`, `extraAllowedDirs`, `promptFilePath`, `agentLogFilePath`, `antigravitySettingsPath`, `OD_TASK_INPUT_DIR`; `OD_TASK_INPUT_DIR` projection root moves to `users/<id>/run-inputs` for non-process kinds; `release` on the final close handler; `setDaemonUrl` after listen; `shutdown` in `shutdownDaemonRuns`; `onUserInvalidated` → `destroy(…, 'revoked')`; restart prewarm (≤ `OD_ISOLATION_PREWARM_MAX` users with unexpired `daemon_sessions`) after listen.
- `runs.ts`: `createChatRunService({ isolation })` (defaults to the process impl, so every existing caller/test is unchanged); `signalChildProcess`/`signalProcessGroup`/`processGroupIsAlive`/`waitForProcessGroupExit`/`reapProcessGroup` are async and dispatch through `decodeOwnership` + `isolation.*`; win32 tree teardown via `isolation.terminateWin32Tree`; the three `process.kill(-…)` lines are gone; `statusBody.isolation = { kind, subjectId }`.
- `routes/auth.ts`: `isolation` dep accepts a per-request function (image, `subjectScope`, caller's `subjects`, `notes`); `onLoginPrewarm`, `onLogout` (awaited).
- Bypass surfaces: `routes/terminal.ts` (create) and `routes/host-tools.ts` (`open-in`) → 403 `ISOLATION_UNSUPPORTED_SURFACE` via `hostShellRefused` when `multiUser && kind !== 'process'`; `connectionTest.ts` agent mode accepts `executionSubject` (`routes/chat.ts` resolves it through `prepare({reason:'probe'})`); `memory-llm.ts` accepts `options.spawnAgent`, threaded from the run's `isolationHandle`.
- `runtimes/detection.ts`: `setRuntimeProbeTransport({ resolveLaunch, exec })` — installed only for non-process kinds; `execAgentFile` gained `options.executor`. `capabilityCacheKey(agentId, env, subjectScope)`.
- `runtimes/env.ts`: `OD_ISOLATION`, `OD_ISOLATION_SUBJECT`, `OD_ISOLATION_ATTEMPT` are child-visible; every other `OD_AGENT_*`/`OD_ISOLATION_*` and `DOCKER_*` key is stripped.
- `.mcp.json` write is no-follow (`writeManagedProjectFileNoFollow`); prompt file `O_EXCL|O_NOFOLLOW` under `runTmp.host`.
- `scripts/guard.ts` "execution isolation kill path"; contracts test pins every §9 code; deploy artifacts (`deploy/agent-image/{Dockerfile,versions.env,od-exec-shim,write-manifest.mjs,check-versions.mjs}`, `deploy/docker-compose.multi-user.yml`, `deploy/.env.multi-user.example`, `deploy/Dockerfile` target `multi-user`, `deploy/uid-pool/create-pool.sh`, `deploy/tests/{agent-image,multi-user-compose}.test.ts`), `docs/deployment/multi-user.md`, AGENTS.md exception paragraph.

**Deviations / simplifications**
- **Probe transport launch resolution** is honoured by `runtimes/launch.ts#resolveAgentLaunch` itself (holder in `runtimes/probe-transport.ts`), so every caller resolves from the manifest when a transport is installed; only the isolation implementations call `resolveHostAgentLaunch`. (Regression: the transport was consulted by `detection.ts` alone, so the onboarding connection test walked the daemon host's PATH and reported image-installed agents as `agent_not_installed`.) It uses a synthetic handle (`subjectId:'probe'`): both non-process impls ignore the handle in `resolveAgentLaunch` (resolution is per image manifest / per host), and the container impl's `prepare` requires an actor even for `reason:'probe'`, so no probe `prepare` runs at boot. `ensureDetectedRuntimeCapabilities(def.id, env)` therefore keeps its two-arg signature; the subject scope reaches the cache through the `OD_ISOLATION_SUBJECT` env merge (§4 "belt and braces" is the env half only).
- **`terminateProcessTree` memo** is cleared once a teardown settles (was: kept for the run's lifetime). A later teardown of the same ownership (daemon shutdown after cancel) re-checks liveness instead of replaying a stale verdict; in-flight dedupe is unchanged. Needed so `shutdownActive` after a cancel still reaches `isolation.signal` (red spec).
- **Image staging for container kind (S5)** — landed in the follow-up (`runtimes/isolation-image-staging.ts`): for non-process kinds every prompt image `mapPath` refuses is `lstat`-checked (symlinks dropped) and copied into `run-tmp/<runId>/uploads/`; the child receives the mapped staged path while host-side readers (pi-rpc base64 forwarding) keep the original. The process kind keeps `promptImagePaths` byte-identical.
- **`isolationErrorCode(unknown) → ISOLATION_UNAVAILABLE`** for a non-`IsolationError` thrown from `prepare`; the daemon log carries `error.stack ?? error.message` and the SSE frame carries the code only.
- **`GET /api/auth/me.isolation.subjects`** filters to the caller's `hubUserId` unless the caller is in `OD_ADMIN_USERS`. The §6 operator surface landed in the follow-up as three tracks over one HTTP shape: `routes/daemon-isolation.ts` (`GET /api/daemon/isolation/subjects`, `POST …/:hubUserId/{stop,purge}`; self or `OD_ADMIN_USERS`; `404 NOT_AVAILABLE_IN_LOCAL_MODE` single-user; `403 USER_PRINCIPAL_REQUIRED` for service principals; `409 ISOLATION_SUBJECT_BUSY` while the target user has a live run, checked against the run registry before the isolation layer), `od daemon isolation status|stop <user>|purge <user> [--json]`, and the Settings → Account & keys "Execution isolation" block (own subject + Stop; admins see every subject with Stop + Purge). `ExecutionIsolation` gained `stop(hubUserId)` / `purge(hubUserId)`: unlike `destroy`, both REFUSE while a run is live instead of deferring; `purge` deletes the per-user runtime trees (`USER_RUNTIME_TREE_NAMES`) and, in uid mode, chowns the tree back to the daemon principal before releasing the lease (§5). Contracts: `api/daemon-isolation.ts`, `ISOLATION_SUBJECT_BUSY`.
- **`versions.env`** pins `claude`, `codex`, `opencode`, `qwen`, `copilot`, `hyperframes` only (registry-verified 2026-09-10). `gemini` has no runtime def in this fork; `cursor-agent` and `kimi` are not npm-distributed (the same-named npm packages are unrelated); other non-npm CLIs need their own Dockerfile stages.
- **`docker-image.yml` `agent-image-isolation` job** (§8) landed in the follow-up: builds the mocks image with `OD_AGENT_IMAGE_MOCKS=1` (gha cache scope `agent-image`), runs `check-versions.mjs`, `node --test deploy/tests/agent-image.test.ts`, and `OD_E2E_DOCKER=1 OD_E2E_AGENT_IMAGE=od-agent-mocks:e2e … e2e/tests/isolation/container-isolation.test.ts`. The workflow's `pull_request.paths` gained `apps/daemon/src/services/execution-isolation/**`, `e2e/tests/isolation/**`, `e2e/lib/vitest/isolation-contract.ts`, `mocks/**`. It stays outside `ci.yml` / Validate workspace.
- `deploy/docker-compose.multi-user.yml` `include:` cannot carry a long-form `env_file` in compose v5; the hub reads `deploy/od-hub/.env` as before. `OD_AGENTS_ICC` (default `false`) is exposed because with ICC off the subjects cannot reach `od-daemon` over the agent bridge; the runbook's "Network" section documents both options.
- Open question 1 (`user` vs `project` default) ships `user`; 2 (logout deletes run-inputs/od-data while a run is live) ships deferred; 3 (i18n copy) — the follow-up adds dedicated run-error-card copy (19 locales) for `ISOLATION_PATH_UNMOUNTED`, `ISOLATION_AGENT_NOT_IN_IMAGE`, `ISOLATION_EXEC_FAILED`, `ISOLATION_UNSUPPORTED_SURFACE`, `ISOLATION_PROJECT_ACCESS` (`runtime/run-failure-ui.ts` `resolveHubFailureUi`); `ISOLATION_POOL_EXHAUSTED` / `ISOLATION_EXEC_LOST` already had cards and every other family member stays on the generic `chat.error.isolationUnavailable` card. The SSE `error` message itself stays English and carries the code.
