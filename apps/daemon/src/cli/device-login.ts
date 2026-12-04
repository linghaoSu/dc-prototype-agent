import {
  AUTH_DEVICE_PATH, AUTH_DEVICE_TOKEN_PATH,
  type AuthDeviceStartResponse, type AuthDevicePollResponse, type DaemonCliSessionDocument,
} from '@open-design/contracts';
import { CliAuthError, cliSessionCookieName, resolveCliSessionCookie } from '../cli-auth.js';
import { prepareCliSessionDestination, writeCliSessionFile } from './session-file.js';

export async function loginWithDevice(base: string, file: string, showAuthorization: (authorization: Pick<AuthDeviceStartResponse, 'userCode' | 'verificationUri' | 'verificationUriComplete'>) => void): Promise<string> {
  const origin = new URL(base).origin;
  const path = prepareCliSessionDestination(file, origin);
  const api = async (route: string, body: unknown) => {
    const response = await fetch(`${origin}${route}`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000),
      headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (!response.ok) throw new CliAuthError(response.status === 410 ? 'device sign-in was denied or expired; start again' : 'device sign-in could not complete', 1);
    return response.json() as Promise<unknown>;
  };
  const start = await api(AUTH_DEVICE_PATH, {}) as AuthDeviceStartResponse;
  if (!start || !/^[A-Za-z0-9_-]{43}$/.test(start.loginId) || !Number.isSafeInteger(start.interval) || start.interval < 1
    || !Number.isSafeInteger(start.expiresIn) || start.expiresIn < 1 || start.expiresIn > 600) throw new CliAuthError('invalid daemon device authorization', 1);
  showAuthorization(start);
  const expiresAt = Date.now() + start.expiresIn * 1000;
  while (Date.now() < expiresAt) {
    const result = await api(AUTH_DEVICE_TOKEN_PATH, { loginId: start.loginId }) as AuthDevicePollResponse;
    if (result.status === 'complete') {
      // Reuse the session parser so malformed authority never reaches disk.
      const session = resolveCliSessionCookie({ OD_SESSION_COOKIE_FILE: 'response' }, () => JSON.stringify(result.session));
      if (!session || session.daemonOrigin !== origin) throw new CliAuthError('invalid daemon session result', 1);
      try { writeCliSessionFile(path, session); }
      catch (error) { await revokeUnstoredSession(origin, session); throw error; }
      return path;
    }
    if (result.status !== 'pending' || !Number.isSafeInteger(result.interval) || result.interval < 1 || result.interval > 60) throw new CliAuthError('invalid daemon device progress', 1);
    await new Promise<void>(resolve => setTimeout(resolve, Math.min(result.interval * 1000, expiresAt - Date.now())));
  }
  throw new CliAuthError('device sign-in expired; start again', 1);
}

async function revokeUnstoredSession(origin: string, session: DaemonCliSessionDocument): Promise<void> {
  try {
    await fetch(`${origin}/api/auth/logout`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000),
      headers: { origin, 'content-type': 'application/json', cookie: `${cliSessionCookieName(session)}=${session.cookieValue}` }, body: '{}' });
  } catch { /* retain the original persistence failure without exposing the cookie */ }
}
