import type { AgentLaunchResolution } from './launch.js';
import type { RuntimeAgentDef, RuntimeExecOptions } from './types.js';

/**
 * F13c §6 — runtime probe transport. Detection probes (`--version`, `--help`,
 * model listing, compatibility) and launch resolution go to the host by
 * default. On a daemon whose agents run in an isolated subject (Kubernetes /
 * uid) the server installs a transport that resolves launches from the image
 * manifest and executes probes inside the shared probe subject, so nothing
 * is probed on the daemon host. Set only for non-process kinds.
 *
 * The holder lives in its own module so `launch.ts` can consult it without a
 * runtime import cycle through `detection.ts`. Every `resolveAgentLaunch`
 * caller — detection, the connection test, the chat run path, memory
 * extraction — therefore sees the same answer: under Kubernetes
 * isolation the daemon host has no agent CLIs at all, so a host-side PATH
 * walk from any of those sites misreports an image-installed agent as
 * `agent_not_installed`.
 */
export type RuntimeProbeTransport = {
  resolveLaunch: (
    def: RuntimeAgentDef,
    configuredEnv: Record<string, string | undefined>,
    opts?: { skipPathCandidates?: string[] },
  ) => AgentLaunchResolution;
  exec: NonNullable<RuntimeExecOptions['executor']>;
  /**
   * Agent-image mode: defs flagged `agentImageUnsupported` cannot run inside the
   * agent image, so `GET /api/agents` hides them instead of reporting a
   * spurious "not installed" for a CLI the operator could never add.
   */
  hideAgentImageUnsupported?: boolean;
};

let runtimeProbeTransport: RuntimeProbeTransport | null = null;

export function setRuntimeProbeTransport(transport: RuntimeProbeTransport | null): void {
  runtimeProbeTransport = transport;
}

export function getRuntimeProbeTransport(): RuntimeProbeTransport | null {
  return runtimeProbeTransport;
}
