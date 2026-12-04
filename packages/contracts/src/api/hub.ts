import type { WorkspaceDirectoryItem } from './collab.js';

/** Native self-host control plane. GitLab remains the identity and repository authority. */
export const NATIVE_HUB_WORKSPACE_HEADER = 'x-design-loom-workspace-id' as const;
export const NATIVE_HUB_INVOCATION_SOURCE_HEADER = 'x-design-loom-invocation-source' as const;
/** Existing workspace ID grammar, shared by HTTP and native/compat callers. */
export const NATIVE_HUB_WORKSPACE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export type NativeHubCapability =
  | 'gitlab-authority-v1'
  | 'workspace-authority-fresh-v1'
  | 'user-settings-cas-v1'
  | 'user-secrets-v1'
  | 'resources-cas-v1'
  | 'collaboration-v1'
  | 'review-events-v1';

export interface NativeHubCapabilitiesResponse {
  schemaVersion: 1;
  protocol: 'design-loom-hub';
  /** Consumers check the individual capability they need; unknown names can be ignored. */
  capabilities: readonly string[];
  workspaceHeader: typeof NATIVE_HUB_WORKSPACE_HEADER;
  invocationSourceHeader: typeof NATIVE_HUB_INVOCATION_SOURCE_HEADER;
  authentication: { gitlab: boolean; controlKeys: true };
}

/** HTTP 501. No domain payload accompanies an unavailable capability. */
export interface NativeHubUnavailableResponse {
  error: 'not_supported';
}

/** Explicit authority read, not the compatibility directory's cached mirror. */
export interface NativeHubFreshDirectoryResponse {
  schemaVersion: 1;
  authority: 'fresh';
  userId: string;
  items: WorkspaceDirectoryItem[];
}

export type NativeHubWorkspaceHeaderError = 'invalid_workspace_header';

/** Narrow an untrusted discovery response before trusting its advertised transport. */
export function parseNativeHubCapabilities(value: unknown): NativeHubCapabilitiesResponse | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (v.schemaVersion !== 1 || v.protocol !== 'design-loom-hub'
    || v.workspaceHeader !== NATIVE_HUB_WORKSPACE_HEADER
    || v.invocationSourceHeader !== NATIVE_HUB_INVOCATION_SOURCE_HEADER
    || !Array.isArray(v.capabilities)
    || !v.capabilities.every((cap) => typeof cap === 'string' && /^[a-z0-9-]{1,128}$/.test(cap))
    || new Set(v.capabilities).size !== v.capabilities.length) return null;
  const auth = v.authentication;
  if (!auth || typeof auth !== 'object' || Array.isArray(auth)) return null;
  const a = auth as Record<string, unknown>;
  if (typeof a.gitlab !== 'boolean' || a.controlKeys !== true) return null;
  return {
    schemaVersion: 1, protocol: 'design-loom-hub', capabilities: [...v.capabilities],
    workspaceHeader: NATIVE_HUB_WORKSPACE_HEADER, invocationSourceHeader: NATIVE_HUB_INVOCATION_SOURCE_HEADER,
    authentication: { gitlab: a.gitlab, controlKeys: true },
  };
}
