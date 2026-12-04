import { createHash } from 'node:crypto';

export interface NativeHubUser {
  id: string;
  email: string;
  name?: string;
  image?: string | null;
}

/** Authenticated native Hub session used by collaboration and resource APIs. */
export interface NativeHubControlApiContext {
  apiUrl: string;
  controlKey: string;
  user: NativeHubUser | null;
}

const expiredControlKeys = new Set<string>();

function keyDigest(controlKey: string): string {
  return createHash('sha256').update(controlKey).digest('hex').slice(0, 20);
}

function nativeHubApiOrigin(apiUrl: string): string | null {
  try {
    const url = new URL(apiUrl);
    if (!['https:', 'http:'].includes(url.protocol)
      || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
    return url.origin;
  } catch {
    return null;
  }
}

export function readNativeHubControlApiContext(
  env: NodeJS.ProcessEnv = process.env,
  configuredEnv: Record<string, string> = {},
): NativeHubControlApiContext | null {
  const merged = { ...env, ...configuredEnv };
  const apiUrl = nativeHubApiOrigin(merged.OD_HUB_URL?.trim() ?? '');
  const controlKey = merged.OD_HUB_CONTROL_KEY?.trim() ?? '';
  if (!apiUrl || !controlKey || expiredControlKeys.has(keyDigest(controlKey))) return null;
  return { apiUrl, controlKey, user: null };
}

/** Public metadata uses an explicitly configured native origin and no identity. */
export function readNativeHubPublicApiContext(
  env: NodeJS.ProcessEnv = process.env,
  configuredEnv: Record<string, string> = {},
): { apiUrl: string } | null {
  const origin = nativeHubApiOrigin(({ ...env, ...configuredEnv }).OD_HUB_URL?.trim() ?? '');
  return origin ? { apiUrl: origin } : null;
}

/** Reject only the native key that received an unauthorized response. */
export function markNativeHubAuthorizationExpired(
  env: NodeJS.ProcessEnv = process.env,
  configuredEnv: Record<string, string> = {},
): void {
  const context = readNativeHubControlApiContext(env, configuredEnv);
  if (context) expiredControlKeys.add(keyDigest(context.controlKey));
}

/** Test/logout seam. A rotated native credential naturally has a new digest. */
export function clearNativeHubAuthorizationState(): void {
  expiredControlKeys.clear();
}
