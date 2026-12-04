/**
 * Principal model for the daemon's multi-user mode (F10c).
 *
 * A principal is the resolved identity of one HTTP request. Single-user
 * daemons never set `req.principal`; callers read `requestPrincipal(req)` and
 * get `LOCAL_IMPLICIT`. Multi-user daemons attach a `UserPrincipal` (hub user
 * via cookie session or bearer control key) or a `ServicePrincipal`
 * (OD_API_TOKEN / run-scoped tool token).
 *
 * Hub key material lives on the user principal as NON-ENUMERABLE, read-only
 * fields, and `toJSON` strips them, so a principal that ends up in a log line,
 * an SSE frame, or a JSON body cannot leak a key.
 *
 * This module imports only `node:crypto` and types.
 */
import { createHash } from 'node:crypto';
import type { WirePrincipal } from '@open-design/contracts';
import type { ToolTokenGrant } from '../tool-tokens.js';

export type HubUserSummary = {
  id: string;
  email: string;
  name?: string;
  image?: string | null;
  /** F14c: the hub `/me.gitlab` identity snapshot (id/username/url; never a token), when the hub has GitLab. */
  gitlab?: { id: number | null; username: string | null; url: string };
};

export type UserPrincipal = {
  kind: 'user';
  /** hub `GET /api/v1/me` → `user.id`. */
  hubUserId: string;
  /** hub `/me` and `LoginResult.user` shape, verbatim. */
  user: HubUserSummary;
  /** sha256hex(controlKey). F10d partitions brokers on this. */
  identityKey: string;
  source: { via: 'cookie'; sessionId: string } | { via: 'bearer' };
  /** OD_HUB_URL (origin only). */
  hubUrl: string;
  /** Decrypted per request. Non-enumerable, dropped by toJSON. */
  readonly controlKey: string;
  /** odr_ for cookie sessions; null for bare-bearer (CLI) principals. */
  readonly runtimeKey: string | null;
};

export type ServicePrincipal = {
  kind: 'service';
  via: 'api-token' | 'tool-token';
  runId?: string;
  projectId?: string;
  /**
   * F11c: the run actor a tool-token principal acts for (`run.actor` of the
   * granting run). Non-enumerable and omitted by `toWirePrincipal`. Deliberate
   * deviation from the F10c TODO ("return the actor's UserPrincipal"): a
   * UserPrincipal requires a `controlKey` (identityKey derives from it), which
   * a runtime-key-only actor does not hold. F13a reads `principal.actor` for
   * media reveals.
   */
  readonly actor?: RunActor | null;
};

export type LocalImplicitPrincipal = { kind: 'local-implicit' };
export type Principal = UserPrincipal | ServicePrincipal | LocalImplicitPrincipal;

export const LOCAL_IMPLICIT: LocalImplicitPrincipal = Object.freeze({ kind: 'local-implicit' });

/**
 * The identity a physical Run acts as (F11c). Sealed by `sealRunActor`: the
 * runtime key is non-enumerable, read-only, and dropped by `JSON.stringify`, so
 * an actor that lands on a run record, an SSE frame, or a log line cannot leak
 * the key. `origin` records whether the actor came from a request principal or
 * a request principal or an explicit local runtime actor.
 */
export type RunActor = {
  hubUserId: string;
  hubUrl: string;
  username: string;
  origin: 'principal' | 'local-implicit';
  /** F13e: enumerable, non-secret display identity for version-history authorship. */
  displayName?: string;
  email?: string;
  /** F14c: numeric GitLab id + username from the hub's `/me.gitlab` (enumerable, non-secret); absent for dev-seed accounts. */
  gitlab?: { id: number; username: string };
  /** Non-enumerable, frozen, dropped by JSON.stringify. */
  readonly runtimeKey: string;
};

export function sealRunActor(input: {
  hubUserId: string;
  hubUrl: string;
  username: string;
  origin: RunActor['origin'];
  runtimeKey: string;
  displayName?: string;
  email?: string;
  gitlab?: { id: number; username: string } | null;
}): RunActor {
  const actor: Record<string, unknown> = {
    hubUserId: input.hubUserId,
    hubUrl: input.hubUrl,
    username: input.username,
    origin: input.origin,
  };
  if (typeof input.displayName === 'string' && input.displayName) actor.displayName = input.displayName;
  if (typeof input.email === 'string' && input.email) actor.email = input.email;
  if (input.gitlab && Number.isSafeInteger(input.gitlab.id) && typeof input.gitlab.username === 'string' && input.gitlab.username) {
    actor.gitlab = Object.freeze({ id: input.gitlab.id, username: input.gitlab.username });
  }
  Object.defineProperty(actor, 'runtimeKey', { value: input.runtimeKey, enumerable: false, writable: false });
  Object.defineProperty(actor, 'toJSON', {
    value: () => ({ hubUserId: input.hubUserId, username: input.username, origin: input.origin }),
    enumerable: false,
  });
  return Object.freeze(actor) as unknown as RunActor;
}

export function identityKeyForControlKey(controlKey: string): string {
  return createHash('sha256').update(controlKey, 'utf8').digest('hex');
}

/** Builds a UserPrincipal whose key fields are non-enumerable and stripped by JSON.stringify. */
export function createUserPrincipal(
  input: Omit<UserPrincipal, 'identityKey' | 'controlKey' | 'runtimeKey'> & {
    controlKey: string;
    runtimeKey: string | null;
  },
): UserPrincipal {
  const p = {
    kind: 'user' as const,
    hubUserId: input.hubUserId,
    user: input.user,
    identityKey: identityKeyForControlKey(input.controlKey),
    source: input.source,
    hubUrl: input.hubUrl,
  };
  Object.defineProperty(p, 'controlKey', { value: input.controlKey, enumerable: false, writable: false });
  Object.defineProperty(p, 'runtimeKey', { value: input.runtimeKey, enumerable: false, writable: false });
  Object.defineProperty(p, 'toJSON', {
    value: () => toWirePrincipal(p as unknown as UserPrincipal),
    enumerable: false,
  });
  return Object.freeze(p) as unknown as UserPrincipal;
}

/** `req.principal ?? LOCAL_IMPLICIT` — single-user never sets req.principal. */
export function requestPrincipal(req: { principal?: Principal }): Principal {
  return req.principal ?? LOCAL_IMPLICIT;
}

/**
 * F11c seam. null for service/local-implicit and for bearer users (no runtime
 * key). Native Hub identity never carries a model-provider endpoint.
 */
export function actorFromPrincipal(p: Principal): RunActor | null {
  if (p.kind !== 'user' || p.runtimeKey === null) return null;
  return sealRunActor({
    hubUserId: p.hubUserId,
    runtimeKey: p.runtimeKey,
    hubUrl: p.hubUrl,
    username: p.user.email ?? p.user.id,
    origin: 'principal',
    ...(p.user.name ? { displayName: p.user.name } : {}),
    ...(p.user.email ? { email: p.user.email } : {}),
    ...(p.user.gitlab && typeof p.user.gitlab.id === 'number' && p.user.gitlab.username
      ? { gitlab: { id: p.user.gitlab.id, username: p.user.gitlab.username } }
      : {}),
  });
}

/**
 * F14c §5.2 #36/#37 — the actor a PROJECT-DIR resolution acts for. Same as
 * `actorFromPrincipal` for users; additionally a tool-token service principal
 * (an agent child calling back with OD_TOOL_TOKEN) resolves to the granting
 * run's pinned actor, so `od media …` / `od project export` from inside a run
 * on a GitLab-backed project reach the same per-user clone the run uses.
 * `api-token` and `local-implicit` stay null.
 */
export function projectActorFromPrincipal(
  p: Principal,
): RunActor | null {
  const direct = actorFromPrincipal(p);
  if (direct) return direct;
  if (p.kind === 'service' && p.via === 'tool-token') return p.actor ?? null;
  return null;
}

/** F10d seam: broker Map key. Non-user principals share the existing singleton. */
export function identityKeyOf(p: Principal): string {
  return p.kind === 'user' ? p.identityKey : '__singleton__';
}

export function toWirePrincipal(p: Principal): WirePrincipal {
  switch (p.kind) {
    case 'user':
      return { kind: 'user', hubUserId: p.hubUserId, user: p.user, via: p.source.via };
    case 'service':
      return { kind: 'service', via: p.via };
    case 'local-implicit':
      return { kind: 'local-implicit' };
  }
}

export function principalForToolGrant(
  grant: ToolTokenGrant,
  runActorForRun: (runId: string) => RunActor | null,
): Principal {
  // F11c: the tool child acts for the granting run's actor. The actor rides as
  // a non-enumerable field so `toWirePrincipal` / JSON never carry it.
  const principal: ServicePrincipal = { kind: 'service', via: 'tool-token', runId: grant.runId, projectId: grant.projectId };
  Object.defineProperty(principal, 'actor', { value: runActorForRun(grant.runId), enumerable: false, writable: false });
  return principal;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      principal?: Principal;
      toolGrant?: ToolTokenGrant;
    }
  }
}
