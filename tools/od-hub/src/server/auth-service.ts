import { randomBytes } from 'node:crypto';

import type { HubConfig } from './config.js';
import { GitLabHttpError, GitLabTokenError, type GitLabClient, type GitLabUser } from './gitlab.js';
import { hashApiKey } from './ids.js';
import { mintSecret, pkceChallenge, secretEquals } from './oauth-secrets.js';
import type { TokenCipher } from './token-cipher.js';
import type { ApiKeyRow, DeviceAuthRow, HubStore, UserRow } from './store.js';

/**
 * The one GitLab scope requested by device login, browser login and reconnect.
 * `write_repository` is required by per-user clone/push flows.
 */
export const DEVICE_SCOPE = 'read_user api write_repository';
/** The scopes a grant must carry to be F14-ready (order-independent). */
const REQUIRED_SCOPES = ['api', 'write_repository'] as const;

/** Space-separated scope string → deduplicated, sorted list (wire shape of `/me.gitlab.scope`). */
export function parseScope(scope: string | null | undefined): string[] {
  if (!scope) return [];
  return [...new Set(scope.split(/\s+/).filter((s) => s.length > 0))].sort();
}

/**
 * A3 — the ONE sufficiency rule. The daemon and the web trust this boolean and
 * never re-derive it from the scope list.
 */
export function scopeSufficient(scope: string | null | undefined): boolean {
  const granted = new Set(parseScope(scope));
  return REQUIRED_SCOPES.every((s) => granted.has(s));
}
const DEFAULT_DEVICE_INTERVAL_S = 5;
const DEFAULT_DEVICE_EXPIRES_S = 600;
/** Hub device codes are 32 random bytes as base64url (43 chars); anything else is rejected before the store is consulted. */
const DEVICE_CODE_BYTES = 32;
export const DEVICE_CODE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
/** Refresh a little before GitLab's own deadline so an in-flight request never races expiry. */
const ACCESS_TOKEN_SKEW_MS = 30_000;
/** F10b: a browser-login code is exchangeable for five minutes, fixed (not an env knob). */
export const BROWSER_CODE_TTL_MS = 300_000;
/** RFC 7636 §4.1 code_verifier alphabet and length. */
export const CODE_VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;
/** Consumed browser_sessions rows are swept this long after they expired (opportunistic, on the next issue). */
const BROWSER_SESSION_RETENTION_MS = 3_600_000;

export interface DeviceStart {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string | null;
  interval: number;
  expiresIn: number;
}

/** Native Hub login result returned to the Design Loom client. */
export interface LoginResult {
  controlKey: string;
  runtimeKey: string;
  apiUrl: string;
  linkUrl: string;
  user: { id: string; email: string; name: string; image: string | null };
}

export type BrowserExchangeOutcome =
  /** Unknown, expired, redirect mismatch, or PKCE mismatch: deliberately one answer (no existence oracle). */
  | { kind: 'invalid_grant' }
  /** The code was already spent (by a success or by an earlier failed attempt). */
  | { kind: 'consumed' }
  | { kind: 'success'; result: LoginResult };

export type DevicePollOutcome =
  | { kind: 'pending' }
  | { kind: 'slow_down' }
  | { kind: 'denied' }
  | { kind: 'expired' }
  | { kind: 'unknown_device' }
  | { kind: 'success'; result: LoginResult };

/** Thrown by `ensureGitLabAccess` when the refresh token no longer works; the caller has already been revoked. */
export class GitLabSessionRevokedError extends Error {
  constructor(readonly userId: string, cause: unknown) {
    super(`GitLab session for ${userId} could not be refreshed`, { cause });
  }
}

/**
 * Thrown when GitLab could not be reached (or answered 5xx) while a token had
 * to be refreshed. The user's keys and grant are untouched; the request should
 * fail transiently (503) and the next one retries the refresh.
 */
export class GitLabUnavailableError extends Error {
  constructor(readonly userId: string, cause: unknown) {
    super(`GitLab refresh for ${userId} failed transiently: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

/**
 * A refresh is *rejected* only when GitLab itself says the grant is dead:
 * an OAuth error response (HTTP 400/401 — invalid_grant, invalid_token,
 * invalid_client, ...). Timeouts, connection errors, and 5xx are transient.
 */
export function isRefreshRejected(error: unknown): boolean {
  if (error instanceof GitLabTokenError) return error.status === 400 || error.status === 401;
  if (error instanceof GitLabHttpError) return error.status === 400 || error.status === 401;
  return false;
}

export class GitLabNotConfiguredError extends Error {
  constructor() {
    super('GitLab OAuth is not configured (GITLAB_URL / GITLAB_OAUTH_CLIENT_ID)');
  }
}

/**
 * F14b: which surface caused a `session_revoked` row — a plain GitLab-backed
 * route (`access`) or a token lease (`lease`). Audit-only; behaviour is identical.
 */
export type RevokeTrigger = 'access' | 'lease' | 'sweep';

/** GitLab user states that mean "no longer allowed in" (ci-agent's whitelist; anything else is not acted on). */
export const KNOWN_INACTIVE_GITLAB_STATES: readonly string[] = ['blocked', 'blocked_pending_approval', 'deactivated', 'ldap_blocked', 'banned'];

/**
 * P1 owner-standing hooks: what else follows an owner's GitLab standing.
 * `blocked` runs when the hub revokes a user's session because GitLab refused
 * their grant; `restored` runs on every fresh grant (sign-in or refresh).
 */
export interface OwnerStandingHooks {
  blocked(userId: string, via: string): Promise<unknown>;
  restored(userId: string): Promise<unknown>;
}

interface RefreshMode {
  force: boolean;
  unless?: string;
  trigger: RevokeTrigger;
}

export interface AuthServiceOptions {
  store: HubStore;
  gitlab: GitLabClient | null;
  cipher: TokenCipher;
  config: HubConfig;
  now?: () => Date;
  log?: (line: string) => void;
}

/**
 * Login/token lifecycle (PLAN §5.1, §5.3): hub-minted device codes mapped to
 * GitLab device codes, encrypted GitLab grants, `odc_`/`odr_` key issuance, and
 * silent refresh serialized per user.
 */
export class AuthService {
  private readonly store: HubStore;
  private readonly gitlab: GitLabClient | null;
  private readonly cipher: TokenCipher;
  private readonly config: HubConfig;
  private readonly now: () => Date;
  private readonly log: (line: string) => void;
  /** Per-user refresh lock: the SQLite/memory stores are single-process, so an in-process mutex is the `SELECT ... FOR UPDATE` equivalent. */
  private readonly refreshLocks = new Map<string, Promise<string>>();
  /**
   * F14b: tail (last 4 chars, never the token) of the access token the most
   * recent successful refresh REPLACED, per user. A lease that read the grant
   * after a concurrent rotation landed but still reports the pre-rotation tail
   * made the same claim as the lease that rotated it; this lets it be answered
   * `matched` with the shared outcome instead of a spurious `stale`.
   */
  private readonly rotatedFromTail = new Map<string, string>();
  private ownerHooks: OwnerStandingHooks | null = null;

  constructor(options: AuthServiceOptions) {
    this.store = options.store;
    this.gitlab = options.gitlab;
    this.cipher = options.cipher;
    this.config = options.config;
    this.now = options.now ?? (() => new Date());
    this.log = options.log ?? (() => {});
  }

  get enabled(): boolean {
    return this.gitlab !== null;
  }

  /** Wired once by the server (credential scopes follow the owner's standing). */
  setOwnerStandingHooks(hooks: OwnerStandingHooks): void {
    this.ownerHooks = hooks;
  }

  /**
   * GitLab says the account is blocked (owner sweep): end the hub session the
   * same way a refused refresh does — keys revoked, grant dropped, login
   * files and credentials fail closed until the owner signs in again.
   */
  async endBlockedSession(userId: string): Promise<void> {
    await this.revokeUserSession(userId, new Error('gitlab account blocked'), 'sweep');
  }

  /**
   * Where a credential owner stands upstream, for the owner sweep. Only a
   * sure answer is `blocked` / `deleted`: no hub user row → `deleted`;
   * GitLab refused the user's grant on refresh (the session is revoked as
   * usual) or answered 403 / a known inactive state → `blocked`. No grant,
   * GitLab unreachable or an unknown state → `unknown` (fail-open: the
   * sweep retries next round).
   */
  async ownerStanding(userId: string): Promise<'active' | 'blocked' | 'deleted' | 'unknown'> {
    const user = await this.store.getUser(userId);
    if (!user) return 'deleted';
    if (!this.gitlab) return 'unknown';
    let token: string | null;
    try {
      token = (await this.ensureGitLabAccessDetailed(user, 'sweep'))?.token ?? null;
    } catch (error) {
      return error instanceof GitLabSessionRevokedError ? 'blocked' : 'unknown';
    }
    if (!token) return 'unknown';
    const stateOf = (me: GitLabUser) => (me.state === 'active' || me.state === undefined ? 'active' : KNOWN_INACTIVE_GITLAB_STATES.includes(me.state) ? 'blocked' : 'unknown');
    try {
      return stateOf(await this.gitlab.getCurrentUser(token));
    } catch (error) {
      if (!(error instanceof GitLabHttpError)) return 'unknown';
      if (error.status === 403) return 'blocked';
      if (error.status !== 401) return 'unknown';
      try {
        return stateOf(await this.gitlab.getCurrentUser(await this.handleRejectedToken(user, token, 'sweep')));
      } catch (retry) {
        if (retry instanceof GitLabSessionRevokedError) return 'blocked';
        return retry instanceof GitLabHttpError && retry.status === 403 ? 'blocked' : 'unknown';
      }
    }
  }

  private requireGitLab(): GitLabClient {
    if (!this.gitlab) throw new GitLabNotConfiguredError();
    return this.gitlab;
  }

  // ---- device flow ---------------------------------------------------------------

  async startDevice(): Promise<DeviceStart> {
    const gitlab = this.requireGitLab();
    const upstream = await gitlab.authorizeDevice({ scope: DEVICE_SCOPE });
    const now = this.now();
    const interval = Number.isInteger(upstream.interval) && upstream.interval! > 0 ? upstream.interval! : DEFAULT_DEVICE_INTERVAL_S;
    const expiresIn = Number.isInteger(upstream.expires_in) && upstream.expires_in > 0 ? upstream.expires_in : DEFAULT_DEVICE_EXPIRES_S;
    // 32 random bytes (256-bit): the CLI holds this, the store only its hash,
    // and GitLab's own device_code is sealed with the token cipher.
    const deviceCode = randomBytes(DEVICE_CODE_BYTES).toString('base64url');
    const row: DeviceAuthRow = {
      deviceCodeHash: hashApiKey(deviceCode),
      userCode: upstream.user_code,
      gitlabDeviceCodeEnc: this.cipher.encrypt(upstream.device_code),
      keyId: this.cipher.keyId,
      verificationUri: upstream.verification_uri,
      verificationUriComplete: upstream.verification_uri_complete ?? null,
      intervalS: interval,
      status: 'pending',
      userId: null,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + expiresIn * 1000).toISOString(),
      lastPolledAt: null,
    };
    await this.store.createDeviceAuth(row);
    return {
      deviceCode,
      userCode: row.userCode,
      verificationUri: row.verificationUri,
      verificationUriComplete: row.verificationUriComplete,
      interval,
      expiresIn,
    };
  }

  async pollDevice(deviceCode: string, request: { apiUrl: string; ip?: string | null; userAgent?: string | null }): Promise<DevicePollOutcome> {
    const gitlab = this.requireGitLab();
    if (!DEVICE_CODE_PATTERN.test(deviceCode)) return { kind: 'unknown_device' };
    const hash = hashApiKey(deviceCode);
    const row = await this.store.getDeviceAuth(hash);
    if (!row) return { kind: 'unknown_device' };
    const now = this.now();
    if (row.status === 'denied') return { kind: 'denied' };
    if (row.status === 'expired' || row.status === 'complete' || Date.parse(row.expiresAt) <= now.getTime()) {
      // A completed code is single-use: replaying it after success is treated like expiry.
      if (row.status !== 'expired') await this.store.updateDeviceAuth(hash, { status: 'expired' });
      return { kind: 'expired' };
    }
    // Hub-side pacing (RFC 8628 §3.5): a client polling faster than half the
    // interval is told to slow down before GitLab has to.
    if (row.lastPolledAt && now.getTime() - Date.parse(row.lastPolledAt) < (row.intervalS * 1000) / 2) {
      return { kind: 'slow_down' };
    }
    await this.store.updateDeviceAuth(hash, { lastPolledAt: now.toISOString() });

    let gitlabDeviceCode: string;
    try {
      gitlabDeviceCode = this.cipher.decrypt(row.gitlabDeviceCodeEnc, row.keyId);
    } catch {
      // Cipher key rotated or ephemeral key lost mid-login: the pending row is unusable.
      await this.store.updateDeviceAuth(hash, { status: 'expired' });
      return { kind: 'expired' };
    }
    let token;
    try {
      token = await gitlab.pollDeviceToken({ deviceCode: gitlabDeviceCode });
    } catch (error) {
      if (error instanceof GitLabTokenError) {
        switch (error.code) {
          case 'authorization_pending':
            return { kind: 'pending' };
          case 'slow_down':
            await this.store.updateDeviceAuth(hash, { intervalS: row.intervalS + 5 });
            return { kind: 'slow_down' };
          case 'access_denied':
            await this.store.updateDeviceAuth(hash, { status: 'denied' });
            return { kind: 'denied' };
          case 'expired_token':
            await this.store.updateDeviceAuth(hash, { status: 'expired' });
            return { kind: 'expired' };
          default:
            throw error;
        }
      }
      throw error;
    }

    const gitlabUser = await gitlab.getCurrentUser(token.access_token);
    const user = await this.upsertGitLabUser(gitlabUser);
    await this.storeGrant(user.id, token.access_token, token.refresh_token ?? null, token.expires_in, token.scope);
    const expiresAt = new Date(now.getTime() + this.config.controlKeyTtlMs).toISOString();
    const deviceLabel = request.userAgent ?? null;
    const control = await this.store.issueApiKey({ userId: user.id, kind: 'control', deviceLabel, expiresAt });
    const runtime = await this.store.issueApiKey({ userId: user.id, kind: 'runtime', deviceLabel, expiresAt });
    await this.store.updateDeviceAuth(hash, { status: 'complete', userId: user.id });
    await this.store.appendAudit({
      actorUserId: user.id,
      action: 'login',
      target: control.apiKey.id,
      ip: request.ip ?? null,
      userAgent: request.userAgent ?? null,
      details: { runtimeKeyId: runtime.apiKey.id },
    });
    const apiUrl = this.config.publicUrl ?? request.apiUrl;
    return {
      kind: 'success',
      result: {
        controlKey: control.secret,
        runtimeKey: runtime.secret,
        apiUrl,
        linkUrl: this.config.llmGatewayUrl ?? apiUrl,
        user: { id: user.id, email: user.email, name: user.name, image: user.avatarUrl },
      },
    };
  }

  // ---- browser authorization-code flow ---------------------------------------------------

  /** `authorizationUrl` for browser sign-in; scope is the same as device login. */
  browserAuthorizationUrl(input: { redirectUri: string; state: string; codeChallenge: string }): string {
    return this.requireGitLab().authorizationUrl({ ...input, scope: DEVICE_SCOPE });
  }

  /**
   * Finish a browser login: exchange the code, upsert the GitLab user, store
   * the grant. No API keys are minted here; the daemon branch mints them at
   * `exchangeBrowserSession`, never at the callback.
   */
  async completeBrowserLogin(input: { code: string; redirectUri: string; codeVerifier: string }): Promise<UserRow> {
    const gitlab = this.requireGitLab();
    const token = await gitlab.exchangeAuthorizationCode(input);
    const gitlabUser = await gitlab.getCurrentUser(token.access_token);
    const user = await this.upsertGitLabUser(gitlabUser);
    await this.storeGrant(user.id, token.access_token, token.refresh_token ?? null, token.expires_in, token.scope);
    return user;
  }

  /**
   * F14a reconsent: exchange the code and widen `expectedUserId`'s grant —
   * but only after the proven GitLab account is verified to be that user.
   * Invariant: a foreign token is never persisted and no user row is touched
   * on mismatch. A consent link is an unauthenticated GET, so whoever opens it
   * must not be able to move their own (or the requester's) grant around.
   */
  async completeReconsent(
    input: { code: string; redirectUri: string; codeVerifier: string; expectedUserId: string },
  ): Promise<{ ok: true; user: UserRow } | { ok: false; provenUserId: string }> {
    const gitlab = this.requireGitLab();
    const token = await gitlab.exchangeAuthorizationCode(input);
    const gitlabUser = await gitlab.getCurrentUser(token.access_token);
    if (String(gitlabUser.id) !== input.expectedUserId) return { ok: false, provenUserId: String(gitlabUser.id) };
    const user = await this.upsertGitLabUser(gitlabUser);
    await this.storeGrant(user.id, token.access_token, token.refresh_token ?? null, token.expires_in, token.scope);
    return { ok: true, user };
  }

  // ---- daemon browser login (F10b) -----------------------------------------------------

  /**
   * Callback side of a daemon login: mint the one-time code the browser will
   * carry to the daemon and persist only its hash plus the daemon's PKCE
   * challenge. No keys exist yet; a leaked code alone mints nothing (I3).
   */
  async issueBrowserSession(user: UserRow, daemon: { redirectUri: string; codeChallenge: string; deviceLabel: string }): Promise<{ code: string; expiresAt: string }> {
    const now = this.now();
    const code = mintSecret();
    const expiresAt = new Date(now.getTime() + BROWSER_CODE_TTL_MS).toISOString();
    await this.store.createBrowserSession({
      codeHash: hashApiKey(code),
      codeChallenge: daemon.codeChallenge,
      userId: user.id,
      redirectUri: daemon.redirectUri,
      deviceLabel: daemon.deviceLabel,
      createdAt: now.toISOString(),
      expiresAt,
    });
    // Opportunistic sweep of long-dead rows; failure here must not fail the login.
    await this.store.purgeBrowserSessions(new Date(now.getTime() - BROWSER_SESSION_RETENTION_MS)).catch((error: unknown) => {
      this.log(`[od-hub] browser session purge failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    return { code, expiresAt };
  }

  /**
   * Exchange side: burn the code on first touch (whatever the outcome), check
   * the redirect and the daemon's PKCE verifier, then mint one control + one
   * runtime key and record their ids on the session row together with the
   * `session_issued` audit — one transaction, so the linkage sibling
   * revocation relies on is never half-written.
   */
  async exchangeBrowserSession(input: {
    code: string;
    codeVerifier: string;
    redirectUri?: string;
    apiUrl: string;
    ip: string | null;
    userAgent: string | null;
  }): Promise<BrowserExchangeOutcome> {
    const now = this.now();
    const hash = hashApiKey(input.code);
    const outcome = await this.store.consumeBrowserSession(hash, now);
    if (outcome.kind === 'not_found' || outcome.kind === 'expired') return { kind: 'invalid_grant' };
    if (outcome.kind === 'already_consumed') return { kind: 'consumed' };
    const row = outcome.row;
    const redirectOrigin = safeOrigin(row.redirectUri);
    const reject = async (reason: 'pkce_mismatch' | 'redirect_mismatch'): Promise<BrowserExchangeOutcome> => {
      await this.store.finishBrowserSession(hash, {
        kind: reason,
        effects: {
          audit: [{
            actorUserId: row.userId,
            action: 'session_exchange_rejected',
            target: null,
            ip: input.ip,
            userAgent: input.userAgent,
            details: { reason, redirectOrigin },
          }],
        },
      });
      return { kind: 'invalid_grant' };
    };
    // The stored value is the WHATWG-normalised href from authorize; compare
    // like with like so `:443`, upper-case hosts or `127.1` do not burn the
    // code on a spurious mismatch. An unparseable value is a mismatch.
    if (input.redirectUri !== undefined && normalizedHref(input.redirectUri) !== row.redirectUri) return reject('redirect_mismatch');
    if (!secretEquals(pkceChallenge(input.codeVerifier), row.codeChallenge)) return reject('pkce_mismatch');

    const expiresAt = new Date(now.getTime() + this.config.controlKeyTtlMs).toISOString();
    const control = await this.store.issueApiKey({ userId: row.userId, kind: 'control', deviceLabel: row.deviceLabel, expiresAt });
    const runtime = await this.store.issueApiKey({ userId: row.userId, kind: 'runtime', deviceLabel: row.deviceLabel, expiresAt });
    try {
      await this.store.finishBrowserSession(hash, {
        kind: 'exchanged',
        controlKeyId: control.apiKey.id,
        runtimeKeyId: runtime.apiKey.id,
        effects: {
          audit: [{
            actorUserId: row.userId,
            action: 'session_issued',
            target: control.apiKey.id,
            ip: input.ip,
            userAgent: input.userAgent,
            // Ids and origin only: never a key secret, the code, or a hash of it (I11).
            details: { controlKeyId: control.apiKey.id, runtimeKeyId: runtime.apiKey.id, deviceLabel: row.deviceLabel, redirectOrigin },
          }],
        },
      });
    } catch (error) {
      // The code is already burned; two live keys nobody was told about must
      // not survive a half-finished exchange. Revoke both, then surface the error.
      await Promise.allSettled([
        this.store.revokeApiKey(control.secret, now),
        this.store.revokeApiKey(runtime.secret, now),
      ]);
      throw error;
    }
    const user = await this.store.getUser(row.userId);
    if (!user) throw new Error(`browser session user ${row.userId} vanished`);
    const apiUrl = this.config.publicUrl ?? input.apiUrl;
    return {
      kind: 'success',
      result: {
        controlKey: control.secret,
        runtimeKey: runtime.secret,
        apiUrl,
        linkUrl: this.config.llmGatewayUrl ?? apiUrl,
        user: { id: user.id, email: user.email, name: user.name, image: user.avatarUrl },
      },
    };
  }

  /** `DELETE /me/keys/:id`: revoke one own key (plus its browser-session sibling); one `key_revoked` audit per row. */
  async revokeOwnKey(userId: string, keyId: string, request: { ip: string | null; userAgent: string | null }): Promise<ApiKeyRow[]> {
    return this.store.revokeApiKeyById(userId, keyId, this.now(), (row, sibling) => ({
      audit: [{
        actorUserId: userId,
        action: 'key_revoked',
        target: row.id,
        ip: request.ip,
        userAgent: request.userAgent,
        details: { id: row.id, kind: row.kind, by: 'self', sibling },
      }],
    }));
  }

  /** PLAN §3.1: private email falls back to public_email, then `<username>@<gitlab-host>`. */
  emailFor(gitlabUser: GitLabUser): string {
    const direct = gitlabUser.email?.trim();
    if (direct) return direct;
    const pub = gitlabUser.public_email?.trim();
    if (pub) return pub;
    const host = this.config.gitlabUrl ? new URL(this.config.gitlabUrl).hostname : 'gitlab.local';
    return `${gitlabUser.username}@${host}`;
  }

  private async upsertGitLabUser(gitlabUser: GitLabUser): Promise<UserRow> {
    return this.store.upsertUser({
      id: String(gitlabUser.id),
      gitlabId: gitlabUser.id,
      gitlabUsername: gitlabUser.username,
      email: this.emailFor(gitlabUser),
      name: gitlabUser.name?.trim() || gitlabUser.username,
      avatarUrl: gitlabUser.avatar_url?.trim() || null,
    });
  }

  /** A1: `scope` is whatever GitLab said on this exchange; callers that refresh pass the stored scope when the response omits it. */
  private async storeGrant(userId: string, accessToken: string, refreshToken: string | null, expiresIn: number | undefined, scope: string | null | undefined): Promise<void> {
    const now = this.now();
    // A fresh grant proves the owner is back in good standing: lift `owner_blocked` (M9).
    for (const meta of await this.store.setUserCredentialFilesDisabledForUser(userId, null)) {
      await this.store.appendAudit({
        actorUserId: userId,
        action: 'login_file_enabled',
        target: `${meta.agent}/${meta.fileKey}`,
        details: { agent: meta.agent, fileKey: meta.fileKey, previousReason: 'owner_blocked' },
      });
    }
    await this.ownerHooks?.restored(userId);
    await this.store.putOAuthGrant({
      userId,
      accessTokenEnc: this.cipher.encrypt(accessToken),
      refreshTokenEnc: refreshToken ? this.cipher.encrypt(refreshToken) : null,
      keyId: this.cipher.keyId,
      accessExpiresAt: typeof expiresIn === 'number' && expiresIn > 0 ? new Date(now.getTime() + expiresIn * 1000).toISOString() : null,
      updatedAt: now.toISOString(),
      scope: scope?.trim() ? scope.trim() : null,
    });
  }

  /** F14a: what `/me.gitlab` reports about the user's grant; never the token. */
  async gitlabAccessSummary(user: UserRow): Promise<{ scope: string[]; scopeSufficient: boolean }> {
    const grant = await this.store.getOAuthGrant(user.id);
    return { scope: parseScope(grant?.scope), scopeSufficient: scopeSufficient(grant?.scope) };
  }

  // ---- token lifecycle ----------------------------------------------------------------

  /**
   * Return a usable GitLab access token for the user, refreshing if expired.
   * Serialized per user so concurrent daemon requests trigger one refresh.
   * Returns null when the user has no GitLab grant at all (dev-seed accounts).
   * Throws GitLabSessionRevokedError after revoking every key of the user when
   * GitLab rejects the refresh (PLAN §5.3), and GitLabUnavailableError — keys
   * intact — when GitLab could not be reached.
   */
  async ensureGitLabAccess(user: UserRow): Promise<string | null> {
    const outcome = await this.ensureGitLabAccessDetailed(user, 'access');
    return outcome ? outcome.token : null;
  }

  /**
   * F14b: same as `ensureGitLabAccess` but also reports whether a refresh
   * happened (the lease audit row records `refreshed:'expiry'`) and which
   * surface triggered a revocation. Only `gitlab-token-lease.ts` needs the
   * detail; every other route keeps the boolean-free contract above.
   */
  async ensureGitLabAccessDetailed(user: UserRow, trigger: RevokeTrigger): Promise<{ token: string; refreshed: boolean } | null> {
    const grant = await this.store.getOAuthGrant(user.id);
    if (!grant) return null;
    const now = this.now().getTime();
    const fresh = !grant.accessExpiresAt || Date.parse(grant.accessExpiresAt) - ACCESS_TOKEN_SKEW_MS > now;
    if (fresh) {
      try {
        return { token: this.cipher.decrypt(grant.accessTokenEnc, grant.keyId), refreshed: false };
      } catch (error) {
        // Key rotated or ephemeral key lost on restart: the grant is unusable.
        await this.revokeUserSession(user.id, error, trigger);
        throw new GitLabSessionRevokedError(user.id, error);
      }
    }
    return { token: await this.lockedRefresh(user.id, { force: false, trigger }), refreshed: true };
  }

  /**
   * GitLab answered 401 to an API call made with `rejectedToken` although the
   * hub still considered it valid (revoked server-side, clock skew, ...).
   * Refresh once under the per-user lock and return the new token; when the
   * refresh itself is rejected the user is revoked (GitLabSessionRevokedError).
   * A concurrent refresh that already replaced the token is reused, not repeated.
   */
  async handleRejectedToken(user: UserRow, rejectedToken: string, trigger: RevokeTrigger = 'access'): Promise<string> {
    return (await this.handleRejectedTokenDetailed(user, rejectedToken, trigger)).token;
  }

  /**
   * F14b: `handleRejectedToken` plus `started` — true when THIS call created
   * the refresh task, false when it joined one already in flight. The lease
   * limiter charges a forced-refresh credit only to the starter, so N
   * concurrent matched leases spend one credit for one GitLab call.
   */
  async handleRejectedTokenDetailed(user: UserRow, rejectedToken: string, trigger: RevokeTrigger): Promise<{ token: string; started: boolean }> {
    const grant = await this.store.getOAuthGrant(user.id);
    if (!grant) throw new GitLabSessionRevokedError(user.id, new Error('grant vanished'));
    const started = !this.refreshLocks.has(user.id);
    const token = await this.lockedRefresh(user.id, { force: true, unless: rejectedToken, trigger });
    return { token, started };
  }

  /**
   * F14b: did the latest successful refresh for `userId` replace a token whose
   * last four characters are `tail`? Only the most recent rotation is kept, so
   * a tail two rotations old is (correctly) not recognised.
   */
  wasRotatedFrom(userId: string, tail: string): boolean {
    return tail !== '' && this.rotatedFromTail.get(userId) === tail;
  }

  private lockedRefresh(userId: string, mode: RefreshMode): Promise<string> {
    const inFlight = this.refreshLocks.get(userId);
    if (inFlight) return inFlight;
    const task = this.refresh(userId, mode).finally(() => {
      this.refreshLocks.delete(userId);
    });
    this.refreshLocks.set(userId, task);
    return task;
  }

  private async refresh(userId: string, mode: RefreshMode): Promise<string> {
    const gitlab = this.requireGitLab();
    // Re-read under the lock: a previous holder may have refreshed already.
    const grant = await this.store.getOAuthGrant(userId);
    if (!grant) throw new GitLabSessionRevokedError(userId, new Error('grant vanished'));
    const now = this.now().getTime();
    const stillFresh = !!grant.accessExpiresAt && Date.parse(grant.accessExpiresAt) - ACCESS_TOKEN_SKEW_MS > now;
    let previous: string | null = null;
    if (stillFresh || mode.force) {
      let current: string | null = null;
      try {
        current = this.cipher.decrypt(grant.accessTokenEnc, grant.keyId);
      } catch (error) {
        await this.revokeUserSession(userId, error, mode.trigger);
        throw new GitLabSessionRevokedError(userId, error);
      }
      // Forced (token rejected upstream): skip the refresh only if someone else already rotated it.
      if (!mode.force || (mode.unless !== undefined && current !== mode.unless)) return current;
      previous = current;
    } else {
      // Expiry refresh: remember what we are replacing too (an undecryptable
      // row is handled by the decrypt path above on the next forced call).
      try {
        previous = this.cipher.decrypt(grant.accessTokenEnc, grant.keyId);
      } catch {
        previous = null;
      }
    }
    let refreshToken: string;
    try {
      if (!grant.refreshTokenEnc) throw new Error('no refresh token');
      refreshToken = this.cipher.decrypt(grant.refreshTokenEnc, grant.keyId);
    } catch (error) {
      await this.revokeUserSession(userId, error, mode.trigger);
      throw new GitLabSessionRevokedError(userId, error);
    }
    let token;
    try {
      token = await gitlab.refreshToken({ refreshToken });
    } catch (error) {
      if (isRefreshRejected(error)) {
        await this.revokeUserSession(userId, error, mode.trigger);
        throw new GitLabSessionRevokedError(userId, error);
      }
      // Transport error, timeout, or GitLab 5xx: keep the keys and the grant;
      // the caller fails this request transiently and the next one retries.
      this.log(`[od-hub] GitLab refresh for user ${userId} failed transiently: ${error instanceof Error ? error.message : String(error)}`);
      throw new GitLabUnavailableError(userId, error);
    }
    // A refresh response without `scope` keeps the stored one rather than nulling it.
    await this.storeGrant(userId, token.access_token, token.refresh_token ?? refreshToken, token.expires_in, token.scope ?? grant.scope);
    if (previous !== null && previous !== token.access_token) this.rotatedFromTail.set(userId, previous.length >= 8 ? previous.slice(-4) : '');
    return token.access_token;
  }

  private async revokeUserSession(userId: string, cause: unknown, trigger: RevokeTrigger = 'access'): Promise<void> {
    const revoked = await this.store.revokeAllUserKeys(userId, this.now());
    await this.store.deleteOAuthGrant(userId);
    this.rotatedFromTail.delete(userId);
    // F15 G7 (M9): the owner is no longer in good standing upstream — every
    // login file of theirs fails closed until they sign in again. The rows
    // stay (the owner keeps the bytes); reveal and odr_ write-back refuse them.
    for (const meta of await this.store.setUserCredentialFilesDisabledForUser(userId, 'owner_blocked')) {
      await this.store.appendAudit({
        actorUserId: userId,
        action: 'login_file_disabled',
        target: `${meta.agent}/${meta.fileKey}`,
        details: { agent: meta.agent, fileKey: meta.fileKey, reason: 'owner_blocked', trigger },
      });
    }
    // P1: the owner's credentials (bound to projects / workspaces / system) fail closed too.
    await this.ownerHooks?.blocked(userId, `session_revoked:${trigger}`);
    await this.store.appendAudit({
      actorUserId: userId,
      action: 'session_revoked',
      details: { reason: 'gitlab_refresh_failed', trigger, revokedKeys: revoked, cause: cause instanceof Error ? cause.message : String(cause) },
    });
    this.log(`[od-hub] revoked ${revoked} key(s) for user ${userId}: GitLab refresh failed`);
  }

  async revokeKey(secret: string, actorUserId: string): Promise<void> {
    await this.store.revokeApiKey(secret, this.now());
    await this.store.appendAudit({ actorUserId, action: 'logout' });
  }
}

/** Origin of a stored redirect URI for audit rows; the row was validated at authorize time, so this cannot realistically throw. */
function normalizedHref(uri: string): string | null {
  try {
    return new URL(uri).href;
  } catch {
    return null;
  }
}

function safeOrigin(uri: string): string {
  try {
    return new URL(uri).origin;
  } catch {
    return 'invalid';
  }
}
