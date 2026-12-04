import { createHash, randomBytes } from 'node:crypto';
import type { Express, Request, Response } from 'express';
import {
  AUTH_DEVICE_PATH, AUTH_DEVICE_TOKEN_PATH, parseNativeHubCapabilities,
  type AuthDeviceStartResponse, type ApiErrorCode,
} from '@open-design/contracts';
import { sendApiError } from '../http/api-errors.js';
import { COOKIE_SUFFIX, SESSION_COOKIE } from '../auth/cookies.js';
import { hubUserFromMeBody } from '../auth/resolve-principal.js';
import type { RegisterAuthRoutesDeps } from './auth.js';

type Pending = { deviceCode: string; expiresAt: number; interval: number; nextPollAt: number; polling: boolean };
const ID = /^[A-Za-z0-9_-]{43}$/;
const LIMIT = 128;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value); }
function safeUri(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 4096) return false;
  try { const u = new URL(value); return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password; } catch { return false; }
}

/** GitLab device authorization yields the same encrypted daemon session as browser login. */
export function registerDeviceLoginRoutes(app: Express, deps: RegisterAuthRoutesDeps): void {
  const now = deps.now ?? Date.now;
  const pending = new Map<string, Pending>();
  const fail = (res: Response, status: number, code: ApiErrorCode, message: string) => sendApiError(res, status, code, message);
  const context = (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (!deps.multiUser) { fail(res, 404, 'NOT_AVAILABLE_IN_LOCAL_MODE', 'device sign-in is not needed on a single-user daemon'); return null; }
    const sessions = deps.sessions();
    if (!deps.hub?.deviceStart || !deps.hub.devicePoll || !deps.publicOrigin || !sessions) {
      fail(res, 503, 'HUB_UNAVAILABLE', 'device sign-in is unavailable'); return null;
    }
    if (req.get('origin') !== deps.publicOrigin) { fail(res, 403, 'CSRF_ORIGIN_MISMATCH', 'cross-origin device sign-in rejected'); return null; }
    // A supplied credential must never become the other half of a newly
    // authorized pair. The only identity input is GitLab's completed flow.
    if (req.get('authorization')) { fail(res, 400, 'VALIDATION_FAILED', 'device sign-in does not accept a bearer credential'); return null; }
    return { hub: deps.hub, sessions, origin: deps.publicOrigin };
  };
  app.post(AUTH_DEVICE_PATH, async (req, res) => {
    const ctx = context(req, res); if (!ctx) return;
    if (!object(req.body) || Object.keys(req.body).length !== 0) return fail(res, 400, 'VALIDATION_FAILED', 'device sign-in accepts an empty body');
    for (const [id, entry] of pending) if (entry.expiresAt <= now()) pending.delete(id);
    if (pending.size >= LIMIT) return fail(res, 429, 'RATE_LIMITED', 'too many pending device sign-ins');
    const capability = await ctx.hub.capabilities?.();
    const native = capability?.status === 200 && 'body' in capability ? parseNativeHubCapabilities(capability.body) : null;
    if (!native?.authentication.gitlab || !native.capabilities.includes('gitlab-authority-v1')) return fail(res, 503, 'HUB_UNAVAILABLE', 'the native Hub does not offer GitLab device authorization');
    const result = await ctx.hub.deviceStart!();
    const b = result.status === 200 && 'body' in result && object(result.body) ? result.body : null;
    if (!b || typeof b.deviceCode !== 'string' || !ID.test(b.deviceCode)
      || typeof b.userCode !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(b.userCode)
      || !safeUri(b.verificationUri) || (b.verificationUriComplete != null && !safeUri(b.verificationUriComplete))
      || !Number.isSafeInteger(b.interval) || Number(b.interval) < 1 || Number(b.interval) > 60
      || !Number.isSafeInteger(b.expiresIn) || Number(b.expiresIn) < 1) return fail(res, 503, 'HUB_UNAVAILABLE', 'the Hub returned an unusable device authorization');
    const loginId = randomBytes(32).toString('base64url');
    const interval = Number(b.interval), expiresIn = Math.min(Number(b.expiresIn), 600);
    if (pending.size >= LIMIT) return fail(res, 429, 'RATE_LIMITED', 'too many pending device sign-ins');
    // The CLI never receives the Hub's code. Only this daemon can exchange it.
    pending.set(hash(loginId), { deviceCode: b.deviceCode, interval, expiresAt: now() + expiresIn * 1000, nextPollAt: now(), polling: false });
    const body: AuthDeviceStartResponse = { loginId, userCode: b.userCode, verificationUri: b.verificationUri,
      verificationUriComplete: b.verificationUriComplete == null ? null : b.verificationUriComplete as string, interval, expiresIn };
    res.json(body);
  });
  app.post(AUTH_DEVICE_TOKEN_PATH, async (req, res) => {
    const ctx = context(req, res); if (!ctx) return;
    if (!object(req.body) || Object.keys(req.body).length !== 1 || typeof req.body.loginId !== 'string' || !ID.test(req.body.loginId)) return fail(res, 400, 'VALIDATION_FAILED', 'device polling accepts only an opaque login id');
    const id = hash(req.body.loginId), entry = pending.get(id);
    if (!entry || entry.expiresAt <= now()) { pending.delete(id); return fail(res, 410, 'AUTH_LOGIN_EXPIRED', 'device sign-in expired; start again'); }
    if (entry.polling || entry.nextPollAt > now()) return res.status(202).json({ status: 'pending', interval: entry.interval });
    entry.polling = true; entry.nextPollAt = now() + entry.interval * 1000;
    let result;
    try { result = await ctx.hub.devicePoll!(entry.deviceCode); }
    finally { entry.polling = false; }
    const b = 'body' in result && object(result.body) ? result.body : null;
    if (b?.error === 'authorization_pending' || b?.error === 'slow_down') {
      if (b.error === 'slow_down') { entry.interval = Math.min(entry.interval + 5, 60); entry.nextPollAt = now() + entry.interval * 1000; }
      return res.status(202).json({ status: 'pending', interval: entry.interval });
    }
    if (result.status === 0 || result.status >= 500) return fail(res, 503, 'HUB_UNAVAILABLE', 'device identity provider unavailable');
    pending.delete(id);
    if (result.status !== 200 || !b) return fail(res, 410, 'AUTH_LOGIN_EXPIRED', 'device sign-in was denied or expired; start again');
    const controlKey = typeof b.controlKey === 'string' && /^odc_[A-Za-z0-9_-]{20,128}$/.test(b.controlKey) ? b.controlKey : null;
    const runtimeKey = typeof b.runtimeKey === 'string' && /^odr_[A-Za-z0-9_-]{20,128}$/.test(b.runtimeKey) ? b.runtimeKey : null;
    const revoke = async () => { await Promise.allSettled([...(controlKey ? [ctx.hub.revoke(controlKey)] : []), ...(runtimeKey ? [ctx.hub.revoke(runtimeKey)] : [])]); };
    const claimed = hubUserFromMeBody({ user: b.user });
    const me = controlKey ? await ctx.hub.me(controlKey) : null;
    const user = me?.status === 200 && 'body' in me ? hubUserFromMeBody(me.body) : null;
    if (!controlKey || !runtimeKey || !claimed || !user || claimed.id !== user.id || entry.expiresAt <= now() || res.destroyed) {
      await revoke(); return fail(res, 503, 'HUB_UNAVAILABLE', 'the Hub returned an unusable device identity');
    }
    let created;
    try { created = ctx.sessions.create({ hubUserId: user.id, controlKey, runtimeKey, user }); }
    catch { await revoke(); return fail(res, 500, 'SESSION_PERSISTENCE_FAILED', 'could not persist the daemon session; sign in again'); }
    res.on('close', () => {
      if (!res.writableFinished) { ctx.sessions.revoke(created.id, 'logout'); void revoke(); }
    });
    try { deps.onLoginPrewarm?.(user.id); } catch { /* optional warmup */ }
    res.json({ status: 'complete', session: { schemaVersion: 1, daemonOrigin: ctx.origin, cookieValue: created.cookieValue, ...(COOKIE_SUFFIX ? { cookieName: SESSION_COOKIE } : {}) } });
  });
}
