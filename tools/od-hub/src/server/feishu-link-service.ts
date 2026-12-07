import { createHash } from 'node:crypto';

import type { FeishuConfig, FeishuOAuthApp } from './config.js';
import { FeishuApiError, FeishuClient, FeishuUnavailableError, type FeishuTokenSet } from './feishu-client.js';
import type { FeishuLinkMethod, FeishuLinkRow, FeishuLinkStore, FeishuReauthReason, FeishuTenantBrand } from './feishu-link-store.js';
import type { FeishuOnboardResult } from './feishu-onboard.js';
import { mintSecret, pkceChallenge } from './oauth-secrets.js';
import type { AuditInput, UserRow } from './store.js';
import { TokenCipherError, type TokenCipher } from './token-cipher.js';
import { FEISHU_DOC_USER_SCOPES, type FeishuUserTokens } from './feishu-user-auth.js';

/**
 * Feishu account linking (docs/next/feishu.md). The only place a Feishu user
 * token exists hub-side in plaintext: tokens are sealed the moment Feishu
 * returns them and opened only inside `userAccessToken()` (for later slices)
 * and the refresh path. Every wire projection is an explicit pick.
 */

export const FEISHU_IM_CHAT_SCOPE = 'im:chat:readonly';

/** Scope groups a link may request incrementally through `startLink(…, groups)`. */
export const FEISHU_SCOPE_GROUPS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  base: Object.freeze(['offline_access', 'contact:user.email:readonly']),
  /** specs/current/feishu-requirements.md §2: the requirement-document scopes. */
  docs: FEISHU_DOC_USER_SCOPES,
  /** Group membership for notifications sent by the deployment app. */
  im: Object.freeze([FEISHU_IM_CHAT_SCOPE]),
});

/** Wire view of the user authorization (documents); mirrored by `FeishuUserAuthStatus` in contracts. */
export interface FeishuUserAuthWire {
  status: 'none' | 'authorized' | 'needs_auth';
  reason: string | null;
  scopes: string[];
  missingScopes: string[];
  authorizedAt: string | null;
}

export const FEISHU_STATE_TTL_MS = 10 * 60_000;
/** Unexpired OAuth starts a user may hold at once (each is a stored row). */
export const FEISHU_MAX_PENDING_STATES = 5;
/** A token this close to expiry is refreshed before use. */
export const FEISHU_REFRESH_SKEW_MS = 5 * 60_000;
const CODE_PATTERN = /^[\x21-\x7e]{1,1024}$/;
const STATE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export type FeishuLinkErrorCode =
  | 'feishu_not_configured'
  | 'feishu_state_invalid'
  | 'feishu_denied'
  | 'feishu_account_linked_elsewhere'
  | 'feishu_exchange_failed'
  | 'feishu_unavailable'
  | 'feishu_onboard_not_found'
  | 'feishu_too_many_pending'
  | 'invalid_scope_group';

const ERROR_STATUS: Record<FeishuLinkErrorCode, number> = {
  feishu_not_configured: 404,
  feishu_state_invalid: 400,
  feishu_denied: 400,
  feishu_account_linked_elsewhere: 409,
  feishu_exchange_failed: 502,
  feishu_unavailable: 503,
  feishu_onboard_not_found: 404,
  feishu_too_many_pending: 429,
  invalid_scope_group: 400,
};

export class FeishuLinkError extends Error {
  readonly status: number;
  constructor(readonly code: FeishuLinkErrorCode) {
    super(code);
    this.name = 'FeishuLinkError';
    this.status = ERROR_STATUS[code];
  }
}

/** Wire shape; mirrored by `FeishuLinkStatus` in `@open-design/contracts`. */
export interface FeishuLinkStatusWire {
  /** At least one linking method is available. */
  configured: boolean;
  /** `qr` (scan to create a personal agent app) and/or `oauth` (the deployment's self-built app). */
  methods: Array<'qr' | 'oauth'>;
  method: FeishuLinkMethod | null;
  tenantBrand: FeishuTenantBrand | null;
  /** `qr_app`: the user's own Feishu app id (client_id; not a secret). */
  appId: string | null;
  /** The caller is a hub operator (shown setup guidance when not configured). */
  canConfigure: boolean;
  /** Set when the server is misconfigured for Feishu (every method is off). */
  setupIssue: 'egress_credential_missing' | null;
  linked: boolean;
  status: 'linked' | 'needs_reauth' | null;
  name: string | null;
  avatarUrl: string | null;
  email: string | null;
  gitlabEmail: string | null;
  emailMismatch: boolean;
  scopes: string[];
  linkedAt: string | null;
  reauthReason: FeishuReauthReason | null;
  /** Document access (second scan for QR links; scope group `docs` for OAuth links). */
  userAuth: FeishuUserAuthWire;
}

export type FeishuUserTokenResult =
  | { kind: 'ok'; accessToken: string; openId: string; expiresAt: string; tenantBrand: FeishuTenantBrand }
  | { kind: 'not_configured' }
  | { kind: 'not_linked' }
  | { kind: 'needs_reauth'; reason: FeishuReauthReason | FeishuUserAuthReasonWire | null }
  | { kind: 'missing_scope'; missing: string[] }
  /** A QR link without the second (user authorization) scan. */
  | { kind: 'no_user_authorization' }
  | { kind: 'unavailable' };

export type FeishuAppCredentialsResult =
  | { kind: 'ok'; appId: string; appSecret: string; openId: string; tenantBrand: FeishuTenantBrand }
  | { kind: 'not_configured' }
  | { kind: 'not_linked' }
  /** The link is an OAuth link (deployment app), not a personal app. */
  | { kind: 'not_app_link' }
  | { kind: 'needs_reauth'; reason: FeishuReauthReason | null };

type FeishuUserAuthReasonWire = 'refresh_rejected' | 'refresh_expired' | 'key_unavailable';

export type FeishuAuditBase = Pick<AuditInput, 'actorUserId' | 'ip' | 'userAgent'>;

export interface FeishuLinkServiceDeps {
  config: FeishuConfig;
  store: FeishuLinkStore | null;
  appendAudit: (entry: AuditInput) => Promise<void>;
  cipher: TokenCipher;
  client?: FeishuClient;
  /** QR links' user tokens (specs/current/feishu-requirements.md §2); null → none. */
  userTokens?: FeishuUserTokens | null;
  isAdmin: (userId: string) => boolean;
  now: () => Date;
  log: (line: string) => void;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function tokenContext(userId: string, which: 'access' | 'refresh'): Buffer {
  return Buffer.from(`feishu-link\0${userId}\0${which}`, 'utf8');
}

function appSecretContext(userId: string): Buffer {
  return Buffer.from(`feishu-link\0${userId}\0app-secret`, 'utf8');
}

function verifierContext(userId: string): Buffer {
  return Buffer.from(`feishu-link-state\0${userId}`, 'utf8');
}

function splitScope(scope: string | null | undefined): string[] {
  return [...new Set((scope ?? '').split(/\s+/).filter((s) => s.length > 0))];
}

function normalizeEmail(value: string | null): string | null {
  const v = value?.trim().toLowerCase() ?? '';
  return v ? v : null;
}

function plusSeconds(now: Date, seconds: number): string {
  return new Date(now.getTime() + seconds * 1000).toISOString();
}

export class FeishuLinkService {
  private readonly config: FeishuConfig;
  private readonly store: FeishuLinkStore | null;
  /** The optional self-built app; null when unset (or no store). */
  private readonly oauth: FeishuOAuthApp | null;
  private readonly client: FeishuClient | null;
  private readonly inflight = new Map<string, Promise<FeishuUserTokenResult>>();

  constructor(private readonly deps: FeishuLinkServiceDeps) {
    this.config = deps.config;
    this.store = deps.store;
    this.oauth = deps.store ? deps.config.oauth : null;
    this.client = this.oauth ? (deps.client ?? new FeishuClient(deps.config)) : null;
  }

  get methods(): Array<'qr' | 'oauth'> {
    if (!this.store) return [];
    return [...(this.config.onboard ? (['qr'] as const) : []), ...(this.oauth ? (['oauth'] as const) : [])];
  }

  get enabled(): boolean {
    return this.methods.length > 0;
  }

  async hasLink(userId: string): Promise<boolean> {
    return this.store ? (await this.store.getFeishuLink(userId)) !== null : false;
  }

  async status(user: UserRow): Promise<FeishuLinkStatusWire> {
    const base: FeishuLinkStatusWire = {
      configured: this.enabled,
      methods: this.methods,
      method: null,
      tenantBrand: null,
      appId: null,
      canConfigure: this.deps.isAdmin(user.id),
      setupIssue: this.config.setupIssue,
      linked: false,
      status: null,
      name: null,
      avatarUrl: null,
      email: null,
      gitlabEmail: user.email || null,
      emailMismatch: false,
      scopes: [],
      linkedAt: null,
      reauthReason: null,
      userAuth: { status: 'none', reason: null, scopes: [], missingScopes: [...FEISHU_DOC_USER_SCOPES], authorizedAt: null },
    };
    if (!this.store) return base;
    const row = await this.store.getFeishuLink(user.id);
    if (!row) return base;
    const reauth = this.effectiveReauth(row);
    const feishuEmail = normalizeEmail(row.email);
    const gitlabEmail = normalizeEmail(user.email);
    return {
      ...base,
      linked: true,
      method: row.method,
      tenantBrand: row.tenantBrand,
      appId: row.method === 'qr_app' ? row.appId : null,
      status: reauth === undefined ? 'linked' : 'needs_reauth',
      name: row.name,
      avatarUrl: row.avatarUrl,
      email: row.email,
      emailMismatch: feishuEmail !== null && gitlabEmail !== null && feishuEmail !== gitlabEmail,
      scopes: splitScope(row.scope),
      linkedAt: row.linkedAt,
      reauthReason: reauth === undefined ? null : reauth,
      userAuth: this.userAuthView(row, reauth),
    };
  }

  private userAuthView(row: FeishuLinkRow, reauth: FeishuReauthReason | null | undefined): FeishuUserAuthWire {
    if (row.method === 'qr_app') {
      return this.deps.userTokens ? this.deps.userTokens.view(row) : { status: 'none', reason: null, scopes: [], missingScopes: [...FEISHU_DOC_USER_SCOPES], authorizedAt: null };
    }
    const scopes = splitScope(row.scope);
    const missingScopes = FEISHU_DOC_USER_SCOPES.filter((s) => !scopes.includes(s));
    return { status: reauth === undefined ? 'authorized' : 'needs_auth', reason: reauth === undefined ? null : reauth, scopes, missingScopes, authorizedAt: row.linkedAt };
  }

  /**
   * Why a row cannot serve a token right now without a new authorization, or
   * undefined when it can (possibly after a refresh). Pure: never writes.
   */
  private effectiveReauth(row: FeishuLinkRow): FeishuReauthReason | null | undefined {
    if (row.status === 'needs_reauth') return row.reauthReason;
    if (!this.deps.cipher.canDecrypt(row.keyId)) return 'key_unavailable';
    if (row.method === 'qr_app') return undefined;
    if (!this.oauth || row.appId !== this.oauth.appId) return 'app_changed';
    const nowMs = this.deps.now().getTime();
    const accessAlive = row.accessExpiresAt !== null && Date.parse(row.accessExpiresAt) > nowMs;
    const refreshAlive = row.refreshTokenEnc !== null && (row.refreshExpiresAt === null || Date.parse(row.refreshExpiresAt) > nowMs);
    if (!accessAlive && !refreshAlive) return 'refresh_expired';
    return undefined;
  }

  async startLink(user: UserRow, groups: readonly string[]): Promise<{ authorizeUrl: string; expiresAt: string }> {
    if (!this.oauth || !this.store || !this.client) throw new FeishuLinkError('feishu_not_configured');
    const wanted = groups.length > 0 ? groups : ['base'];
    for (const group of wanted) {
      if (!Object.prototype.hasOwnProperty.call(FEISHU_SCOPE_GROUPS, group)) throw new FeishuLinkError('invalid_scope_group');
    }
    const now = this.deps.now();
    await this.store.purgeFeishuLinkStates(now);
    if ((await this.store.countFeishuLinkStates(user.id)) >= FEISHU_MAX_PENDING_STATES) throw new FeishuLinkError('feishu_too_many_pending');
    const existing = await this.store.getFeishuLink(user.id);
    const scopes = new Set<string>(FEISHU_SCOPE_GROUPS.base);
    for (const group of wanted) for (const scope of FEISHU_SCOPE_GROUPS[group]!) scopes.add(scope);
    // Incremental consent: keep what the same app already granted.
    if (existing && existing.method === 'oauth' && existing.appId === this.oauth.appId) for (const scope of splitScope(existing.scope)) scopes.add(scope);
    const scope = [...scopes].join(' ');
    const state = mintSecret();
    const verifier = mintSecret();
    const expiresAt = new Date(now.getTime() + FEISHU_STATE_TTL_MS).toISOString();
    await this.store.createFeishuLinkState({
      stateHash: sha256Hex(state),
      userId: user.id,
      verifierEnc: this.deps.cipher.encrypt(verifier, verifierContext(user.id)),
      keyId: this.deps.cipher.keyId,
      scope,
      createdAt: now.toISOString(),
      expiresAt,
    });
    return { authorizeUrl: this.client.authorizeUrl({ state, codeChallenge: pkceChallenge(verifier), scope }), expiresAt };
  }

  async completeLink(user: UserRow, input: { state: string; code: string | null; error: string | null }, audit: FeishuAuditBase): Promise<FeishuLinkStatusWire> {
    if (!this.oauth || !this.store || !this.client) throw new FeishuLinkError('feishu_not_configured');
    if (!STATE_PATTERN.test(input.state)) throw new FeishuLinkError('feishu_state_invalid');
    // Consumed whatever happens next: a state is good for exactly one callback.
    const pending = await this.store.consumeFeishuLinkState(sha256Hex(input.state));
    const now = this.deps.now();
    if (!pending || pending.userId !== user.id || Date.parse(pending.expiresAt) <= now.getTime()) {
      this.deps.log(`[od-hub] feishu link state refused user=${user.id} reason=${!pending ? 'unknown' : pending.userId !== user.id ? 'other_user' : 'expired'}`);
      throw new FeishuLinkError('feishu_state_invalid');
    }
    if (input.error !== null) throw new FeishuLinkError('feishu_denied');
    if (input.code === null || !CODE_PATTERN.test(input.code)) throw new FeishuLinkError('feishu_state_invalid');
    let verifier: string;
    try {
      verifier = this.deps.cipher.decrypt(pending.verifierEnc, pending.keyId, verifierContext(user.id));
    } catch (error) {
      if (error instanceof TokenCipherError) throw new FeishuLinkError('feishu_state_invalid');
      throw error;
    }
    let tokens: FeishuTokenSet;
    let identity;
    try {
      tokens = await this.client.exchangeCode(input.code, verifier);
      identity = await this.client.userInfo(tokens.accessToken);
    } catch (error) {
      if (error instanceof FeishuApiError) {
        this.deps.log(`[od-hub] feishu code exchange refused user=${user.id} http=${error.httpStatus} code=${error.feishuCode ?? 'none'}`);
        throw new FeishuLinkError(error.permanent ? 'feishu_exchange_failed' : 'feishu_unavailable');
      }
      if (error instanceof FeishuUnavailableError) throw new FeishuLinkError('feishu_unavailable');
      throw error;
    }
    const outcome = await this.store.putFeishuLink({
      userId: user.id,
      method: 'oauth',
      tenantBrand: /larksuite\.com/.test(this.config.openUrl) ? 'lark' : 'feishu',
      appId: this.oauth.appId,
      appSecretEnc: null,
      openId: identity.openId,
      unionId: identity.unionId,
      tenantKey: identity.tenantKey,
      name: identity.name,
      avatarUrl: identity.avatarUrl,
      email: identity.email,
      scope: tokens.scope ?? pending.scope,
      accessTokenEnc: this.deps.cipher.encrypt(tokens.accessToken, tokenContext(user.id, 'access')),
      refreshTokenEnc: tokens.refreshToken ? this.deps.cipher.encrypt(tokens.refreshToken, tokenContext(user.id, 'refresh')) : null,
      keyId: this.deps.cipher.keyId,
      accessExpiresAt: plusSeconds(now, tokens.expiresIn),
      refreshExpiresAt: tokens.refreshExpiresIn !== null ? plusSeconds(now, tokens.refreshExpiresIn) : null,
    }, now);
    if (outcome.kind === 'linked_elsewhere') {
      await this.deps.appendAudit({ ...audit, workspaceId: null, action: 'feishu_link_refused', target: user.id, details: { reason: 'linked_elsewhere', openId: identity.openId, otherUserId: outcome.otherUserId } });
      throw new FeishuLinkError('feishu_account_linked_elsewhere');
    }
    const relink = outcome.previous !== null;
    // The row was replaced: its old QR user authorization is dead here, revoke it at Feishu too.
    if (outcome.previous) await this.deps.userTokens?.revokeRow(outcome.previous);
    await this.deps.appendAudit({
      ...audit,
      workspaceId: null,
      action: relink ? 'feishu_relink' : 'feishu_link',
      target: user.id,
      details: {
        openId: identity.openId,
        unionId: identity.unionId,
        tenantKey: identity.tenantKey,
        scopes: splitScope(outcome.row.scope),
        refreshable: outcome.row.refreshTokenEnc !== null,
        keyId: outcome.row.keyId,
        ...(relink ? { previousOpenId: outcome.previous!.openId } : {}),
      },
    });
    return this.status(user);
  }

  /**
   * QR method (§3a): the registration flow finished; store the user's own app.
   * The client_secret is sealed here and dead afterwards.
   */
  async completeOnboard(userId: string, result: FeishuOnboardResult): Promise<'ok' | 'linked_elsewhere'> {
    if (!this.store) throw new FeishuLinkError('feishu_not_configured');
    const now = this.deps.now();
    const audit = { actorUserId: userId, workspaceId: null, ip: null, userAgent: null };
    const outcome = await this.store.putFeishuLink({
      userId,
      method: 'qr_app',
      tenantBrand: result.tenantBrand,
      appId: result.clientId,
      appSecretEnc: this.deps.cipher.encrypt(result.clientSecret, appSecretContext(userId)),
      openId: result.openId,
      unionId: null,
      tenantKey: null,
      name: null,
      avatarUrl: null,
      email: null,
      scope: '',
      accessTokenEnc: null,
      refreshTokenEnc: null,
      keyId: this.deps.cipher.keyId,
      accessExpiresAt: null,
      refreshExpiresAt: null,
    }, now);
    if (outcome.kind === 'linked_elsewhere') {
      await this.deps.appendAudit({ ...audit, action: 'feishu_link_refused', target: userId, details: { method: 'qr_app', reason: 'linked_elsewhere', openId: result.openId, otherUserId: outcome.otherUserId } });
      return 'linked_elsewhere';
    }
    if (outcome.previous) await this.deps.userTokens?.revokeRow(outcome.previous);
    await this.deps.appendAudit({
      ...audit,
      action: outcome.previous ? 'feishu_relink' : 'feishu_link',
      target: userId,
      details: {
        method: 'qr_app',
        openId: result.openId,
        appId: result.clientId,
        tenantBrand: result.tenantBrand,
        keyId: outcome.row.keyId,
        ...(outcome.previous ? { previousOpenId: outcome.previous.openId, previousMethod: outcome.previous.method } : {}),
      },
    });
    return 'ok';
  }

  /** For later slices: the user's own bot app credentials (QR links only). The secret never leaves the hub. */
  async appCredentials(userId: string): Promise<FeishuAppCredentialsResult> {
    if (!this.store) return { kind: 'not_configured' };
    const row = await this.store.getFeishuLink(userId);
    if (!row) return { kind: 'not_linked' };
    if (row.method !== 'qr_app' || !row.appSecretEnc) return { kind: 'not_app_link' };
    if (row.status === 'needs_reauth') return { kind: 'needs_reauth', reason: row.reauthReason };
    try {
      const appSecret = this.deps.cipher.decrypt(row.appSecretEnc, row.keyId, appSecretContext(userId));
      return { kind: 'ok', appId: row.appId, appSecret, openId: row.openId, tenantBrand: row.tenantBrand };
    } catch (error) {
      if (!(error instanceof TokenCipherError)) throw error;
      await this.markNeedsReauth(row, 'key_unavailable', null);
      return { kind: 'needs_reauth', reason: 'key_unavailable' };
    }
  }

  async unlink(user: UserRow, audit: FeishuAuditBase): Promise<FeishuLinkStatusWire> {
    if (!this.store) throw new FeishuLinkError('feishu_not_configured');
    const removed = await this.store.deleteFeishuLink(user.id);
    // Best effort, after the row is gone: an unreachable Feishu never blocks an unlink.
    if (removed) await this.deps.userTokens?.revokeRow(removed);
    if (removed) {
      await this.deps.appendAudit({ ...audit, workspaceId: null, action: 'feishu_unlink', target: user.id, details: { method: removed.method, openId: removed.openId, ...(removed.method === 'qr_app' ? { appId: removed.appId } : { scopes: splitScope(removed.scope) }) } });
    }
    return this.status(user);
  }

  /**
   * The one way hub code obtains a Feishu user token (later slices). Refreshes
   * when the access token is within `FEISHU_REFRESH_SKEW_MS` of expiry; at most
   * one refresh per user is in flight in this process, and the row's revision
   * CAS guards the write. A permanent refusal flips the link to `needs_reauth`
   * once; afterwards this answers `needs_reauth` without calling Feishu.
   */
  /** Feishu refused a token this service handed out: the next call refreshes (QR links). */
  rejectAccessToken(userId: string, accessToken: string): void {
    this.deps.userTokens?.rejectAccessToken(userId, accessToken);
  }

  async userAccessToken(userId: string, requiredScopes: readonly string[] = []): Promise<FeishuUserTokenResult> {
    if (!this.store) return { kind: 'not_configured' };
    const row = await this.store.getFeishuLink(userId);
    if (!row) return this.enabled ? { kind: 'not_linked' } : { kind: 'not_configured' };
    if (row.method === 'qr_app') {
      if (!this.deps.userTokens) return { kind: 'no_user_authorization' };
      const outcome = await this.deps.userTokens.accessToken(userId, requiredScopes);
      return outcome.kind === 'not_linked' ? { kind: 'not_linked' } : outcome;
    }
    if (!this.oauth || !this.client) return { kind: 'needs_reauth', reason: 'app_changed' };
    const granted = new Set(splitScope(row.scope));
    const missing = requiredScopes.filter((scope) => !granted.has(scope));
    const early = await this.precheck(row);
    if (early) return early;
    if (missing.length > 0) return { kind: 'missing_scope', missing };
    if (Date.parse(row.accessExpiresAt ?? '') - this.deps.now().getTime() > FEISHU_REFRESH_SKEW_MS) return this.openAccess(row);
    let pending = this.inflight.get(userId);
    if (!pending) {
      pending = this.refreshOnce(userId).finally(() => this.inflight.delete(userId));
      this.inflight.set(userId, pending);
    }
    return pending;
  }

  /** Terminal states that need no network; flips `needs_reauth` (once) where the row says so. */
  private async precheck(row: FeishuLinkRow): Promise<FeishuUserTokenResult | null> {
    if (row.status === 'needs_reauth') return { kind: 'needs_reauth', reason: row.reauthReason };
    const reason = this.effectiveReauth(row);
    if (reason === undefined) return null;
    await this.markNeedsReauth(row, reason ?? 'refresh_rejected', null);
    return { kind: 'needs_reauth', reason };
  }

  private async openAccess(row: FeishuLinkRow): Promise<FeishuUserTokenResult> {
    if (!row.accessTokenEnc || !row.accessExpiresAt) return { kind: 'no_user_authorization' };
    try {
      const accessToken = this.deps.cipher.decrypt(row.accessTokenEnc, row.keyId, tokenContext(row.userId, 'access'));
      return { kind: 'ok', accessToken, openId: row.openId, expiresAt: row.accessExpiresAt, tenantBrand: row.tenantBrand };
    } catch (error) {
      if (!(error instanceof TokenCipherError)) throw error;
      await this.markNeedsReauth(row, 'key_unavailable', null);
      return { kind: 'needs_reauth', reason: 'key_unavailable' };
    }
  }

  private async refreshOnce(userId: string): Promise<FeishuUserTokenResult> {
    // Re-read inside the lock: a refresh that just finished may already have rotated the row.
    const row = await this.store!.getFeishuLink(userId);
    if (!row) return { kind: 'not_linked' };
    const early = await this.precheck(row);
    if (early) return early;
    if (Date.parse(row.accessExpiresAt ?? '') - this.deps.now().getTime() > FEISHU_REFRESH_SKEW_MS) return this.openAccess(row);
    if (!row.refreshTokenEnc) {
      // No refresh token (offline_access not granted): usable until the access token expires.
      if (Date.parse(row.accessExpiresAt ?? '') > this.deps.now().getTime()) return this.openAccess(row);
      await this.markNeedsReauth(row, 'refresh_expired', null);
      return { kind: 'needs_reauth', reason: 'refresh_expired' };
    }
    let refreshToken: string;
    try {
      refreshToken = this.deps.cipher.decrypt(row.refreshTokenEnc, row.keyId, tokenContext(row.userId, 'refresh'));
    } catch (error) {
      if (!(error instanceof TokenCipherError)) throw error;
      await this.markNeedsReauth(row, 'key_unavailable', null);
      return { kind: 'needs_reauth', reason: 'key_unavailable' };
    }
    let tokens: FeishuTokenSet;
    try {
      tokens = await this.client!.refresh(refreshToken);
    } catch (error) {
      if (error instanceof FeishuApiError && error.permanent) {
        await this.markNeedsReauth(row, 'refresh_rejected', error.feishuCode);
        return { kind: 'needs_reauth', reason: 'refresh_rejected' };
      }
      if (error instanceof FeishuApiError || error instanceof FeishuUnavailableError) {
        this.deps.log(`[od-hub] feishu refresh transient failure user=${userId} ${error instanceof FeishuApiError ? `http=${error.httpStatus} code=${error.feishuCode ?? 'none'}` : `reason=${error.reason}`}`);
        return { kind: 'unavailable' };
      }
      throw error;
    }
    const now = this.deps.now();
    const updated = await this.store!.updateFeishuLinkTokens(userId, row.revision, {
      accessTokenEnc: this.deps.cipher.encrypt(tokens.accessToken, tokenContext(userId, 'access')),
      // Rotation: Feishu invalidated the old refresh token the moment it answered.
      refreshTokenEnc: tokens.refreshToken ? this.deps.cipher.encrypt(tokens.refreshToken, tokenContext(userId, 'refresh')) : null,
      keyId: this.deps.cipher.keyId,
      accessExpiresAt: plusSeconds(now, tokens.expiresIn),
      refreshExpiresAt: tokens.refreshToken && tokens.refreshExpiresIn !== null ? plusSeconds(now, tokens.refreshExpiresIn) : null,
      scope: tokens.scope ?? row.scope,
    }, now);
    if (!updated) {
      // Unlinked or relinked while Feishu answered: the fresh tokens belong to nobody now.
      const current = await this.store!.getFeishuLink(userId);
      if (!current) return { kind: 'not_linked' };
      return this.openAccess(current);
    }
    return { kind: 'ok', accessToken: tokens.accessToken, openId: updated.openId, expiresAt: updated.accessExpiresAt ?? '', tenantBrand: updated.tenantBrand };
  }

  private async markNeedsReauth(row: FeishuLinkRow, reason: FeishuReauthReason, feishuCode: number | null): Promise<void> {
    const marked = await this.store!.markFeishuLinkNeedsReauth(row.userId, row.revision, reason, this.deps.now());
    if (!marked) return;
    this.deps.log(`[od-hub] feishu link needs re-authorization user=${row.userId} reason=${reason}${feishuCode !== null ? ` code=${feishuCode}` : ''}`);
    await this.deps.appendAudit({
      actorUserId: row.userId,
      workspaceId: null,
      action: 'feishu_refresh_failed',
      target: row.userId,
      details: { reason, feishuCode, openId: row.openId },
    });
  }
}
