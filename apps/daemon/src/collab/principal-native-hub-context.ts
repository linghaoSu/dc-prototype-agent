/**
 * Per-principal native Hub sessions (F10d §3).
 *
 * In multi-user mode the daemon has no hub identity of its own; every hub call
 * must be made with the key the request presented. These helpers turn a
 * `UserPrincipal` into the native Hub session shape consumed by collaboration
 * integrations.
 *
 * This module imports only principal types and the native Hub session reader.
 * It must never log: returned contexts carry the raw control key.
 */
import {
  readNativeHubControlApiContext,
  type NativeHubControlApiContext,
} from '../integrations/native-hub-context.js';
import type { Principal, UserPrincipal } from '../auth/principal.js';

export class PrincipalRequiredError extends Error {
  readonly code = 'PRINCIPAL_REQUIRED' as const;
  readonly status = 401 as const;
  constructor(message = 'a signed-in user principal is required') {
    super(message);
    this.name = 'PrincipalRequiredError';
  }
}

/** Env keys that name a daemon-level hub identity. Never inherited by a user. */
export const DAEMON_IDENTITY_ENV_KEYS = [
  'OD_HUB_CONTROL_KEY',
  'OD_HUB_URL',
] as const;

export function nativeHubContextFor(p: UserPrincipal): NativeHubControlApiContext {
  return {
    apiUrl: p.hubUrl,
    controlKey: p.controlKey,
    user: {
      id: p.hubUserId,
      email: p.user.email,
      ...(p.user.name !== undefined ? { name: p.user.name } : {}),
      image: p.user.image ?? null,
    },
  };
}

export function nativeHubContextForOrNull(
  p: Principal,
  fallback?: () => NativeHubControlApiContext | null,
): NativeHubControlApiContext | null {
  if (p.kind === 'user') return nativeHubContextFor(p);
  return fallback?.() ?? null;
}

export function requireNativeHubContext(
  p: Principal,
  fallback?: () => NativeHubControlApiContext | null,
): NativeHubControlApiContext {
  const context = nativeHubContextForOrNull(p, fallback);
  if (!context) throw new PrincipalRequiredError();
  return context;
}

/**
 * A native Hub session reader bound to one principal.
 * - user → the principal's own session, ignoring env/config entirely;
 * - single-user non-user → the daemon's file/env session (today's reader);
 * - multi-user non-user → always null (the daemon has no identity).
 */
export function nativeHubSessionReaderFor(
  p: Principal,
  opts: { multiUser: boolean },
): typeof readNativeHubControlApiContext {
  if (p.kind === 'user') return () => nativeHubContextFor(p);
  if (!opts.multiUser) return readNativeHubControlApiContext;
  return () => null;
}

export function stripDaemonIdentityKeys(
  base: Record<string, string>,
): Record<string, string> {
  const stripped: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if ((DAEMON_IDENTITY_ENV_KEYS as readonly string[]).includes(key)) continue;
    stripped[key] = value;
  }
  return stripped;
}
