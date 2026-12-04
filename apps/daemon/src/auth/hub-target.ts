/**
 * F12a §3.3 — `hubTargetFor(req)`: the ONE closure that decides which hub and
 * which control key a `/api/user/*` request acts as (I5), and what a hub 401
 * does to the credential that produced it (I7).
 *
 *   multi-user  → the request's UserPrincipal (bearer or cookie); service and
 *                 local-implicit principals get `USER_PRINCIPAL_REQUIRED`.
 *   local       → the explicitly configured native Hub control key; absent or
 *                 marked expired →
 *                 `HUB_LOGIN_REQUIRED`. Hub clients are memoised per origin.
 *
 * `server.ts` builds exactly one resolver through `createHubTargetResolver`
 * and passes it to `registerUserSettingsRoutes`; routes never inspect
 * `multiUser` beyond what the outcome carries.
 */
import type { Request } from 'express';
import { createHash } from 'node:crypto';

import type { HubClient } from './hub-client.js';
import { requestPrincipal, type Principal } from './principal.js';
import type { PrincipalResolver } from './resolve-principal.js';
import type { SessionStore } from './session-store.js';
import {
  markNativeHubAuthorizationExpired,
  type readNativeHubControlApiContext,
} from '../integrations/native-hub-context.js';

export type HubTarget = {
  hub: HubClient;
  controlKey: string;
  hubUserId: string;
  /** I7: the hub answered 401 for `controlKey`; kill the credential that produced it. */
  onUnauthorized: () => void;
  /** `DELETE /api/user/keys/:id` revoked the caller's own key. */
  onSelfRevoked: () => void;
};

export type HubTargetPrincipal = { via: 'cookie'; sessionId: string } | { via: 'bearer' } | { via: 'local' };

export type HubTargetOutcome =
  | { ok: true; target: HubTarget; principal: HubTargetPrincipal }
  | { ok: false; status: 403 | 404; code: 'USER_PRINCIPAL_REQUIRED' | 'HUB_LOGIN_REQUIRED'; message: string };

/** Stable local cache identity for an explicitly configured native Hub account. */
export function implicitHubUserId(ctx: { user?: { id: string } | null; controlKey: string }): string {
  return ctx.user?.id ?? `native:${createHash('sha256').update(ctx.controlKey).digest('hex').slice(0, 16)}`;
}

export const USER_PRINCIPAL_REQUIRED_MESSAGE =
  'per-user settings need a signed-in user; OD_API_TOKEN and tool tokens have no account';
export const HUB_LOGIN_REQUIRED_MESSAGE =
  'this daemon is not connected to a native Hub; configure OD_HUB_URL and sign in, or point OD_CONTROL_KEY at a multi-user daemon';

export type CreateHubTargetResolverDeps = {
  multiUser: boolean;
  /** Multi-user only: the daemon's single hub (`principalAuth.hub`). */
  multiUserHub: HubClient | null;
  resolver: () => PrincipalResolver | null;
  sessions: () => SessionStore | null;
  /** Local only: native Hub configuration merged over `process.env`. */
  configuredNativeHubEnv: () => Record<string, string>;
  /**
   * Local only: the machine owner's native Hub control-key reader,
   * injected by reference so the F10d "daemon identity readers" guard keeps a
   * single sanctioned call site. Never consulted in multi-user mode.
   */
  readControlContext: typeof readNativeHubControlApiContext;
  env?: NodeJS.ProcessEnv;
  createHubClient: (hubUrl: string) => HubClient;
};

export function createHubTargetResolver(deps: CreateHubTargetResolverDeps): (req: Request) => HubTargetOutcome {
  const env = deps.env ?? process.env;
  const hubClientsByOrigin = new Map<string, HubClient>();

  return (req) => {
    if (deps.multiUser) {
      const principal = requestPrincipal(req as { principal?: Principal });
      if (principal.kind !== 'user') {
        return { ok: false, status: 403, code: 'USER_PRINCIPAL_REQUIRED', message: USER_PRINCIPAL_REQUIRED_MESSAGE };
      }
      const hub = deps.multiUserHub;
      if (!hub) throw new Error('multi-user hub client not ready');
      const source = principal.source;
      const kill = (reason: 'hub_401' | 'logout') => {
        const resolver = deps.resolver();
        if (source.via === 'bearer') {
          resolver?.invalidateBearer(principal.controlKey);
          return;
        }
        deps.sessions()?.revoke(source.sessionId, reason);
        resolver?.invalidateSession(source.sessionId);
      };
      return {
        ok: true,
        principal: source,
        target: {
          hub,
          controlKey: principal.controlKey,
          hubUserId: principal.hubUserId,
          onUnauthorized: () => kill('hub_401'),
          onSelfRevoked: () => kill('logout'),
        },
      };
    }

    const configured = deps.configuredNativeHubEnv();
    const ctx = deps.readControlContext(env, configured);
    if (!ctx) return { ok: false, status: 404, code: 'HUB_LOGIN_REQUIRED', message: HUB_LOGIN_REQUIRED_MESSAGE };
    const origin = new URL(ctx.apiUrl).origin;
    let hub = hubClientsByOrigin.get(origin);
    if (!hub) {
      hub = deps.createHubClient(ctx.apiUrl);
      hubClientsByOrigin.set(origin, hub);
    }
    // `markNativeHubAuthorizationExpired` identifies the key by re-reading
    // the same env + configured env; passing the same inputs marks exactly the
    // control key `ctx` was read from.
    const expire = () => { markNativeHubAuthorizationExpired(env, configured); };
    return {
      ok: true,
      principal: { via: 'local' },
      target: {
        hub,
        controlKey: ctx.controlKey,
        hubUserId: implicitHubUserId(ctx),
        onUnauthorized: expire,
        onSelfRevoked: expire,
      },
    };
  };
}
