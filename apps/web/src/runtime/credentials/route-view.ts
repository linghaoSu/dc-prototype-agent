/**
 * P3 — what a Runner row says about the route a run would take now
 * (`GET /api/credential-route`). Pure; the row component only draws it.
 */
import type { CredentialOwnerView, CredentialRouteLayer, CredentialRouteResponse, CredentialScopesMode } from '@open-design/contracts';

import { isProviderKind } from './credential-view';

export type RouteView =
  | {
    state: 'routed';
    layer: CredentialRouteLayer;
    credentialId: string;
    credentialName: string;
    ownerHubUserId: string;
    /** The hub's display facts of that owner; null on an older daemon or a gone user. */
    owner: CredentialOwnerView | null;
    provider: boolean;
    modelMapping: Record<string, string> | null;
  }
  /** No binding anywhere, and the mode lets the run use the actor's own keys. */
  | { state: 'personal'; mode: CredentialScopesMode }
  | { state: 'blocked'; reason: string; layer: CredentialRouteLayer | null; hintKey: string; retryable: boolean };

export function describeRoute(response: CredentialRouteResponse): RouteView {
  const route = response.route;
  if (route.ok) {
    return {
      state: 'routed',
      layer: route.layer,
      credentialId: route.credential.id,
      credentialName: route.credential.name,
      ownerHubUserId: route.credential.ownerHubUserId,
      owner: route.owner ?? null,
      provider: isProviderKind(route.credential.kind),
      modelMapping: route.modelMapping,
    };
  }
  if (response.fallback === 'personal') return { state: 'personal', mode: response.mode };
  return { state: 'blocked', reason: route.reason, layer: route.layer, hintKey: route.hintKey, retryable: route.retryable };
}

/**
 * When the effective route is a Copilot / custom provider, the model comes
 * from that binding's model mapping: the composer's model picker is locked and
 * says whose mapping decides. The model shown is the one the run injects (the
 * daemon's `effectiveModelMapping`, suggestions included), not just what the
 * binding stores.
 */
export function providerModelLock(response: CredentialRouteResponse | null): { credentialName: string; model: string | null } | null {
  if (!response?.route) return null;
  const view = describeRoute(response);
  if (view.state !== 'routed' || !view.provider) return null;
  const mapping = response.effectiveModelMapping ?? view.modelMapping;
  return { credentialName: view.credentialName, model: mapping?.model ?? mapping?.ANTHROPIC_MODEL ?? null };
}
