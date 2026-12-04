/**
 * Daemon wiring for the provider runtime (P2): one secret store, one Copilot
 * session cache, one proxy token registry and the proxy listener, shared by
 * the HTTP routes and by P1's `ProviderRuntime` consumer.
 *
 * Proxy exposure follows the execution isolation kind:
 * - `process`: `start()` binds a dedicated 127.0.0.1 listener; host children
 *   share the daemon's network namespace, so loopback reaches it.
 * - `kubernetes`: agent Pods have their own network namespace and reach the
 *   daemon only through its Service (`OD_ISOLATION_DAEMON_URL`, already on the
 *   Pods' NO_PROXY list). The handler is mounted on the daemon HTTP server at
 *   `PROVIDER_PROXY_MOUNT_PATH` instead, ahead of every body parser and of the
 *   `/api` session middleware (the per-run token is the authorization).
 */
import { hkdfSync } from 'node:crypto';
import type http from 'node:http';
import path from 'node:path';

import type { IsolationKind } from '../execution-isolation/index.js';
import { createCopilotDeviceFlows, type CopilotDeviceFlows } from './copilot/device-flow.js';
import { createCopilotSessions, type CopilotSessions } from './copilot/sessions.js';
import {
  createProviderProxyHandler,
  createProxyTokenRegistry,
  PROVIDER_PROXY_MOUNT_PATH,
  startLoopbackProviderProxy,
  type LoopbackProviderProxy,
  type ProviderProxyHandler,
  type ProxyTokenRegistry,
} from './proxy.js';
import { createProviderRuntime, type ProviderRuntimeService } from './runtime.js';
import { createFileSecretStore, type SecretStore } from './secret-store.js';
import type { ProviderUsageReport } from './usage-tap.js';

export { PROVIDER_PROXY_MOUNT_PATH } from './proxy.js';
export { createProviderRuntime, materializeProviderHandle } from './runtime.js';

export interface ProviderServicesOptions {
  /** RUNTIME_DATA_DIR — the secret store lives under it. */
  dataDir: string;
  isolationKind: IsolationKind;
  /** Kubernetes: the URL agent Pods use to reach this daemon. */
  daemonUrlForAgents: () => string | null;
  /** OD_SESSION_ENC_KEY bytes (multi-user, required there); a provider subkey is derived from it. */
  sessionEncKey: Buffer | null;
  /**
   * P1: the hub-backed store (`createRoutedProviderSecretStore`). When given,
   * no file store is created and no provider secret touches the disk.
   */
  secrets?: SecretStore;
  fetch?: typeof fetch | undefined;
  log?: (line: string) => void;
  /** P4: per-call usage counters seen by the Copilot proxy, keyed by the run the proxy token was issued for. */
  onProxyUsage?: (runId: string, report: ProviderUsageReport) => void;
}

export interface ProviderServices {
  secrets: SecretStore;
  sessions: CopilotSessions;
  tokens: ProxyTokenRegistry;
  deviceFlows: CopilotDeviceFlows;
  runtime: ProviderRuntimeService;
  proxyHandler: ProviderProxyHandler;
  /** Non-null only under kubernetes isolation. */
  mountPath: string | null;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export function createProviderServices(options: ProviderServicesOptions): ProviderServices {
  const key = options.sessionEncKey
    ? Buffer.from(hkdfSync('sha256', options.sessionEncKey, Buffer.alloc(0), 'od-provider-secrets-v1', 32))
    : undefined;
  const secrets = options.secrets ?? createFileSecretStore({ dir: path.join(options.dataDir, 'provider-secrets'), key, allowPlaintext: !key });
  const sessions = createCopilotSessions({ secrets, fetch: options.fetch });
  const tokens = createProxyTokenRegistry();
  const deviceFlows = createCopilotDeviceFlows({ secrets, fetch: options.fetch });
  const proxyHandler = createProviderProxyHandler({
    tokens,
    sessions,
    fetch: options.fetch,
    onCredentialRefused: (grant) => options.log?.(`copilot credential refused upstream run=${grant.runId} credential=${grant.credentialId}`),
    ...(options.onProxyUsage ? { onUsage: (grant: { runId: string }, report: ProviderUsageReport) => options.onProxyUsage!(grant.runId, report) } : {}),
  });
  const mounted = options.isolationKind === 'kubernetes';
  let loopback: LoopbackProviderProxy | null = null;
  const proxyBaseUrl = (): string | null => {
    if (!mounted) return loopback?.baseUrl ?? null;
    const daemon = options.daemonUrlForAgents()?.replace(/\/+$/u, '');
    return daemon ? `${daemon}${PROVIDER_PROXY_MOUNT_PATH}` : null;
  };
  const runtime = createProviderRuntime({ secrets, sessions, tokens, proxyBaseUrl, fetch: options.fetch });
  return {
    secrets,
    sessions,
    tokens,
    deviceFlows,
    runtime,
    proxyHandler,
    mountPath: mounted ? PROVIDER_PROXY_MOUNT_PATH : null,
    async start() {
      if (mounted || loopback) return;
      loopback = await startLoopbackProviderProxy(proxyHandler);
      options.log?.(`provider proxy listening on ${loopback.baseUrl}`);
    },
    async stop() {
      const current = loopback;
      loopback = null;
      await current?.close();
    },
  };
}

/** Express-compatible middleware for the kubernetes mount. */
export function providerProxyMiddleware(handler: ProviderProxyHandler) {
  return (req: http.IncomingMessage, res: http.ServerResponse): void => {
    handler(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
      res.end();
    });
  };
}
