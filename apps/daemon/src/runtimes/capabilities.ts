import { createHash } from 'node:crypto';

import { stripCredentialEnv } from '../app-config.js';
import type { RuntimeCapabilityMap } from './types.js';

/**
 * F11c §4 G — `--help` capability cache keyed by (agent, configured env).
 *
 * The key hashes the credential-STRIPPED, sorted configured env: two users
 * with different `CLAUDE_CONFIG_DIR`s get two entries, while a credential
 * value change (hub rotation, SECRET_INVALID swap) maps to the same key and
 * never lands a secret in the Map.
 *
 * F13c: `subjectScope` (`''` | `kubernetes:<imageDigest>`) keys
 * the probe by execution-isolation subject too, so a `--help` map probed inside
 * one agent image is never reused for another (belt and braces alongside the
 * `OD_ISOLATION_SUBJECT` entry the run seam merges into `configuredEnv`).
 */
export function capabilityCacheKey(
  agentId: string,
  configuredEnv: Record<string, string | undefined> = {},
  subjectScope = '',
): string {
  const entries = Object.entries(stripCredentialEnv(configuredEnv))
    .filter(([, value]) => typeof value === 'string')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const payload = subjectScope ? JSON.stringify([subjectScope, entries]) : JSON.stringify(entries);
  return `${agentId}:${createHash('sha256').update(payload).digest('hex')}`;
}

/** Composite-keyed cache. Prefer `agentCapabilitiesFor` / `rememberAgentCapabilities`. */
export const agentCapabilities = new Map<string, RuntimeCapabilityMap>();

// Most recent composite key per agent, so a def's `buildArgs` (which knows
// only the agent id) resolves to the latest probed entry.
const latestKeyByAgent = new Map<string, string>();

export function rememberAgentCapabilities(
  agentId: string,
  caps: RuntimeCapabilityMap,
  configuredEnv: Record<string, string | undefined> = {},
  subjectScope = '',
): string {
  const key = capabilityCacheKey(agentId, configuredEnv, subjectScope);
  agentCapabilities.set(key, caps);
  latestKeyByAgent.set(agentId, key);
  return key;
}

/**
 * The exact entry for (agent, env) when `configuredEnv` is given, else the most
 * recent entry for the agent. `undefined` when nothing was probed yet.
 */
export function agentCapabilitiesFor(
  agentId: string,
  configuredEnv?: Record<string, string | undefined>,
  subjectScope = '',
): RuntimeCapabilityMap | undefined {
  if (configuredEnv) {
    const exact = agentCapabilities.get(capabilityCacheKey(agentId, configuredEnv, subjectScope));
    if (exact) return exact;
  }
  const latest = latestKeyByAgent.get(agentId);
  if (latest) {
    const remembered = agentCapabilities.get(latest);
    if (remembered) return remembered;
  }
  // A bare agent-id entry is an env-independent default (the pre-composite
  // shape, still used by tests and by callers with no configured env).
  return agentCapabilities.get(agentId);
}

export function forgetAgentCapabilities(agentId: string): void {
  for (const key of [...agentCapabilities.keys()]) {
    if (key === agentId || key.startsWith(`${agentId}:`)) agentCapabilities.delete(key);
  }
  latestKeyByAgent.delete(agentId);
}
