import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { mergeProxyAwareEnv, resolveSystemProxyEnv } from '@open-design/platform';
import { resolveProjectRelativePath } from '../home-expansion.js';
import { expandConfiguredEnv } from './paths.js';
import { resolveProjectRootFromNestedModule } from '../project-root.js';
import {
  applySandboxRuntimeEnv,
  isSandboxModeEnabled,
  resolveSandboxRuntimeConfig,
  type SandboxRuntimeConfig,
} from '../sandbox-mode.js';

type RuntimeEnvMap = NodeJS.ProcessEnv | Record<string, string>;
type SpawnEnvOptions = {
  resolvedBin?: string | null;
};

const RUNTIME_MODULE_PROJECT_ROOT = resolveProjectRootFromNestedModule(
  path.dirname(fileURLToPath(import.meta.url)),
);

// Build the env passed to spawn() for a given agent adapter.
//
// Auth/config precedence for Local CLI launches:
//
// 1. Provider BYOK is separate. It is used by OpenDesign's direct provider
//    API calls and is not automatically mapped into Local CLI launches.
// 2. The inherited launch env represents the user's local CLI setup
//    (OAuth/login files, CLI homes, or user-owned API-key env). Preserve it
//    so Claude Code/Codex behave like they do in the user's terminal.
// 3. `configuredEnv` comes from Settings -> Local CLI ->
//    "Advanced: proxy & custom paths". It is an explicit low-level CLI env
//    override, so it wins over inherited env, including API-key variables.
//    BASE_URL is optional: when omitted, the underlying CLI uses its own
//    official default endpoint.
/**
 * Claude Code must expose a plan tool, or a Claude run can never draw the Todos
 * card the rest of the product is built around.
 *
 * Claude Code >= 2.1.x retired `TodoWrite` in favour of `TaskCreate` /
 * `TaskUpdate` / `TaskList` / `TaskGet`, and gates that family behind this
 * variable for the current model generation. Measured on 2.1.247, reading the
 * `tools` array of the init frame from `claude -p --output-format stream-json
 * --verbose`:
 *
 *   --model opus   (claude-opus-5)     → Task, TaskOutput, TaskStop
 *   --model sonnet (claude-sonnet-5)   → Task, TaskOutput, TaskStop
 *   … either of those, with the flag   → + TaskCreate, TaskGet, TaskList, TaskUpdate
 *   --model haiku  (claude-haiku-4-5)  → the Task family, flag or not
 *
 * `TodoWrite` appears on no model in that build, so the `default` / `opus` /
 * `sonnet` aliases the model picker offers ship with no plan tool at all unless
 * this is set. `claude-stream.ts` reduces the Task family back into the
 * canonical `TodoWrite` snapshot, so nothing downstream has to know which
 * dialect the installed build speaks.
 *
 * Setting it is monotone — inside Claude Code the check is an early
 * `return true`, so it can only ever ADD the family, never remove `TodoWrite`
 * from a build that still has it — and builds that predate the variable ignore
 * an unknown env key. A value the user set (inherited env, or Settings → Local
 * CLI → Advanced) wins, per the precedence rules above.
 */
function applyClaudeTaskToolEnv(env: NodeJS.ProcessEnv): void {
  if (typeof env.CLAUDE_CODE_ENABLE_TODO_TOOLS === 'string') return;
  env.CLAUDE_CODE_ENABLE_TODO_TOOLS = '1';
}

/**
 * Daemon credentials / deployment wiring that must never reach an agent child
 * (F11c §7.1 moved here from server.ts so every child-spawning module shares
 * one list). `server.ts` re-exports it.
 */
export const DAEMON_ONLY_ENV_KEYS: ReadonlySet<string> = new Set([
  'OD_API_TOKEN',
  'OD_SESSION_ENC_KEY',
  'OD_HUB_URL',
  'OD_HUB_CONTROL_KEY',
  'OD_PUBLIC_ORIGIN',
  // F15 rollout flag for user-owned login files; daemon-side policy only.
  'OD_LOGIN_FILES',
  // F13c execution-isolation deployment wiring. A child never learns which
  // image, control-plane endpoint or daemon data directory it runs under.
  'OD_EXECUTION_ISOLATION',
  'OD_AGENT_IMAGE',
  'OD_AGENT_NETWORK',
  'OD_AGENT_UID',
  'OD_AGENT_GID',
  'OD_AGENT_MEMORY',
  'OD_AGENT_PIDS',
  'OD_AGENT_CPUS',
  'OD_AGENT_TMP_SIZE',
  'OD_AGENT_PROBE_HOME_SIZE',
  'OD_AGENT_SECCOMP',
  'OD_AGENT_IMAGE_PROVIDES_RESOURCES',
  'OD_ISOLATION_DAEMON_URL',
  'OD_ISOLATION_SUBJECT_SCOPE',
  'OD_ISOLATION_MOUNT_ALLOWED_ROOTS',
  'OD_ISOLATION_IDLE_TTL',
  'OD_ISOLATION_RM_TTL',
  'OD_ISOLATION_PREWARM_MAX',
  'OD_ISOLATION_ALLOW_MOCKS',
  // F14c: the leased GitLab token env, the CA bundle, and the daemon's external
  // git dir pointers never reach an agent child.
  'OD_GIT_CREDENTIAL',
  'OD_GITLAB_CA_BUNDLE',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'DOCKER_HOST',
  'DOCKER_CERT_PATH',
  'DOCKER_TLS_VERIFY',
  'KUBECONFIG',
  'KUBERNETES_SERVICE_HOST',
  'KUBERNETES_SERVICE_PORT',
  'KUBERNETES_SERVICE_PORT_HTTPS',
]);

/**
 * F13c §4/§7 — the three isolation keys the CHILD must receive: the kind it
 * runs under, the subject (image digest / uid digest) that scopes capability
 * probes, and the attempt number. Everything else under `OD_ISOLATION_*` and
 * `OD_AGENT_*` is daemon deployment wiring and is stripped.
 */
export const CHILD_VISIBLE_ISOLATION_ENV_KEYS: ReadonlySet<string> = new Set([
  'OD_ISOLATION',
  'OD_ISOLATION_SUBJECT',
  'OD_ISOLATION_ATTEMPT',
]);

/** Prefix match companion to `DAEMON_ONLY_ENV_KEYS` for the open-ended `OD_AGENT_*` / `OD_ISOLATION_*` families (F13c). */
export function isDaemonOnlyEnvKey(upperKey: string): boolean {
  if (CHILD_VISIBLE_ISOLATION_ENV_KEYS.has(upperKey)) return false;
  return DAEMON_ONLY_ENV_KEYS.has(upperKey) || upperKey.startsWith('OD_AGENT_') || upperKey.startsWith('OD_ISOLATION_')
    || upperKey.startsWith('OD_K8S_') || upperKey.startsWith('KUBERNETES_');
}

/**
 * Remove daemon-only keys (and, when `stripCredentials`, every provider
 * credential) from a child base env. Case-insensitive on
 * the key so Windows casing cannot smuggle one through.
 */
export function stripDaemonOnlyEnv<T extends Record<string, string | undefined>>(
  env: T,
  options: { stripCredentials?: boolean; credentialNames?: ReadonlySet<string> } = {},
): T {
  const credentialNames = options.credentialNames ?? new Set<string>();
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (
      isDaemonOnlyEnvKey(upper)
      || (options.stripCredentials === true && credentialNames.has(upper))
    ) {
      delete env[key];
    }
  }
  return env;
}

export function spawnEnvForAgent(
  agentId: string,
  baseEnv: RuntimeEnvMap,
  configuredEnv: unknown = {},
  systemProxyEnv: RuntimeEnvMap = resolveSystemProxyEnv(),
  _options: SpawnEnvOptions = {},
): NodeJS.ProcessEnv {
  const sandboxRuntime = sandboxRuntimeConfigForBaseEnv(baseEnv);
  const expandedConfiguredEnv = expandConfiguredEnv(configuredEnv);
  const env = mergeProxyAwareEnv(
    process.platform,
    systemProxyEnv,
    baseEnv,
    expandedConfiguredEnv,
  );
  if (agentId === 'claude') {
    applyClaudeTaskToolEnv(env);
    return finalizeRuntimeEnv(env, sandboxRuntime);
  }
  if (agentId === 'codex') {
    // Name the rollout root the codex CLI is about to write into. Child
    // evidence is read back from `<CODEX_HOME>/sessions/.../rollout-*.jsonl`,
    // and `collectCodexChildEvidence` deliberately refuses a homedir fallback
    // so it can never attribute one install's sessions to another. That leaves
    // the caller owing it an explicit root — which nothing supplied, so the
    // collector's `CODEX_HOME` guard was false on every default install and a
    // complex Run's native Children went unobserved. The plan still locked
    // complex, then failed certification for evidence the daemon simply never
    // looked for.
    if (!env.CODEX_HOME?.trim()) {
      const home = os.homedir();
      if (home) env.CODEX_HOME = path.join(home, '.codex');
    }
    return finalizeRuntimeEnv(env, sandboxRuntime);
  }
  return finalizeRuntimeEnv(env, sandboxRuntime);
}

export function runAttemptIndex(input: {
  cumulativeRetryAttemptCount?: number | null;
  retryAttemptCount?: number | null;
  manualResumeAttemptCount?: number | null;
}): number {
  const normalizedCount = (value: number | null | undefined): number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0
      ? Math.floor(value)
      : 0;
  return (
    normalizedCount(input.cumulativeRetryAttemptCount) +
    normalizedCount(input.retryAttemptCount) +
    normalizedCount(input.manualResumeAttemptCount)
  );
}

function sandboxRuntimeConfigForBaseEnv(
  baseEnv: RuntimeEnvMap,
): SandboxRuntimeConfig | null {
  if (!isSandboxModeEnabled(baseEnv)) return null;
  const dataDir = baseEnv.OD_DATA_DIR?.trim();
  if (!dataDir) return null;
  const resolvedDataDir = resolveProjectRelativePath(
    dataDir,
    RUNTIME_MODULE_PROJECT_ROOT,
  );
  return resolveSandboxRuntimeConfig(true, resolvedDataDir);
}

function reapplySandboxRuntimeEnv(
  env: NodeJS.ProcessEnv,
  sandboxRuntime: SandboxRuntimeConfig | null,
): NodeJS.ProcessEnv {
  if (!sandboxRuntime) return env;
  return applySandboxRuntimeEnv(env, sandboxRuntime);
}

function finalizeRuntimeEnv(
  env: NodeJS.ProcessEnv,
  sandboxRuntime: SandboxRuntimeConfig | null,
): NodeJS.ProcessEnv {
  const finalizedEnv = reapplySandboxRuntimeEnv(env, sandboxRuntime);
  applyWindowsUserCacheEnv(finalizedEnv);
  return finalizedEnv;
}

function stripKeysCaseInsensitive(
  env: NodeJS.ProcessEnv,
  keysToStrip: readonly string[],
): void {
  const keysUpper = new Set(keysToStrip.map((key) => key.toUpperCase()));
  for (const key of Object.keys(env)) {
    if (keysUpper.has(key.toUpperCase())) delete env[key];
  }
}

function applyWindowsUserCacheEnv(env: NodeJS.ProcessEnv): void {
  if (process.platform !== 'win32') return;

  // GUI-launched Windows daemons can inherit enough PATH to resolve a CLI
  // while still missing the profile/cache variables CLIs use at startup.
  const userProfile =
    envValue(env, 'USERPROFILE') ||
    envValue(env, 'HOME') ||
    os.homedir();
  if (!userProfile) return;

  setEnvIfMissing(env, 'USERPROFILE', userProfile);
  const localAppData =
    envValue(env, 'LOCALAPPDATA') ||
    path.win32.join(userProfile, 'AppData', 'Local');
  setEnvIfMissing(env, 'LOCALAPPDATA', localAppData);
  setEnvIfMissing(
    env,
    'APPDATA',
    path.win32.join(userProfile, 'AppData', 'Roaming'),
  );
  const tempDir = path.win32.join(localAppData, 'Temp');
  setEnvIfMissing(env, 'TEMP', tempDir);
  setEnvIfMissing(env, 'TMP', tempDir);
}

function envValue(env: NodeJS.ProcessEnv, key: string): string | null {
  const existingKey = Object.keys(env).find(
    (candidate) => candidate.toUpperCase() === key.toUpperCase(),
  );
  const value = existingKey ? env[existingKey] : undefined;
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed ? (value as string) : null;
}

function setEnvIfMissing(
  env: NodeJS.ProcessEnv,
  key: string,
  value: string,
): void {
  if (envValue(env, key)) return;
  const existingKey = Object.keys(env).find(
    (candidate) => candidate.toUpperCase() === key.toUpperCase(),
  );
  env[existingKey ?? key] = value;
}
