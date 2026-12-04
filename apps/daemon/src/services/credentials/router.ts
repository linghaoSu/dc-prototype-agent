/**
 * Credential route client (P1). The ONE place the daemon asks the hub which
 * credential a run uses: `explicit > project > workspace > system`, decided
 * and audited by the hub (`/api/v1/credential-route`). This module only maps
 * the hub's answer onto the run seam's outcomes and the routing switch
 * (`OD_CREDENTIAL_SCOPES`):
 *
 *   off      → never consulted; the run keeps the pre-P1 personal path.
 *   prefer   → a binding decides; `no_binding` (or a hub without credential
 *              scopes) falls back to the actor's own hub keys / login files.
 *   enforce  → `no_binding` fails the run like every other refusal.
 *
 * A refused route never falls through: `BLOCKED_CREDENTIAL_SCOPE:<reason>`.
 * Values live only in the returned `secret` and are dropped by the caller.
 */
import {
  CREDENTIAL_ROUTE_HINT_KEYS,
  isCredentialKind,
  isCredentialRouteDeniedReason,
  type CredentialOwnerView,
  type CredentialRouteDeniedReason,
  type CredentialRouteLayer,
  type CredentialRouteResult,
  type CredentialRowOrigin,
  type CredentialScopesMode,
  type CredentialSummary,
} from '@open-design/contracts';

import type { RunActor } from '../../auth/principal.js';
import { isHubUnavailable, type HubCredentialRouteBody, type HubHttpResult, type HubSecretsClient } from '../../auth/hub-client.js';
import { RunCredentialError } from '../run-credentials-error.js';
import { credentialFitsRunner, withDerivedAgents } from './agents.js';

export interface RunRouteInput {
  projectId: string | null;
  workspaceId: string | null;
  explicitCredentialId?: string | null;
}

export type RoutedSecret =
  | { type: 'value'; value: string; envName: string | null; fingerprint: string; revision: number }
  | { type: 'files'; files: Record<string, { value: string; fingerprint: string; revision: number }> };

export interface RoutedCredential {
  kind: 'routed';
  layer: CredentialRouteLayer;
  scope: string | null;
  bindingId: string | null;
  credential: CredentialSummary;
  modelMapping: Record<string, string> | null;
  secret: RoutedSecret;
}

export type RunRouteOutcome =
  | RoutedCredential
  | { kind: 'unrouted'; reason: 'mode_off' | 'no_binding' | 'hub_without_scopes' | 'hub_unavailable' | 'hub_rejected' };

export interface CredentialRouter {
  readonly mode: CredentialScopesMode;
  /** Run-time resolve with reveal (odr_). Throws `RunCredentialError` for every refusal the policy does not absorb. */
  resolveForRun(actor: RunActor, agentId: string, route: RunRouteInput, ctx: { runId?: string; purpose: string }): Promise<RunRouteOutcome>;
  /** Preview without reveal for `GET /api/credential-route` (odc_). `null` = the hub has no credential scopes. */
  preview(key: string, agentId: string, route: RunRouteInput): Promise<{ result: HubHttpResult; route: CredentialRouteResult | null }>;
}

export interface CredentialRouterDeps {
  mode: CredentialScopesMode;
  policy: 'strict' | 'fallback';
  hub: HubSecretsClient;
  daemonInstanceId: string;
  timeoutMs: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const ORIGINS: readonly CredentialRowOrigin[] = ['stored', 'legacy-secret', 'legacy-login-file'];

/** Explicit pick of the hub's owner display facts (`OwnerWire`); null when absent or malformed. */
export function parseCredentialOwner(raw: unknown): CredentialOwnerView | null {
  if (!isRecord(raw) || typeof raw.hubUserId !== 'string' || !raw.hubUserId) return null;
  return {
    hubUserId: raw.hubUserId,
    name: typeof raw.name === 'string' && raw.name ? raw.name : raw.hubUserId,
    username: typeof raw.username === 'string' && raw.username ? raw.username : null,
    avatarUrl: typeof raw.avatarUrl === 'string' && /^https?:\/\//i.test(raw.avatarUrl) ? raw.avatarUrl : null,
  };
}

/** Explicit field pick from the hub wire; never a spread (no stray value can ride along). */
export function parseCredentialSummary(raw: unknown): CredentialSummary | null {
  if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.ownerHubUserId !== 'string' || !isCredentialKind(raw.kind)) return null;
  const verification = isRecord(raw.verification) ? raw.verification : {};
  const summary: CredentialSummary = {
    id: raw.id,
    ownerHubUserId: raw.ownerHubUserId,
    name: typeof raw.name === 'string' ? raw.name : raw.id,
    kind: raw.kind,
    agents: Array.isArray(raw.agents) ? raw.agents.filter((a): a is string => typeof a === 'string') : [],
    status: raw.status === 'disabled' ? 'disabled' : 'active',
    disabledReason: typeof raw.disabledReason === 'string' ? raw.disabledReason : null,
    envName: typeof raw.envName === 'string' ? raw.envName : null,
    tail: typeof raw.tail === 'string' ? raw.tail : '',
    settings: isRecord(raw.settings) ? { ...raw.settings } : {},
    verification: {
      lastVerifiedAt: typeof verification.lastVerifiedAt === 'string' ? verification.lastVerifiedAt : null,
      ok: typeof verification.ok === 'boolean' ? verification.ok : null,
      error: typeof verification.error === 'string' ? verification.error : null,
      ...(Array.isArray(verification.models) ? { models: verification.models.filter((m): m is string => typeof m === 'string') } : {}),
    },
    origin: (ORIGINS as readonly unknown[]).includes(raw.origin) ? (raw.origin as CredentialRowOrigin) : 'stored',
    readOnly: raw.readOnly === true,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : '',
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
  };
  return withDerivedAgents(summary);
}

function parseSecret(raw: unknown): RoutedSecret | null {
  if (!isRecord(raw)) return null;
  if (raw.type === 'value' && typeof raw.value === 'string' && raw.value.length > 0) {
    return {
      type: 'value',
      value: raw.value,
      envName: typeof raw.envName === 'string' ? raw.envName : null,
      fingerprint: typeof raw.fingerprint === 'string' ? raw.fingerprint : '',
      revision: typeof raw.revision === 'number' ? raw.revision : 0,
    };
  }
  if (raw.type === 'files' && isRecord(raw.files)) {
    const files: Record<string, { value: string; fingerprint: string; revision: number }> = {};
    for (const [fileKey, entry] of Object.entries(raw.files)) {
      if (isRecord(entry) && typeof entry.value === 'string' && typeof entry.fingerprint === 'string' && typeof entry.revision === 'number') {
        files[fileKey] = { value: entry.value, fingerprint: entry.fingerprint, revision: entry.revision };
      }
    }
    return { type: 'files', files };
  }
  return null;
}

const LAYERS: readonly CredentialRouteLayer[] = ['explicit', 'project', 'workspace', 'system'];

function denied(reason: CredentialRouteDeniedReason, layer: CredentialRouteLayer | null, retryable = false): CredentialRouteResult {
  return { ok: false, code: 'BLOCKED_CREDENTIAL_SCOPE', reason, layer, retryable, hintKey: CREDENTIAL_ROUTE_HINT_KEYS[reason] };
}

/** Hub route body → contract result (value-free) plus the parsed secret when one was revealed. */
export function parseRouteBody(body: unknown, agentId: string): { route: CredentialRouteResult; secret: RoutedSecret | null; credential: CredentialSummary | null } {
  if (!isRecord(body)) return { route: denied('route_unavailable', null, true), secret: null, credential: null };
  const layer = LAYERS.includes(body.layer as CredentialRouteLayer) ? (body.layer as CredentialRouteLayer) : null;
  if (body.ok !== true) {
    const reason = isCredentialRouteDeniedReason(body.reason) ? body.reason : 'route_unavailable';
    return { route: denied(reason, reason === 'no_binding' ? null : layer, reason === 'route_unavailable'), secret: null, credential: null };
  }
  const credential = parseCredentialSummary(body.credential);
  if (!credential || !layer) return { route: denied('route_unavailable', layer, true), secret: null, credential: null };
  // The hub has no agent → env table; a legacy secret bound for a runner that cannot use its env name is refused here.
  if (!credentialFitsRunner(credential, agentId)) return { route: denied('runner_mismatch', layer), secret: null, credential };
  const mapping = isRecord(body.modelMapping) ? Object.fromEntries(Object.entries(body.modelMapping).filter((e): e is [string, string] => typeof e[1] === 'string')) : null;
  return {
    route: {
      ok: true,
      layer,
      scope: typeof body.scope === 'string' ? body.scope : null,
      bindingId: typeof body.bindingId === 'string' ? body.bindingId : null,
      credential,
      modelMapping: mapping,
      owner: parseCredentialOwner(body.owner),
    },
    secret: parseSecret(body.secret),
    credential,
  };
}

export function createCredentialRouter(deps: CredentialRouterDeps): CredentialRouter {
  const { mode, policy, hub, daemonInstanceId, timeoutMs } = deps;

  function routeBody(agentId: string, route: RunRouteInput): HubCredentialRouteBody {
    return {
      projectId: route.projectId,
      workspaceId: route.workspaceId,
      runner: agentId,
      ...(route.explicitCredentialId ? { explicitCredentialId: route.explicitCredentialId } : {}),
    };
  }

  function blocked(reason: CredentialRouteDeniedReason): never {
    throw new RunCredentialError('BLOCKED_CREDENTIAL_SCOPE', `credential route refused: ${reason}`, [reason], { retryable: reason === 'route_unavailable' });
  }

  return {
    mode,
    async resolveForRun(actor, agentId, route, ctx) {
      if (mode === 'off') return { kind: 'unrouted', reason: 'mode_off' };
      if (!hub.credentials) {
        if (mode === 'enforce') blocked('route_unavailable');
        return { kind: 'unrouted', reason: 'hub_without_scopes' };
      }
      const result = await hub.credentials.route(
        actor.runtimeKey,
        {
          ...routeBody(agentId, route),
          reveal: true,
          purpose: { kind: ctx.purpose, daemonInstanceId, ...(ctx.runId ? { runId: ctx.runId } : {}), agentId },
        },
        timeoutMs,
      );
      if (result.status === 404) {
        if (mode === 'enforce') blocked('route_unavailable');
        return { kind: 'unrouted', reason: 'hub_without_scopes' };
      }
      if (isHubUnavailable(result) || (result.status !== 200 && result.status !== 401 && result.status !== 403)) {
        if (policy === 'strict') throw new RunCredentialError('HUB_UNAVAILABLE', 'hub unavailable while resolving the credential route', []);
        return { kind: 'unrouted', reason: 'hub_unavailable' };
      }
      if (result.status === 401 || result.status === 403) {
        if (policy === 'strict') throw new RunCredentialError('RUNTIME_KEY_REJECTED', 'hub rejected the run actor runtime key while resolving the credential route', []);
        return { kind: 'unrouted', reason: 'hub_rejected' };
      }
      const parsed = parseRouteBody((result as { body: unknown }).body, agentId);
      if (!parsed.route.ok) {
        if (parsed.route.reason === 'no_binding' && mode === 'prefer') return { kind: 'unrouted', reason: 'no_binding' };
        blocked(parsed.route.reason);
      }
      if (!parsed.secret || !parsed.credential) blocked('credential_missing');
      return {
        kind: 'routed',
        layer: parsed.route.layer,
        scope: parsed.route.scope,
        bindingId: parsed.route.bindingId,
        credential: parsed.credential,
        modelMapping: parsed.route.modelMapping,
        secret: parsed.secret,
      };
    },
    async preview(key, agentId, route) {
      if (!hub.credentials) return { result: { status: 404, body: null }, route: null };
      const result = await hub.credentials.route(key, routeBody(agentId, route), timeoutMs);
      if (result.status !== 200) return { result, route: null };
      return { result, route: parseRouteBody((result as { body: unknown }).body, agentId).route };
    },
  };
}
