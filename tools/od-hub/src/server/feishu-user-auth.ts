import { randomBytes } from 'node:crypto';
import { FEISHU_WORKBENCH_EXTENSION_SCOPES, type FeishuAuthorizationExtension } from '@open-design/contracts';

import type { FeishuConfig } from './config.js';
import { createFeishuHttp, FeishuApiError, FeishuUnavailableError, parseFeishuIdentity, parseFeishuTokenSet, type FeishuHttp, type FeishuIdentity, type FeishuTokenSet } from './feishu-client.js';
import type { FeishuLinkRow, FeishuLinkStore, FeishuTenantBrand, FeishuUserAuthReason } from './feishu-link-store.js';
import { defaultSchedule, type Schedule } from './feishu-onboard.js';
import type { AuditInput } from './store.js';
import { TokenCipherError, type TokenCipher } from './token-cipher.js';

/**
 * User authorization on top of a QR link (specs/current/feishu-requirements.md §2).
 *
 * The QR link gives the user a personal agent app; reading and writing the
 * user's documents needs a USER token, obtained by a second device flow with
 * that app's own credential (the official CLI does the same; research §J):
 *
 *   POST {accounts}/oauth/v1/device_authorization   Basic client_id:secret, scope
 *     → device_code, verification_uri_complete, expires_in, interval
 *   POST {open}/open-apis/authen/v2/oauth/token      grant_type=device_code
 *     → authorization_pending | slow_down | expired_token | access_denied | tokens
 *   refresh: same endpoint, grant_type=refresh_token (rotates)
 *
 * Tokens are sealed on arrival and opened only inside `FeishuUserTokens`.
 * Nothing here logs a token, secret or device code.
 */

/** One request, minimal but covering steps 1–5 (spec §2 table). */
export const FEISHU_DOC_USER_SCOPES: readonly string[] = Object.freeze([
  'offline_access',
  'docx:document:readonly',
  'docx:document:write_only',
  'wiki:node:create',
  'wiki:node:read',
  'wiki:node:retrieve',
  'wiki:node:copy',
  'wiki:space:read',
  'wiki:space:retrieve',
  'docs:document.comment:read',
  'docs:document.comment:create',
  'docs:document.comment:update',
  'drive:drive.metadata:readonly',
  'search:docs:read',
  'sheets:spreadsheet:read',
  'sheets:spreadsheet.meta:read',
  'base:app:read',
  'base:table:read',
  'base:record:retrieve',
  'base:field:read',
  'base:view:read',
]);

/** A token this close to expiry is refreshed before use. */
export const FEISHU_USER_REFRESH_SKEW_MS = 5 * 60_000;
export const AUTHORIZE_MAX_LIFETIME_MS = 10 * 60_000;
export const AUTHORIZE_STARTS_PER_WINDOW = 10;
export const AUTHORIZE_START_WINDOW_MS = 10 * 60_000;
const SLOW_DOWN_STEP_MS = 5_000;
const MAX_INTERVAL_MS = 60_000;
const TIMEOUT_MS = 10_000;

/** Codes the token docs list as permanent refusals of a refresh. */
const PERMANENT_REFRESH_CODES = new Set([20026, 20037, 20064, 20073, 20074, 20024, 20010, 20008, 20066]);
const TRANSIENT_CODES = new Set([20050, 20072]);

export interface FeishuHosts {
  accountsUrl: string;
  openUrl: string;
}

export function feishuHostsFor(config: FeishuConfig, brand: FeishuTenantBrand): FeishuHosts {
  return brand === 'lark' ? { accountsUrl: config.larkAccountsUrl, openUrl: config.larkOpenUrl } : { accountsUrl: config.accountsUrl, openUrl: config.openUrl };
}

export interface FeishuAppCredential {
  appId: string;
  appSecret: string;
}

export interface DeviceAuthorization {
  deviceCode: string;
  verificationUriComplete: string;
  expiresInSec: number;
  intervalSec: number;
}

export type DeviceTokenPoll =
  | { kind: 'token'; tokens: FeishuTokenSet }
  | { kind: 'pending' }
  | { kind: 'slow_down' }
  | { kind: 'expired' }
  | { kind: 'denied' }
  | { kind: 'error'; error: string };

/** Authorization pages a QR code may carry: https on a Feishu or Lark host, nothing else. */
export function isFeishuAuthorizeUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && (/(^|\.)feishu\.cn$/.test(url.hostname) || /(^|\.)larksuite\.com$/.test(url.hostname));
  } catch {
    return false;
  }
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export class FeishuUserAuthClient {
  private readonly http: FeishuHttp;

  constructor(http: FeishuHttp | undefined, httpsProxy: string | null, proxyToken: string | null) {
    this.http = http ?? createFeishuHttp(httpsProxy, proxyToken);
  }

  private async send(url: string, init: { method: 'POST' | 'GET'; headers: Record<string, string>; body?: string }) {
    try {
      return await this.http(url, { ...init, headers: { accept: 'application/json', ...init.headers }, timeoutMs: TIMEOUT_MS });
    } catch (error) {
      if (error instanceof FeishuUnavailableError) throw error;
      throw new FeishuUnavailableError(error instanceof Error ? error.name : 'network');
    }
  }

  private basic(app: FeishuAppCredential): string {
    return `Basic ${Buffer.from(`${app.appId}:${app.appSecret}`, 'utf8').toString('base64')}`;
  }

  async deviceAuthorization(hosts: FeishuHosts, app: FeishuAppCredential, scope: string): Promise<DeviceAuthorization> {
    const response = await this.send(new URL('/oauth/v1/device_authorization', hosts.accountsUrl).toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: this.basic(app) },
      body: new URLSearchParams({ client_id: app.appId, scope }).toString(),
    });
    if (response.status >= 500) throw new FeishuUnavailableError(`http ${response.status}`);
    const body = asRecord(response.body);
    const deviceCode = str(body?.device_code);
    const uri = str(body?.verification_uri_complete) ?? str(body?.verification_uri);
    if (!deviceCode || !uri) {
      const code = typeof body?.code === 'number' ? body.code : null;
      throw new FeishuApiError(response.status, code, true);
    }
    if (!isFeishuAuthorizeUrl(uri)) throw new FeishuUnavailableError('device authorization returned an unexpected URL');
    return { deviceCode, verificationUriComplete: uri, expiresInSec: positiveInt(body?.expires_in ?? body?.expire_in, 600), intervalSec: positiveInt(body?.interval, 5) };
  }

  async pollToken(hosts: FeishuHosts, app: FeishuAppCredential, deviceCode: string): Promise<DeviceTokenPoll> {
    const response = await this.send(new URL('/open-apis/authen/v2/oauth/token', hosts.openUrl).toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: deviceCode, client_id: app.appId, client_secret: app.appSecret }),
    });
    if (response.status >= 500) throw new FeishuUnavailableError(`http ${response.status}`);
    const body = asRecord(response.body);
    if (str(body?.access_token)) return { kind: 'token', tokens: parseFeishuTokenSet(response) };
    const error = str(body?.error);
    switch (error) {
      case null:
      case 'authorization_pending':
        return { kind: 'pending' };
      case 'slow_down':
        return { kind: 'slow_down' };
      case 'expired_token':
      case 'invalid_grant':
        return { kind: 'expired' };
      case 'access_denied':
        return { kind: 'denied' };
      default:
        return { kind: 'error', error };
    }
  }

  /** @throws FeishuApiError (permanent or not), FeishuUnavailableError */
  async refresh(hosts: FeishuHosts, app: FeishuAppCredential, refreshToken: string): Promise<FeishuTokenSet> {
    const response = await this.send(new URL('/open-apis/authen/v2/oauth/token', hosts.openUrl).toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ grant_type: 'refresh_token', client_id: app.appId, client_secret: app.appSecret, refresh_token: refreshToken }),
    });
    const body = asRecord(response.body);
    const code = typeof body?.code === 'number' ? body.code : null;
    if (response.status >= 500 || (code !== null && TRANSIENT_CODES.has(code))) throw new FeishuApiError(response.status, code, false);
    if (!str(body?.access_token)) {
      // Permanent only for the documented refusal codes (or the OAuth `invalid_grant`).
      // 429 and a 4xx without a known code are transient: the refresh token
      // may still be good, and marking it dead would force a needless scan.
      const permanent = response.status !== 429 && ((code !== null && PERMANENT_REFRESH_CODES.has(code)) || str(body?.error) === 'invalid_grant');
      throw new FeishuApiError(response.status, code, permanent);
    }
    return parseFeishuTokenSet(response);
  }

  async userInfo(hosts: FeishuHosts, accessToken: string): Promise<FeishuIdentity> {
    const response = await this.send(new URL('/open-apis/authen/v1/user_info', hosts.openUrl).toString(), {
      method: 'GET',
      headers: { authorization: `Bearer ${accessToken}` },
    });
    return parseFeishuIdentity(response);
  }

  /**
   * Best effort (spec §2): `POST {accounts}/oauth/v1/revoke` — the official
   * CLI's `RevokeToken`; the form fields are assumed. Never throws.
   */
  async revoke(hosts: FeishuHosts, app: FeishuAppCredential, token: string, hint: 'refresh_token' | 'access_token'): Promise<boolean> {
    try {
      const response = await this.send(new URL('/oauth/v1/revoke', hosts.accountsUrl).toString(), {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: this.basic(app) },
        body: new URLSearchParams({ token, token_type_hint: hint, client_id: app.appId }).toString(),
      });
      return response.status >= 200 && response.status < 300;
    } catch {
      return false;
    }
  }
}

function tokenContext(userId: string, which: 'access' | 'refresh'): Buffer {
  return Buffer.from(`feishu-link\0${userId}\0${which}`, 'utf8');
}

function appSecretContext(userId: string): Buffer {
  return Buffer.from(`feishu-link\0${userId}\0app-secret`, 'utf8');
}

function plusSeconds(now: Date, seconds: number): string {
  return new Date(now.getTime() + seconds * 1000).toISOString();
}

export function splitScopes(scope: string | null | undefined): string[] {
  return [...new Set((scope ?? '').split(/\s+/).filter((s) => s.length > 0))];
}

export type FeishuUserTokenOutcome =
  | { kind: 'ok'; accessToken: string; openId: string; expiresAt: string; tenantBrand: FeishuTenantBrand }
  | { kind: 'not_linked' }
  | { kind: 'no_user_authorization' }
  | { kind: 'needs_reauth'; reason: FeishuUserAuthReason }
  | { kind: 'missing_scope'; missing: string[] }
  | { kind: 'unavailable' };

export type StoreUserAuthOutcome = 'ok' | 'linked_elsewhere' | 'wrong_person' | 'no_union_id' | 'not_app_link';

export interface FeishuUserTokensDeps {
  config: FeishuConfig;
  store: FeishuLinkStore;
  cipher: TokenCipher;
  client: FeishuUserAuthClient;
  appendAudit: (entry: AuditInput) => Promise<void>;
  now: () => Date;
  log: (line: string) => void;
}

/**
 * The user token of a QR link: store, open, refresh (one in flight per user
 * in this process + a revision CAS on the row), revoke. The only code that
 * decrypts a QR link's user token.
 */
export class FeishuUserTokens {
  private readonly inflight = new Map<string, Promise<FeishuUserTokenOutcome>>();
  /** Access tokens Feishu refused (per user): the next call refreshes instead of reusing them. */
  private readonly rejected = new Map<string, string>();

  constructor(private readonly deps: FeishuUserTokensDeps) {}

  /** What a status view shows; pure. */
  view(row: FeishuLinkRow): { status: 'none' | 'authorized' | 'needs_auth'; reason: FeishuUserAuthReason | null; scopes: string[]; missingScopes: string[]; authorizedAt: string | null } {
    const scopes = splitScopes(row.scope);
    const missingScopes = FEISHU_DOC_USER_SCOPES.filter((s) => !scopes.includes(s));
    if (!row.accessTokenEnc) return { status: 'none', reason: null, scopes: [], missingScopes: [...FEISHU_DOC_USER_SCOPES], authorizedAt: null };
    const reason = this.reason(row);
    return { status: reason ? 'needs_auth' : 'authorized', reason, scopes, missingScopes, authorizedAt: row.userAuthorizedAt };
  }

  private reason(row: FeishuLinkRow): FeishuUserAuthReason | null {
    if (row.userAuthReason) return row.userAuthReason;
    if (!this.deps.cipher.canDecrypt(row.keyId)) return 'key_unavailable';
    const nowMs = this.deps.now().getTime();
    const accessAlive = row.accessExpiresAt !== null && Date.parse(row.accessExpiresAt) > nowMs;
    const refreshAlive = row.refreshTokenEnc !== null && (row.refreshExpiresAt === null || Date.parse(row.refreshExpiresAt) > nowMs);
    return accessAlive || refreshAlive ? null : 'refresh_expired';
  }

  private openApp(row: FeishuLinkRow): FeishuAppCredential {
    return { appId: row.appId, appSecret: this.deps.cipher.decrypt(row.appSecretEnc!, row.keyId, appSecretContext(row.userId)) };
  }

  /** The QR link's app credential, or null (not a QR link / key gone). */
  appCredential(row: FeishuLinkRow): FeishuAppCredential | null {
    if (row.method !== 'qr_app' || !row.appSecretEnc) return null;
    try {
      return this.openApp(row);
    } catch (error) {
      if (error instanceof TokenCipherError) return null;
      throw error;
    }
  }

  /**
   * Store a fresh user authorization on `userId`'s QR row. The token must
   * belong to the person whose app it is (same `open_id`), and the person
   * (`union_id`) must not be linked to another hub user. A refused token is
   * revoked.
   */
  async store(userId: string, tokens: FeishuTokenSet, identity: FeishuIdentity): Promise<StoreUserAuthOutcome> {
    const row = await this.deps.store.getFeishuLink(userId);
    if (!row || row.method !== 'qr_app' || !row.appSecretEnc) return 'not_app_link';
    const app = this.openApp(row);
    const hosts = feishuHostsFor(this.deps.config, row.tenantBrand);
    const audit = { actorUserId: userId, workspaceId: null, ip: null, userAgent: null };
    const refuse = async (reason: 'wrong_person' | 'linked_elsewhere' | 'no_union_id', otherUserId: string | null): Promise<StoreUserAuthOutcome> => {
      await this.deps.client.revoke(hosts, app, tokens.refreshToken ?? tokens.accessToken, tokens.refreshToken ? 'refresh_token' : 'access_token');
      await this.deps.appendAudit({ ...audit, action: 'feishu_link_refused', target: userId, details: { method: 'qr_app', step: 'user_auth', reason, openId: identity.openId, unionId: identity.unionId, ...(otherUserId ? { otherUserId } : {}) } });
      return reason;
    };
    if (identity.openId !== row.openId) return refuse('wrong_person', null);
    if (!identity.unionId) return refuse('no_union_id', null);
    const now = this.deps.now();
    const keyId = this.deps.cipher.keyId;
    const outcome = await this.deps.store.putFeishuUserAuthorization(userId, row.revision, {
      accessTokenEnc: this.deps.cipher.encrypt(tokens.accessToken, tokenContext(userId, 'access')),
      refreshTokenEnc: tokens.refreshToken ? this.deps.cipher.encrypt(tokens.refreshToken, tokenContext(userId, 'refresh')) : null,
      appSecretEnc: this.deps.cipher.encrypt(app.appSecret, appSecretContext(userId)),
      keyId,
      accessExpiresAt: plusSeconds(now, tokens.expiresIn),
      refreshExpiresAt: tokens.refreshToken && tokens.refreshExpiresIn !== null ? plusSeconds(now, tokens.refreshExpiresIn) : null,
      scope: tokens.scope ?? FEISHU_DOC_USER_SCOPES.join(' '),
      unionId: identity.unionId,
      tenantKey: identity.tenantKey,
      name: identity.name,
      avatarUrl: identity.avatarUrl,
    }, now);
    if (outcome.kind === 'linked_elsewhere') return refuse('linked_elsewhere', outcome.otherUserId);
    if (outcome.kind === 'no_union_id') return refuse('no_union_id', null);
    if (outcome.kind === 'conflict') {
      await this.deps.client.revoke(hosts, app, tokens.refreshToken ?? tokens.accessToken, tokens.refreshToken ? 'refresh_token' : 'access_token');
      throw new Error('feishu link changed while authorizing');
    }
    // The authorization it replaced: revoke its refresh token (best effort).
    await this.revokeRow(outcome.previous, row.keyId);
    await this.deps.appendAudit({
      ...audit,
      action: outcome.previous.accessTokenEnc ? 'feishu_user_reauthorize' : 'feishu_user_authorize',
      target: userId,
      details: { openId: identity.openId, unionId: identity.unionId, scopes: splitScopes(outcome.row.scope), refreshable: outcome.row.refreshTokenEnc !== null, keyId },
    });
    return 'ok';
  }

  /** Best-effort revoke of a row's user authorization (unlink, replacement). Never throws. */
  async revokeRow(row: FeishuLinkRow, keyId = row.keyId): Promise<void> {
    if (row.method !== 'qr_app' || !row.appSecretEnc || !(row.refreshTokenEnc || row.accessTokenEnc)) return;
    try {
      const app = { appId: row.appId, appSecret: this.deps.cipher.decrypt(row.appSecretEnc, keyId, appSecretContext(row.userId)) };
      const hosts = feishuHostsFor(this.deps.config, row.tenantBrand);
      const which = row.refreshTokenEnc ? 'refresh' : 'access';
      const token = this.deps.cipher.decrypt((row.refreshTokenEnc ?? row.accessTokenEnc)!, keyId, tokenContext(row.userId, which));
      const ok = await this.deps.client.revoke(hosts, app, token, which === 'refresh' ? 'refresh_token' : 'access_token');
      if (!ok) this.deps.log(`[od-hub] feishu revoke not confirmed user=${row.userId}`);
    } catch (error) {
      this.deps.log(`[od-hub] feishu revoke skipped user=${row.userId} error=${error instanceof Error ? error.name : 'unknown'}`);
    }
  }

  /**
   * The QR link's user token, refreshed when within the skew of expiry. A
   * permanent refresh refusal marks the authorization once; afterwards this
   * answers `needs_reauth` without calling Feishu.
   */
  async accessToken(userId: string, requiredScopes: readonly string[] = [], options: { force?: boolean } = {}): Promise<FeishuUserTokenOutcome> {
    const row = await this.deps.store.getFeishuLink(userId);
    if (!row) return { kind: 'not_linked' };
    const early = await this.precheck(row, requiredScopes);
    if (early) return early;
    if (!options.force && this.fresh(row) && !this.rejected.has(userId)) return this.open(row);
    let pending = this.inflight.get(userId);
    if (!pending) {
      pending = this.refreshOnce(userId, requiredScopes, options.force === true).finally(() => this.inflight.delete(userId));
      this.inflight.set(userId, pending);
    }
    return pending;
  }

  private fresh(row: FeishuLinkRow): boolean {
    return Date.parse(row.accessExpiresAt ?? '') - this.deps.now().getTime() > FEISHU_USER_REFRESH_SKEW_MS;
  }

  private async precheck(row: FeishuLinkRow, requiredScopes: readonly string[]): Promise<FeishuUserTokenOutcome | null> {
    if (row.method !== 'qr_app' || !row.accessTokenEnc) return { kind: 'no_user_authorization' };
    if (row.userAuthReason) return { kind: 'needs_reauth', reason: row.userAuthReason };
    const reason = this.reason(row);
    if (reason) {
      await this.mark(row, reason, null);
      return { kind: 'needs_reauth', reason };
    }
    const granted = new Set(splitScopes(row.scope));
    const missing = requiredScopes.filter((s) => !granted.has(s));
    if (missing.length > 0) return { kind: 'missing_scope', missing };
    return null;
  }

  private async open(row: FeishuLinkRow): Promise<FeishuUserTokenOutcome> {
    try {
      const accessToken = this.deps.cipher.decrypt(row.accessTokenEnc!, row.keyId, tokenContext(row.userId, 'access'));
      return { kind: 'ok', accessToken, openId: row.openId, expiresAt: row.accessExpiresAt ?? '', tenantBrand: row.tenantBrand };
    } catch (error) {
      if (!(error instanceof TokenCipherError)) throw error;
      await this.mark(row, 'key_unavailable', null);
      return { kind: 'needs_reauth', reason: 'key_unavailable' };
    }
  }

  /**
   * Feishu refused `accessToken` (review 2026-11-20): never hand it out again;
   * the next `accessToken()` refreshes. A refresh that then fails permanently
   * marks the authorization as usual.
   */
  rejectAccessToken(userId: string, accessToken: string): void {
    this.rejected.set(userId, accessToken);
  }

  private async refreshOnce(userId: string, requiredScopes: readonly string[], force: boolean): Promise<FeishuUserTokenOutcome> {
    // Re-read inside the lock: a refresh that just finished may already have rotated the row.
    const row = await this.deps.store.getFeishuLink(userId);
    if (!row) return { kind: 'not_linked' };
    const early = await this.precheck(row, requiredScopes);
    if (early) return early;
    const rejected = this.rejected.get(userId);
    if (!force && this.fresh(row)) {
      const opened = await this.open(row);
      // The stored token is not the refused one (a concurrent refresh already replaced it).
      if (opened.kind !== 'ok' || opened.accessToken !== rejected) {
        if (opened.kind === 'ok') this.rejected.delete(userId);
        return opened;
      }
    }
    if (!row.refreshTokenEnc) {
      if (Date.parse(row.accessExpiresAt ?? '') > this.deps.now().getTime()) return this.open(row);
      await this.mark(row, 'refresh_expired', null);
      return { kind: 'needs_reauth', reason: 'refresh_expired' };
    }
    let app: FeishuAppCredential;
    let refreshToken: string;
    try {
      app = this.openApp(row);
      refreshToken = this.deps.cipher.decrypt(row.refreshTokenEnc, row.keyId, tokenContext(userId, 'refresh'));
    } catch (error) {
      if (!(error instanceof TokenCipherError)) throw error;
      await this.mark(row, 'key_unavailable', null);
      return { kind: 'needs_reauth', reason: 'key_unavailable' };
    }
    let tokens: FeishuTokenSet;
    try {
      tokens = await this.deps.client.refresh(feishuHostsFor(this.deps.config, row.tenantBrand), app, refreshToken);
    } catch (error) {
      if (error instanceof FeishuApiError && error.permanent) {
        await this.mark(row, 'refresh_rejected', error.feishuCode);
        return { kind: 'needs_reauth', reason: 'refresh_rejected' };
      }
      if (error instanceof FeishuApiError || error instanceof FeishuUnavailableError) {
        this.deps.log(`[od-hub] feishu user refresh transient failure user=${userId} ${error instanceof FeishuApiError ? `http=${error.httpStatus} code=${error.feishuCode ?? 'none'}` : `reason=${error.reason}`}`);
        return { kind: 'unavailable' };
      }
      throw error;
    }
    const now = this.deps.now();
    const updated = await this.deps.store.updateFeishuLinkTokens(userId, row.revision, {
      appSecretEnc: this.deps.cipher.encrypt(app.appSecret, appSecretContext(userId)),
      accessTokenEnc: this.deps.cipher.encrypt(tokens.accessToken, tokenContext(userId, 'access')),
      // Rotation: Feishu invalidated the old refresh token the moment it answered.
      refreshTokenEnc: tokens.refreshToken ? this.deps.cipher.encrypt(tokens.refreshToken, tokenContext(userId, 'refresh')) : null,
      keyId: this.deps.cipher.keyId,
      accessExpiresAt: plusSeconds(now, tokens.expiresIn),
      refreshExpiresAt: tokens.refreshToken && tokens.refreshExpiresIn !== null ? plusSeconds(now, tokens.refreshExpiresIn) : null,
      scope: tokens.scope ?? row.scope,
    }, now);
    this.rejected.delete(userId);
    if (!updated) {
      // Unlinked or re-authorized while Feishu answered: the fresh tokens belong to nobody now.
      const current = await this.deps.store.getFeishuLink(userId);
      if (!current) return { kind: 'not_linked' };
      return (await this.precheck(current, requiredScopes)) ?? this.open(current);
    }
    return { kind: 'ok', accessToken: tokens.accessToken, openId: updated.openId, expiresAt: updated.accessExpiresAt ?? '', tenantBrand: updated.tenantBrand };
  }

  /**
   * Daily keep-alive (spec §2): refresh every authorization whose refresh
   * token would expire within `windowMs`, one user at a time. A permanent
   * refusal marks the row (once) like any refresh; a transient one is logged
   * and retried at the next sweep. Never throws, never loops.
   */
  async keepAlive(windowMs = 6 * 24 * 3600_000): Promise<{ refreshed: number; failed: number }> {
    let refreshed = 0;
    let failed = 0;
    let due: string[];
    try {
      due = await this.deps.store.listFeishuUserAuthDue(new Date(this.deps.now().getTime() + windowMs));
    } catch (error) {
      this.deps.log(`[od-hub] feishu keep-alive could not list rows error=${error instanceof Error ? error.name : 'unknown'}`);
      return { refreshed, failed };
    }
    for (const userId of due) {
      try {
        const outcome = await this.accessToken(userId, [], { force: true });
        if (outcome.kind === 'ok') refreshed += 1;
        else failed += 1;
      } catch (error) {
        failed += 1;
        this.deps.log(`[od-hub] feishu keep-alive failed user=${userId} error=${error instanceof Error ? error.name : 'unknown'}`);
      }
    }
    if (due.length > 0) this.deps.log(`[od-hub] feishu keep-alive refreshed=${refreshed} failed=${failed}`);
    return { refreshed, failed };
  }

  private async mark(row: FeishuLinkRow, reason: FeishuUserAuthReason, feishuCode: number | null): Promise<void> {
    const marked = await this.deps.store.markFeishuUserAuthNeedsReauth(row.userId, row.revision, reason, this.deps.now());
    if (!marked) return;
    this.deps.log(`[od-hub] feishu user authorization needs a new scan user=${row.userId} reason=${reason}${feishuCode !== null ? ` code=${feishuCode}` : ''}`);
    await this.deps.appendAudit({ actorUserId: row.userId, workspaceId: null, action: 'feishu_user_auth_failed', target: row.userId, details: { reason, feishuCode, openId: row.openId } });
  }
}

// ---- Authorization sessions (QR, second scan) ------------------------------------------

export type FeishuAuthorizeStatus = 'pending' | 'completed' | 'expired' | 'failed' | 'cancelled';
export type FeishuAuthorizeFailure = 'denied' | 'wrong_person' | 'linked_elsewhere' | 'feishu_error';

/** Wire view; mirrored by `FeishuAuthorizeSession` in contracts. */
export interface FeishuAuthorizeView {
  id: string;
  status: FeishuAuthorizeStatus;
  qrUrl: string | null;
  expiresAt: string;
  intervalSec: number;
  error: FeishuAuthorizeFailure | null;
}

export class FeishuAuthorizeRateLimitedError extends Error {
  constructor(readonly retryAfterSec: number) {
    super('feishu authorize rate limited');
    this.name = 'FeishuAuthorizeRateLimitedError';
  }
}

/** The link cannot run a device authorization (not linked, not a QR link, needs a new link scan). */
export class FeishuAuthorizeUnavailableError extends Error {
  constructor(readonly code: 'feishu_not_linked' | 'feishu_not_app_link' | 'feishu_link_needs_reauth') {
    super(code);
    this.name = 'FeishuAuthorizeUnavailableError';
  }
}

interface AuthorizeSession {
  id: string;
  userId: string;
  /** Emptied the moment the session ends. */
  deviceCode: string;
  hosts: FeishuHosts;
  /** Null once the session ends: no plaintext app secret outlives a pending session. */
  app: FeishuAppCredential | null;
  intervalMs: number;
  expiresAtMs: number;
  qrUrl: string;
  status: FeishuAuthorizeStatus;
  error: FeishuAuthorizeFailure | null;
  cancelTimer: (() => void) | null;
  generation: number;
}

export interface FeishuAuthorizeServiceDeps {
  config: FeishuConfig;
  store: FeishuLinkStore | null;
  tokens: FeishuUserTokens | null;
  client: FeishuUserAuthClient;
  now: () => Date;
  schedule?: Schedule;
  log: (line: string) => void;
}

/**
 * One live authorization session per user, polled by the hub at Feishu's
 * interval (the same shape as the QR onboarding sessions). The device code
 * and the app credential stay in hub memory; a view carries the QR URL and a
 * status word only. Every scheduled step ends in a catch: a bug or a store
 * failure becomes a `failed` session, never an unhandled rejection.
 */
export class FeishuAuthorizeService {
  private readonly sessions = new Map<string, AuthorizeSession>();
  private readonly starts = new Map<string, number[]>();
  private readonly schedule: Schedule;

  constructor(private readonly deps: FeishuAuthorizeServiceDeps) {
    this.schedule = deps.schedule ?? defaultSchedule;
  }

  get enabled(): boolean {
    return this.deps.store !== null && this.deps.tokens !== null && this.deps.config.onboard;
  }

  private takeStart(userId: string): void {
    const nowMs = this.deps.now().getTime();
    const recent = (this.starts.get(userId) ?? []).filter((at) => nowMs - at < AUTHORIZE_START_WINDOW_MS);
    if (recent.length >= AUTHORIZE_STARTS_PER_WINDOW) {
      this.starts.set(userId, recent);
      throw new FeishuAuthorizeRateLimitedError(Math.max(1, Math.ceil((recent[0]! + AUTHORIZE_START_WINDOW_MS - nowMs) / 1000)));
    }
    recent.push(nowMs);
    this.starts.set(userId, recent);
  }

  /** @throws FeishuAuthorizeUnavailableError, FeishuAuthorizeRateLimitedError, FeishuUnavailableError, FeishuApiError */
  async begin(userId: string, extension?: FeishuAuthorizationExtension): Promise<FeishuAuthorizeView> {
    const row = this.deps.store ? await this.deps.store.getFeishuLink(userId) : null;
    if (!row) throw new FeishuAuthorizeUnavailableError('feishu_not_linked');
    if (row.method !== 'qr_app') throw new FeishuAuthorizeUnavailableError('feishu_not_app_link');
    if (row.status !== 'linked') throw new FeishuAuthorizeUnavailableError('feishu_link_needs_reauth');
    const app = this.deps.tokens!.appCredential(row);
    if (!app) throw new FeishuAuthorizeUnavailableError('feishu_link_needs_reauth');
    this.takeStart(userId);
    const hosts = feishuHostsFor(this.deps.config, row.tenantBrand);
    const granted = new Set(splitScopes(row.scope));
    const scopes = new Set(FEISHU_DOC_USER_SCOPES);
    for (const [feature, optionalScopes] of Object.entries(FEISHU_WORKBENCH_EXTENSION_SCOPES)) {
      for (const scope of optionalScopes) {
        if (feature === extension || granted.has(scope)) scopes.add(scope);
      }
    }
    const begun = await this.deps.client.deviceAuthorization(hosts, app, [...scopes].join(' '));
    this.stop(this.sessions.get(userId), 'cancelled');
    const session: AuthorizeSession = {
      id: randomBytes(16).toString('hex'),
      userId,
      deviceCode: begun.deviceCode,
      hosts,
      app,
      intervalMs: begun.intervalSec * 1000,
      expiresAtMs: this.deps.now().getTime() + Math.min(begun.expiresInSec * 1000, AUTHORIZE_MAX_LIFETIME_MS),
      qrUrl: begun.verificationUriComplete,
      status: 'pending',
      error: null,
      cancelTimer: null,
      generation: 0,
    };
    this.sessions.set(userId, session);
    this.arm(session);
    return this.view(session);
  }

  get(userId: string, id: string): FeishuAuthorizeView | null {
    const session = this.sessions.get(userId);
    return session && session.id === id ? this.view(session) : null;
  }

  cancel(userId: string, id: string): FeishuAuthorizeView | null {
    const session = this.sessions.get(userId);
    if (!session || session.id !== id) return null;
    this.stop(session, 'cancelled');
    return this.view(session);
  }

  /** Drop a user's session (unlink). */
  forget(userId: string): void {
    this.stop(this.sessions.get(userId), 'cancelled');
    this.sessions.delete(userId);
  }

  close(): void {
    for (const session of this.sessions.values()) this.stop(session, 'cancelled');
  }

  private view(session: AuthorizeSession): FeishuAuthorizeView {
    return {
      id: session.id,
      status: session.status,
      qrUrl: session.status === 'pending' ? session.qrUrl : null,
      expiresAt: new Date(session.expiresAtMs).toISOString(),
      intervalSec: Math.round(session.intervalMs / 1000),
      error: session.error,
    };
  }

  private stop(session: AuthorizeSession | undefined, status: FeishuAuthorizeStatus, error: FeishuAuthorizeFailure | null = null): void {
    if (!session || session.status !== 'pending') return;
    session.cancelTimer?.();
    session.cancelTimer = null;
    this.settle(session, status, error);
  }

  /** Terminal: record the outcome and drop the device code and app credential. */
  private settle(session: AuthorizeSession, status: FeishuAuthorizeStatus, error: FeishuAuthorizeFailure | null): void {
    session.status = status;
    session.error = error;
    session.generation += 1;
    session.deviceCode = '';
    session.app = null;
  }

  /** For tests: does any ended session still hold a secret? */
  holdsSecrets(userId: string): boolean {
    const session = this.sessions.get(userId);
    return Boolean(session && session.status !== 'pending' && (session.app || session.deviceCode));
  }

  private arm(session: AuthorizeSession): void {
    const generation = session.generation;
    session.cancelTimer = this.schedule(
      () => this.step(session, generation).catch((error: unknown) => {
        // Last line: whatever went wrong ends this session, visibly.
        this.deps.log(`[od-hub] feishu authorize step failed user=${session.userId} error=${error instanceof Error ? error.name : 'unknown'}`);
        if (session.status === 'pending' || session.app) this.settle(session, session.status === 'pending' ? 'failed' : session.status, session.status === 'pending' ? 'feishu_error' : session.error);
      }),
      session.intervalMs,
    );
  }

  private async step(session: AuthorizeSession, generation: number): Promise<void> {
    if (session.status !== 'pending' || session.generation !== generation) return;
    session.cancelTimer = null;
    if (this.deps.now().getTime() >= session.expiresAtMs) return this.stop(session, 'expired');
    let polled: DeviceTokenPoll;
    try {
      if (!session.app) return;
      polled = await this.deps.client.pollToken(session.hosts, session.app, session.deviceCode);
    } catch (error) {
      this.deps.log(`[od-hub] feishu authorize poll failed user=${session.userId} reason=${error instanceof FeishuUnavailableError ? error.reason : 'error'}`);
      if (session.status === 'pending' && session.generation === generation) this.arm(session);
      return;
    }
    if (session.status !== 'pending' || session.generation !== generation) return;
    switch (polled.kind) {
      case 'pending':
        return this.arm(session);
      case 'slow_down':
        session.intervalMs = Math.min(session.intervalMs + SLOW_DOWN_STEP_MS, MAX_INTERVAL_MS);
        return this.arm(session);
      case 'expired':
        return this.stop(session, 'expired');
      case 'denied':
        return this.stop(session, 'failed', 'denied');
      case 'error':
        this.deps.log(`[od-hub] feishu authorize failed user=${session.userId} error=${polled.error.slice(0, 64)}`);
        return this.stop(session, 'failed', 'feishu_error');
      case 'token':
        break;
    }
    session.generation += 1;
    const app = session.app!;
    let outcome: StoreUserAuthOutcome;
    try {
      const identity = await this.deps.client.userInfo(session.hosts, polled.tokens.accessToken);
      outcome = await this.deps.tokens!.store(session.userId, polled.tokens, identity);
    } catch (error) {
      this.deps.log(`[od-hub] feishu authorize store failed user=${session.userId} error=${error instanceof Error ? error.name : 'unknown'}`);
      // The tokens were issued but not kept: revoke them (best effort, never throws).
      await this.deps.client.revoke(session.hosts, app, polled.tokens.refreshToken ?? polled.tokens.accessToken, polled.tokens.refreshToken ? 'refresh_token' : 'access_token');
      return this.settle(session, 'failed', 'feishu_error');
    }
    if (outcome === 'ok') return this.settle(session, 'completed', null);
    this.settle(session, 'failed', outcome === 'not_app_link' || outcome === 'no_union_id' ? 'feishu_error' : outcome);
  }
}
