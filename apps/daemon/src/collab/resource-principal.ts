import {
  workspaceContextHasTeamIdentity,
  type WorkspaceCollabContext,
} from '@open-design/contracts';
import type { NativeHubControlApiContext } from '../integrations/native-hub-context.js';

// Ephemeral capability binding, outside the serializable routing DTO. Existing
// authority registry/session revocation remains the single source of identity.
interface ResourceSessionBinding { readSession: () => NativeHubControlApiContext | null; partitionKey: string }
const sessions = new WeakMap<ResourceHubPrincipal, ResourceSessionBinding>();
const generations = new WeakMap<object, number>();
let nextGeneration = 0;
export function bindResourceHubSession(
  principal: ResourceHubPrincipal,
  readSession: () => NativeHubControlApiContext | null,
  authority?: { identityKey: string; owner: object },
): ResourceHubPrincipal {
  const owner = authority?.owner ?? readSession;
  let generation = generations.get(owner);
  if (generation === undefined) { generation = ++nextGeneration; generations.set(owner, generation); }
  sessions.set(principal, { readSession, partitionKey: `${authority?.identityKey ?? 'captured'}:${generation}` });
  return principal;
}
export function resourceHubSessionReader(principal: ResourceHubPrincipal | null | undefined): (() => NativeHubControlApiContext | null) | null {
  return principal ? sessions.get(principal)?.readSession ?? null : null;
}
export function resourceHubAuthorityPartitionKey(principal: ResourceHubPrincipal): string {
  return sessions.get(principal)?.partitionKey ?? 'unbound';
}
export function cloneResourceHubPrincipal(principal: ResourceHubPrincipal): ResourceHubPrincipal {
  const copy = { ...principal };
  const binding = sessions.get(principal);
  if (binding) sessions.set(copy, binding);
  return copy;
}

/**
 * Workspace identity used to scope collaboration state. Authentication is
 * owned by the native Hub session; these fields are routing context only.
 */
export interface ResourceHubPrincipal {
  memberId: string;
  /** Workspace-scoped resource id.  */
  teamId: string;
  role: WorkspaceCollabContext['role'];
  lifecycleState: WorkspaceCollabContext['lifecycleState'];
  workspaceType?: WorkspaceCollabContext['workspaceType'];
}

/** Derive resource scope from the one login-backed workspace context. */
export function contextToResourceHubPrincipal(
  context: WorkspaceCollabContext | null,
): ResourceHubPrincipal | null {
  if (!context || !workspaceContextHasTeamIdentity(context)) return null;
  return {
    memberId: context.workspaceMemberId,
    teamId: context.teamId ?? context.workspaceId,
    role: context.role,
    lifecycleState: context.lifecycleState,
    workspaceType: context.workspaceType,
  };
}
