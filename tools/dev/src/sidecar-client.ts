import {
  APP_KEYS,
  type DaemonStatusSnapshot,
  type WebStatusSnapshot,
} from "@open-design/sidecar-proto";
import { getSidecarStatus, type SidecarStamp } from "@open-design/sidecar";

export type AppRuntimeLookup = {
  base: string;
  namespace: string;
};

function convergedStamp(runtime: AppRuntimeLookup, app: (typeof APP_KEYS)[keyof typeof APP_KEYS]): SidecarStamp {
  return {
    app,
    channel: "local",
    mode: "dev",
    namespace: runtime.namespace,
    source: "tools-dev",
  };
}

export const DAEMON_STARTUP_TIMEOUT_MS = 120_000;
const WEB_STARTUP_TIMEOUT_MS = 35_000;
/**
 * Caller-provided readiness budget for the daemon and web status waits, in
 * milliseconds. It can only RAISE the defaults above: a loaded CI runner
 * (cold Next dev compile) needs minutes, a developer machine never waits
 * less than before. Ignored unless it is a positive integer.
 */
export const STARTUP_TIMEOUT_ENV = "OD_TOOLS_DEV_STARTUP_TIMEOUT_MS";

export function startupTimeoutMs(defaultMs: number, env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[STARTUP_TIMEOUT_ENV]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return defaultMs;
  const requested = Number(raw);
  return Number.isSafeInteger(requested) && requested > defaultMs ? requested : defaultMs;
}

type ProcessAliveProbe = () => boolean;

function assertSpawnedProcessAlive(appName: string, isProcessAlive: ProcessAliveProbe | undefined): void {
  if (isProcessAlive?.() === false) {
    throw new Error(`${appName} exited before exposing status`);
  }
}

export async function inspectDaemonRuntime(runtime: AppRuntimeLookup, timeoutMs = 800): Promise<DaemonStatusSnapshot | null> {
  try {
    return await getSidecarStatus<DaemonStatusSnapshot>(convergedStamp(runtime, APP_KEYS.DAEMON), { timeoutMs });
  } catch {
    return null;
  }
}

export async function waitForDaemonRuntime(
  runtime: AppRuntimeLookup,
  timeoutMs = startupTimeoutMs(DAEMON_STARTUP_TIMEOUT_MS),
  isProcessAlive?: ProcessAliveProbe,
): Promise<DaemonStatusSnapshot> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    assertSpawnedProcessAlive(APP_KEYS.DAEMON, isProcessAlive);
    const snapshot = await inspectDaemonRuntime(runtime, 800);
    if (snapshot?.url != null) return snapshot;
    assertSpawnedProcessAlive(APP_KEYS.DAEMON, isProcessAlive);
    await new Promise((resolveWait) => setTimeout(resolveWait, 150));
  }
  assertSpawnedProcessAlive(APP_KEYS.DAEMON, isProcessAlive);
  throw new Error("daemon did not expose status in time");
}

export async function inspectWebRuntime(runtime: AppRuntimeLookup, timeoutMs = 800): Promise<WebStatusSnapshot | null> {
  try {
    return await getSidecarStatus<WebStatusSnapshot>(convergedStamp(runtime, APP_KEYS.WEB), { timeoutMs });
  } catch {
    return null;
  }
}

export async function waitForWebRuntime(
  runtime: AppRuntimeLookup,
  timeoutMs = startupTimeoutMs(WEB_STARTUP_TIMEOUT_MS),
  isProcessAlive?: ProcessAliveProbe,
): Promise<WebStatusSnapshot> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    assertSpawnedProcessAlive(APP_KEYS.WEB, isProcessAlive);
    const snapshot = await inspectWebRuntime(runtime, 800);
    if (snapshot?.url != null) return snapshot;
    assertSpawnedProcessAlive(APP_KEYS.WEB, isProcessAlive);
    await new Promise((resolveWait) => setTimeout(resolveWait, 150));
  }
  assertSpawnedProcessAlive(APP_KEYS.WEB, isProcessAlive);
  throw new Error("web did not expose status in time");
}
