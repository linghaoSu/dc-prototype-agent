import {
  authCookieName, DESIGN_LOOM_PRODUCT, HUB_CONSOLE_COOKIE_NAME, HUB_OAUTH_COOKIE_NAME, parseAuthCookieSuffix,
  isFeishuAuthorizationExtension,
  type NativeHubCapabilitiesResponse,
} from '@open-design/contracts';
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { pipeline } from 'node:stream/promises';

import {
  DEVICE_FLOW_PENDING_STATUS,
  DEVICE_FLOW_SLOW_DOWN_STATUS,
  HUB_CAPABILITIES,
  HUB_NATIVE_CAPABILITIES,
  INVOCATION_SOURCE_HEADER,
  HUB_HEARTBEAT_INTERVAL_MS,
  NOT_SUPPORTED_CODE,
  SSE_EVENT_HEARTBEAT,
  SSE_EVENT_READY,
  WORKSPACE_HEADER,
  WORKSPACE_ID_PATTERN,
} from '../shared/wire.js';
import { auditVisibilityFor, encodeAuditCursor, parseAuditQueryParams, toAuditWire } from './audit-query.js';
import { AuthService, CODE_VERIFIER_PATTERN, DEVICE_SCOPE, GitLabNotConfiguredError, GitLabSessionRevokedError, GitLabUnavailableError } from './auth-service.js';
import { BlobDigestMismatchError, BlobStore, BlobTooLargeError } from './blob-store.js';
import { CollabService, CollabServiceError } from './collab-service.js';
import { parseHubConfig, type HubConfig } from './config.js';
import { isAllowedDaemonRedirect } from './daemon-redirect.js';
import { DirectoryService, groupWorkspaceId, personalWorkspaceId } from './directory-service.js';
import { EventRelay, sseFrame } from './event-relay.js';
import { GitLabLeaseLimiter } from './gitlab-lease-limiter.js';
import { CREDENTIAL_FILE_BODY_LIMIT, checkCredentialFileValue, lookupCredentialFile } from './credential-file-names.js';
import { CredentialFileDisabledError, CredentialFileLimiter, UserCredentialFilesService, type CredentialFileSurface } from './user-credential-files-service.js';
import { GitLabTokenLeaseService, LeaseRateLimitedError } from './gitlab-token-lease.js';
import type { GitLabClient, GitLabGroup } from './gitlab.js';
import { GitLabHttpError, GitLabTokenError } from './gitlab.js';
import { hashApiKey } from './ids.js';
import { mintSecret, pkceChallenge, SECRET_PATTERN, secretEquals } from './oauth-secrets.js';
import { PresenceService } from './presence-service.js';
import { canManageAll, ResourceService, ResourceServiceError, type Actor } from './resource-service.js';
import { messageToWire, ReviewEventsService } from './review-events-service.js';
import { Templates, type TemplateVars } from './templates.js';
import { isReservedSecretName, isSecretName, isValidSecretValue, parseRevealBody, parseRunPurpose } from './secret-names.js';
import { createByokMigration } from './byok-migration.js';
import {
  CREDENTIAL_ID_PATTERN,
  CredentialServiceError,
  CredentialsService,
  isWorkspaceIdLike,
  parseScope,
  RUNNER_PATTERN,
  validateAgents,
  validateCreateCredential,
  validateModelMapping,
  validateSettings,
  type RouteRequest,
} from './credentials-service.js';
import { createEphemeralTokenCipher, createTokenCipher, type TokenCipher } from './token-cipher.js';
import type { ApiKeyRow, AuthenticatedPrincipal, HubStore, UserRow, WorkspaceMemberRow, WorkspaceRow } from './store.js';
import { UserSecretsService, type AuditBase } from './user-secrets-service.js';
import { feishuLinksOf } from './feishu-link-store.js';
import { FeishuLinkError, FeishuLinkService } from './feishu-link-service.js';
import { FeishuOnboardRateLimitedError, FeishuOnboardService, type Schedule } from './feishu-onboard.js';
import { FeishuApiError, FeishuUnavailableError, type FeishuHttp } from './feishu-client.js';
import { FeishuAuthorizeRateLimitedError, FeishuAuthorizeService, FeishuAuthorizeUnavailableError, FeishuUserAuthClient, FeishuUserTokens } from './feishu-user-auth.js';
import { FeishuDocError, FeishuDocService } from './feishu-docs.js';
import { FEISHU_DOC_OPS, parseAllowEntry, parseProjectKey, runFeishuDocOp } from './feishu-doc-ops.js';
import { FeishuBotError, FeishuBotService } from './feishu-bot.js';
import { FEISHU_INTAKE_CHAT_ID, FeishuEventVerificationError, readFeishuGroupIntake, verifyFeishuCallback } from './feishu-intake-events.js';
import { validateUserSettingsDoc } from './user-settings.js';
import { effectiveSettings, validatePut as validateWorkspaceSettingsPut, WorkspaceSettingsService } from './workspace-settings-service.js';
import { WorkspaceMemberService, WorkspaceMemberServiceError } from './workspace-member-service.js';
import { isResourceKind, RESOURCE_ID_PATTERN, SHA256_HEX_PATTERN } from '../shared/manifest.js';

export interface HubServerOptions {
  store: HubStore;
  /** Content-addressed blob storage; defaults to `config.blobDir`. */
  blobs?: BlobStore;
  /** Null (default) disables the GitLab login routes; they answer 501 not_supported. */
  gitlab?: GitLabClient | null;
  config?: HubConfig;
  cipher?: TokenCipher;
  heartbeatIntervalMs?: number;
  /** Presence lease TTL; defaults to `config.presenceTtlMs` (PRESENCE_TTL_MS env, 30s). */
  presenceTtlMs?: number;
  /** Console page templates; defaults to `<tool root>/templates`. */
  templates?: Templates;
  now?: () => Date;
  log?: (line: string) => void;
  /** F15 test seam: override the per-user hourly credential-file budgets. */
  credentialFileRate?: Partial<Record<CredentialFileSurface, number>>;
  /** Feishu QR onboarding test seam: drive the poll loop without timers. */
  feishuSchedule?: Schedule;
  /** Feishu document service test seam: backoff / rate-limit waits. */
  feishuSleep?: (ms: number) => Promise<void>;
  /** Feishu transport test seam (user authorization + documents). */
  feishuHttp?: FeishuHttp;
  /** Feishu user-token keep-alive period (spec §2); 0 = off. Default one day, plus up to an hour of jitter. */
  feishuKeepAliveMs?: number;
}

export interface HubServer {
  readonly server: Server;
  readonly auth: AuthService;
  readonly directory: DirectoryService;
  readonly relay: EventRelay;
  readonly resources: ResourceService;
  readonly collab: CollabService;
  readonly presence: PresenceService;
  readonly workspaceMembers: WorkspaceMemberService | null;
  readonly blobs: BlobStore;
  readonly userSecrets: UserSecretsService;
  readonly credentialFiles: UserCredentialFilesService;
  /** docs/next/feishu.md: Feishu account links (disabled when unconfigured). */
  readonly feishu: FeishuLinkService;
  readonly feishuOnboard: FeishuOnboardService;
  /** specs/current/feishu-requirements.md §2: the second scan (document access). */
  readonly feishuAuthorize: FeishuAuthorizeService;
  readonly feishuDocs: FeishuDocService;
  readonly feishuUserTokens: FeishuUserTokens | null;
  readonly workspaceSettings: WorkspaceSettingsService;
  listen(port: number, host?: string): Promise<{ port: number; url: string }>;
  close(): Promise<void>;
}

type Handler = (ctx: RequestContext) => Promise<void> | void;

interface RequestContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  principal: AuthenticatedPrincipal | null;
  params: Record<string, string>;
  /** Bearer as presented (needed by /auth/revoke). */
  bearer: string;
}

interface Route {
  method: string;
  pattern: RegExp;
  keys: string[];
  auth: boolean | 'without-renewal';
  handler: Handler;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

/** 401 shape the request-bound daemon Hub authority treats as `reauth_required`. */
function unauthorized(res: ServerResponse): void {
  json(res, 401, { error: 'invalid_api_key' });
}

function notSupported(res: ServerResponse): void {
  json(res, 501, { error: NOT_SUPPORTED_CODE });
}

/** GitLab unreachable while a token had to be refreshed: transient, keys intact, client should retry. */
function gitlabUnavailable(res: ServerResponse): void {
  json(res, 503, { error: 'gitlab_unavailable' });
}

/**
 * F14b §4.3 / §5: is `error` a transient GitLab failure the route should
 * answer 503 `gitlab_unavailable` to? Covers the refresh path
 * (`GitLabUnavailableError`), a 5xx from a GitLab REST call made by the
 * directory service (`GitLabHttpError`), and a fetch transport failure or
 * timeout (`fetch failed` / ECONNREFUSED / ECONNRESET / AbortError). Anything
 * else — 4xx other than the 401 the directory service already retries, bugs —
 * stays a 500 so it is visible.
 */
function isGitLabTransient(error: unknown): boolean {
  if (error instanceof GitLabUnavailableError) return true;
  if (error instanceof GitLabHttpError) return error.status >= 500;
  if (error instanceof Error) {
    if (error.name === 'AbortError' || error.name === 'TimeoutError') return true;
    if (/fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN/.test(error.message)) return true;
  }
  return false;
}

/** Body rejected before the handler ran; carries the status the route must answer with. */
class BodyError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

function bearerToken(req: IncomingMessage): string {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() ?? '';
}

function workspaceIdHeader(req: IncomingMessage): string | null {
  const raw = req.headers[WORKSPACE_HEADER];
  if (raw === undefined) return null;
  if (typeof raw !== 'string' || !WORKSPACE_ID_PATTERN.test(raw.trim())) {
    throw new BodyError(400, 'invalid_workspace_header');
  }
  return raw.trim();
}

function headerString(req: IncomingMessage, name: string): string | null {
  const raw = req.headers[name];
  const value = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? '';
  return value || null;
}

async function drainBody(req: IncomingMessage, limit = 4 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) throw new BodyError(413, 'payload_too_large');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

/**
 * Parse a JSON object body. An empty body is `{}` (every field optional);
 * malformed JSON or a non-object answers 400 invalid_json and an oversized
 * body 413 payload_too_large, instead of being silently coerced to `{}`.
 */
async function readJsonBody(req: IncomingMessage, limit = 64 * 1024): Promise<Record<string, unknown>> {
  const raw = (await drainBody(req, limit)).toString('utf8').trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new BodyError(400, 'invalid_json');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new BodyError(400, 'invalid_json');
  return parsed as Record<string, unknown>;
}

function compile(path: string): { pattern: RegExp; keys: string[] } {
  const keys: string[] = [];
  const source = path
    .split('/')
    .map((segment) => {
      if (segment.startsWith(':')) {
        keys.push(segment.slice(1));
        return '([^/]+)';
      }
      if (segment === '*') return '(.*)';
      return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return { pattern: new RegExp(`^${source}$`), keys };
}

/** Origin the CLI should store when HUB_PUBLIC_URL is unset: reconstruct from the request. */
function requestOrigin(req: IncomingMessage): string {
  const proto = headerString(req, 'x-forwarded-proto') ?? 'http';
  const host = headerString(req, 'x-forwarded-host') ?? headerString(req, 'host') ?? 'localhost';
  return `${proto}://${host}`;
}

/** Origin of an untrusted redirect_uri for a log line; never echoes the raw value (it may carry a path or garbage). */
function safeOriginForLog(uri: string): string {
  try {
    return new URL(uri).origin;
  } catch {
    return '(unparseable)';
  }
}

function clientIp(req: IncomingMessage): string | null {
  return headerString(req, 'x-forwarded-for')?.split(',')[0]?.trim() ?? req.socket.remoteAddress ?? null;
}

function html(res: ServerResponse, status: number, body: string, extraHeaders: Record<string, string> = {}): void {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    // Console pages carry identity: never framable.
    'x-frame-options': 'DENY',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data: https:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    ...extraHeaders,
  });
  res.end(body);
}

function parseCookies(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    if (name) out[name] = part.slice(eq + 1).trim();
  }
  return out;
}

/**
 * Browser copy for error.html, keyed by the machine code the JSON surface
 * answers with (OAuth callback failures and GitLab outcomes). Codes not
 * listed fall back to a generic title/message; the code
 * itself is still shown so support can identify the case.
 */
const ERROR_COPY: Record<string, { title: string; message: string }> = {
  workspace_not_found: { title: 'Workspace not found', message: 'The workspace no longer exists.' },
  workspace_forbidden: { title: 'Not allowed', message: 'You are not allowed to manage this workspace.' },
  oauth_state_missing: { title: 'Sign-in session missing', message: 'Your sign-in session expired or the cookie was not sent. Start sign-in again from the application.' },
  oauth_state_invalid: { title: 'Sign-in could not be verified', message: 'The sign-in session was not valid. Start sign-in again from the application.' },
  oauth_state_expired: { title: 'Sign-in took too long', message: 'The sign-in session expired. Start sign-in again from the application.' },
  oauth_state_mismatch: { title: 'Sign-in could not be verified', message: 'The sign-in response did not match this browser session. Start sign-in again from the application.' },
  gitlab_access_denied: { title: 'Sign-in cancelled', message: 'GitLab reported that you declined the sign-in.' },
  gitlab_invalid_grant: { title: 'GitLab sign-in failed', message: 'GitLab rejected the sign-in code. Start sign-in again from the application.' },
  gitlab_session_revoked: { title: 'GitLab sign-in failed', message: 'GitLab rejected the sign-in. Start sign-in again from the application.' },
  gitlab_unavailable: { title: 'GitLab unavailable', message: 'GitLab could not be reached. Try again in a moment.' },
  not_supported: { title: 'Sign-in not configured', message: 'This hub has no GitLab sign-in configured; ask the operator.' },
  redirect_not_allowed: { title: 'Application not allowed', message: `This ${DESIGN_LOOM_PRODUCT.name} instance is not registered with the hub. An operator must add its origin to HUB_ALLOWED_DAEMON_REDIRECTS.` },
  invalid_request: { title: 'Sign-in request is malformed', message: 'The application that sent you here supplied an invalid request. Go back to the application and try again.' },
  invalid_state: { title: 'Sign-in request is malformed', message: 'The application that sent you here supplied an invalid request. Go back to the application and try again.' },
  invalid_code_challenge: { title: 'Sign-in request is malformed', message: 'The application that sent you here supplied an invalid request. Go back to the application and try again.' },
  not_found: { title: 'Not found', message: 'There is nothing at this address.' },
  sign_in_required: { title: 'Sign in required', message: 'This page needs a hub operator identity. Sign in with GitLab, or present an operator control key as a Bearer token.' },
  admin_required: { title: 'Operators only', message: 'Your account is not listed in HUB_ADMIN_USERS on this hub. Ask the operator to add your hub user id.' },
  control_key_required: { title: 'Control key required', message: 'Operator surfaces accept an odc_ control key only. The odr_ runtime key is exported into agent processes and never unlocks the hub audit log.' },
  invalid_since: { title: 'Invalid filter', message: 'The "since" value is not a valid timestamp.' },
  invalid_until: { title: 'Invalid filter', message: 'The "until" value is not a valid timestamp.' },
  invalid_limit: { title: 'Invalid filter', message: 'The "limit" value must be between 1 and 200.' },
  invalid_cursor: { title: 'Invalid page cursor', message: 'The page cursor is not valid. Start again from the first page.' },
  invalid_action: { title: 'Invalid filter', message: 'Action names are lowercase identifiers such as secret_read.' },
  user_not_found: { title: 'Unknown device authorization', message: 'This device authorization is not known.' },
  internal_error: { title: 'Something went wrong', message: 'The hub hit an unexpected error. Try again in a moment.' },
};

/** Checkbox list of the admin audit console; free-text `action` covers the rest. */
const CONSOLE_ACTIONS = [
  'secret_read', 'secret_unavailable', 'reveal_denied', 'secrets_rewrapped', 'secret_rewrap_failed', 'secret_set', 'secret_delete',
  'login_file_set', 'login_file_read', 'login_file_writeback', 'login_file_conflict', 'login_file_delete', 'login_file_unavailable', 'login_file_denied', 'login_file_disabled', 'login_file_enabled',
  'settings_put', 'session_issued', 'session_revoked', 'key_revoked', 'login', 'console_login', 'console_admin_denied',
];

/**
 * `OD_COOKIE_SUFFIX`, read once when the hub loads (an invalid value throws, so
 * the hub refuses to start). Unset/empty keeps `od_hub_oauth` / `od_hub_console`
 * byte-identical; a suffixed hub sets, reads and clears only its own names.
 */
const COOKIE_SUFFIX = parseAuthCookieSuffix(process.env.OD_COOKIE_SUFFIX);
const OAUTH_COOKIE = authCookieName(HUB_OAUTH_COOKIE_NAME, COOKIE_SUFFIX);
const OAUTH_COOKIE_TTL_S = 600;

function oauthCookie(value: string, secure: boolean, maxAge: number = OAUTH_COOKIE_TTL_S): string {
  return `${OAUTH_COOKIE}=${value}; Path=/console/oauth; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

/**
 * Sealed contents of the `od_hub_oauth` cookie. `state`/`verifier` are the
 * hub<->GitLab pair (A); the daemon<->hub pair (B) lives under `daemon` and is
 * never sent to GitLab. `kind` discriminates the browser flows.
 */
type OAuthCookiePayload =
  | { kind: 'daemon'; state: string; verifier: string; at: number; daemon: { redirectUri: string; state: string; challenge: string; deviceLabel: string | null } }
  | { kind: 'console'; state: string; verifier: string; at: number }
  /** F14a reconsent: widen `userId`'s grant, mint nothing, land the browser on the daemon's `redirectUri`. */
  | { kind: 'reconsent'; state: string; verifier: string; at: number; reconsent: { userId: string; redirectUri: string } };

type OAuthCookieStart =
  | Omit<Extract<OAuthCookiePayload, { kind: 'daemon' }>, 'state' | 'verifier' | 'at'>
  | Omit<Extract<OAuthCookiePayload, { kind: 'console' }>, 'state' | 'verifier' | 'at'>
  | Omit<Extract<OAuthCookiePayload, { kind: 'reconsent' }>, 'state' | 'verifier' | 'at'>;

/**
 * F14a: the one-shot `rc` parameter of `/console/oauth/reconsent`. Sealed with
 * the token cipher like the flow cookie, ten-minute lifetime, no store row.
 * Replay protection is the in-process `consumedReconsentSeals` set (a seal is
 * burned on first open; the hub is single-process by design).
 */
const RECONSENT_SEAL_TTL_S = 600;
type ReconsentSeal = { kind: 'reconsent'; userId: string; redirectUri: string; nonce: string; at: number };

function sealReconsent(cipher: TokenCipher, payload: ReconsentSeal): string {
  return cipher.encrypt(JSON.stringify(payload)).toString('base64url');
}

function openReconsentSeal(cipher: TokenCipher, sealed: string, nowMs: number): ReconsentSeal | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(cipher.decrypt(Buffer.from(sealed, 'base64url'), cipher.keyId));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const p = parsed as Record<string, unknown>;
  if (p.kind !== 'reconsent' || typeof p.userId !== 'string' || !p.userId || typeof p.redirectUri !== 'string' || typeof p.nonce !== 'string') return null;
  if (typeof p.at !== 'number' || !Number.isFinite(p.at)) return null;
  if (nowMs - p.at > RECONSENT_SEAL_TTL_S * 1000 || p.at > nowMs + 60_000) return null;
  return { kind: 'reconsent', userId: p.userId, redirectUri: p.redirectUri, nonce: p.nonce, at: p.at };
}

/**
 * F13d admin console session: stateless, sealed with the token cipher like the
 * flow cookie, bound to `Path=/console/admin` and read ONLY inside the console
 * handler (I7: cookies never authenticate `/api/*`). Revoked by removing the
 * user from `HUB_ADMIN_USERS` (checked on every request) or rotating the key.
 */
const CONSOLE_COOKIE = authCookieName(HUB_CONSOLE_COOKIE_NAME, COOKIE_SUFFIX);
const CONSOLE_COOKIE_TTL_S = 8 * 60 * 60;

interface ConsoleCookiePayload { kind: 'console'; userId: string; at: number }

function consoleCookie(value: string, secure: boolean, maxAge: number = CONSOLE_COOKIE_TTL_S): string {
  return `${CONSOLE_COOKIE}=${value}; Path=/console/admin; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

function sealConsoleCookie(cipher: TokenCipher, payload: ConsoleCookiePayload): string {
  return cipher.encrypt(JSON.stringify(payload)).toString('base64url');
}

/** Garbage, foreign-key, wrong-kind or expired -> null (treated as absent, never 500). */
function openConsoleCookie(cipher: TokenCipher, sealed: string, nowMs: number): ConsoleCookiePayload | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(cipher.decrypt(Buffer.from(sealed, 'base64url'), cipher.keyId));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const p = parsed as Record<string, unknown>;
  if (p.kind !== 'console' || typeof p.userId !== 'string' || !p.userId || typeof p.at !== 'number' || !Number.isFinite(p.at)) return null;
  if (nowMs - p.at > CONSOLE_COOKIE_TTL_S * 1000 || p.at > nowMs + 60_000) return null;
  return { kind: 'console', userId: p.userId, at: p.at };
}

function sealOauthCookie(cipher: TokenCipher, payload: OAuthCookiePayload): string {
  return cipher.encrypt(JSON.stringify(payload)).toString('base64url');
}

/**
 * Decrypt and shape-check the cookie. This pre-launch service deliberately
 * rejects obsolete cookie shapes instead of carrying migration branches.
 */
function openOauthCookie(cipher: TokenCipher, sealed: string): OAuthCookiePayload | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(cipher.decrypt(Buffer.from(sealed, 'base64url'), cipher.keyId));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const p = parsed as Record<string, unknown>;
  if (typeof p.state !== 'string' || typeof p.verifier !== 'string' || typeof p.at !== 'number' || !Number.isFinite(p.at)) return null;
  const kind = p.kind;
  if (kind === 'console') return { kind: 'console', state: p.state, verifier: p.verifier, at: p.at };
  if (kind === 'reconsent') {
    const r = p.reconsent as Record<string, unknown> | undefined;
    if (!r || typeof r !== 'object' || typeof r.userId !== 'string' || typeof r.redirectUri !== 'string') return null;
    return { kind: 'reconsent', state: p.state, verifier: p.verifier, at: p.at, reconsent: { userId: r.userId, redirectUri: r.redirectUri } };
  }
  if (kind === 'daemon') {
    const d = p.daemon as Record<string, unknown> | undefined;
    if (!d || typeof d !== 'object') return null;
    if (typeof d.redirectUri !== 'string' || typeof d.state !== 'string' || typeof d.challenge !== 'string') return null;
    if (d.deviceLabel !== null && d.deviceLabel !== undefined && typeof d.deviceLabel !== 'string') return null;
    return {
      kind: 'daemon',
      state: p.state,
      verifier: p.verifier,
      at: p.at,
      daemon: { redirectUri: d.redirectUri, state: d.state, challenge: d.challenge, deviceLabel: typeof d.deviceLabel === 'string' ? d.deviceLabel : null },
    };
  }
  return null;
}

/** Printable ASCII without spaces, 1-256 chars: the daemon's own nonce, echoed back verbatim. */
const DAEMON_STATE_PATTERN = /^[\x21-\x7e]{1,256}$/;
/** ids.ts:apiKeyIdFromHash shape. */
const KEY_ID_PATTERN = /^key_[0-9a-f]{16}$/;
const MAX_DEVICE_LABEL_LENGTH = 64;

/**
 * Normalize a daemon-supplied `device_label`: collapse whitespace (tabs and
 * newlines included) to single spaces, strip remaining control characters,
 * trim; 1-64 chars, else null (invalid). The hub prefixes `browser:` itself so
 * a daemon can never impersonate another label family.
 */
function normalizeDeviceLabel(raw: string): string | null {
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/\s+/g, ' ').replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!cleaned || cleaned.length > MAX_DEVICE_LABEL_LENGTH) return null;
  return cleaned;
}

/** Wire projection of an api key for `/me/keys`: an explicit pick, so `keyHash` can never leak by spread. */
function toKeyWire(row: ApiKeyRow, currentId: string) {
  return {
    id: row.id,
    kind: row.kind,
    deviceLabel: row.deviceLabel,
    createdAt: row.createdAt,
    lastSeenAt: row.lastSeenAt,
    expiresAt: row.expiresAt,
    current: row.id === currentId,
  };
}

export function createHubServer(options: HubServerOptions): HubServer {
  const { store } = options;
  const now = options.now ?? (() => new Date());
  const config = options.config ?? parseHubConfig({});
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? HUB_HEARTBEAT_INTERVAL_MS;
  const log = options.log ?? (() => {});
  const gitlab = options.gitlab ?? null;
  const cipher = options.cipher ?? (config.tokenEncKey ? createTokenCipher({ current: config.tokenEncKey, previous: config.tokenEncKeysPrevious }) : createEphemeralTokenCipher());
  // One epoch per process: a restart is exactly the "source may have gapped"
  // signal the daemon uses to re-sync (hub-events-subscriber.ts:420-428).
  const listenerEpoch = `odhub-${randomUUID()}`;
  const relay = new EventRelay(store, log);
  const auth = new AuthService({ store, gitlab, cipher, config, now, log });
  // F14b: leases share the auth service's per-user refresh lock; budgets are in-memory per process.
  const leaseLimiter = new GitLabLeaseLimiter({ ...config.gitlabLeaseRate, now: () => now().getTime() });
  const leases = gitlab ? new GitLabTokenLeaseService({ store, auth, limiter: leaseLimiter }) : null;
  const userSecrets = new UserSecretsService({ store, cipher, now, log, leases });
  const credentialFiles = new UserCredentialFilesService({ store, cipher, now, log });
  const feishuStore = feishuLinksOf(store);
  const feishuUserAuthClient = new FeishuUserAuthClient(options.feishuHttp, config.feishu.httpsProxy, config.feishu.proxyToken);
  const feishuUserTokens = feishuStore
    ? new FeishuUserTokens({ config: config.feishu, store: feishuStore, cipher, client: feishuUserAuthClient, appendAudit: (entry) => store.appendAudit(entry), now, log })
    : null;
  const feishu = new FeishuLinkService({
    config: config.feishu,
    store: feishuStore,
    userTokens: feishuUserTokens,
    appendAudit: (entry) => store.appendAudit(entry),
    cipher,
    isAdmin: (userId) => config.adminUserIds.includes(userId),
    now,
    log,
  });
  const feishuOnboard = new FeishuOnboardService({
    config: config.feishu,
    complete: (userId, result) => feishu.completeOnboard(userId, result),
    now,
    log,
    ...(options.feishuSchedule ? { schedule: options.feishuSchedule } : {}),
  });
  const feishuAuthorize = new FeishuAuthorizeService({
    config: config.feishu,
    store: feishuStore,
    tokens: feishuUserTokens,
    client: feishuUserAuthClient,
    now,
    log,
    ...(options.feishuSchedule ? { schedule: options.feishuSchedule } : {}),
  });
  const feishuDocs = new FeishuDocService({
    config: config.feishu,
    links: feishu,
    store: feishuStore,
    appendAudit: (entry) => store.appendAudit(entry),
    now,
    log,
    ...(options.feishuHttp ? { http: options.feishuHttp } : {}),
    ...(options.feishuSleep ? { sleep: options.feishuSleep } : {}),
  });
  const feishuBot = new FeishuBotService({
    config: config.feishu,
    links: feishu,
    appendAudit: (entry) => store.appendAudit(entry),
    now,
    log,
    ...(options.feishuHttp ? { http: options.feishuHttp } : {}),
  });
  const intake = config.feishu.intakeEvents && config.feishu.oauth && store.feishuIntake
    ? { config: config.feishu.intakeEvents, appId: config.feishu.oauth.appId, store: store.feishuIntake }
    : null;
  // Daily keep-alive: a user token unused for 7 days would otherwise need a new scan.
  let keepAliveTimer: ReturnType<typeof setTimeout> | null = null;
  let closing = false;
  const scheduleKeepAlive = () => {
    const period = options.feishuKeepAliveMs ?? 24 * 3600_000;
    if (!feishuUserTokens || period <= 0 || closing) return;
    const delay = period + Math.floor(Math.random() * Math.min(period, 3600_000));
    keepAliveTimer = setTimeout(() => {
      try {
        intake?.store.prune(now());
      } catch {
        log('could not prune expired Feishu intake events');
      }
      void feishuUserTokens.keepAlive().catch(() => undefined).finally(scheduleKeepAlive);
    }, delay);
    keepAliveTimer.unref?.();
  };
  scheduleKeepAlive();
  const credentials = new CredentialsService({ store, cipher, now, log, adminUserIds: () => config.adminUserIds });
  // P1: credentials follow their owner's GitLab standing (session revoked → fail closed; fresh grant → lift).
  auth.setOwnerStandingHooks({
    blocked: (userId, via) => credentials.disableForOwner(userId, 'owner_blocked', via),
    restored: (userId) => credentials.liftOwnerBlocked(userId),
  });
  const runOwnerSweep = () => credentials.sweepOwners(
    (userId) => auth.ownerStanding(userId),
    async (userId, verdict) => { if (verdict === 'blocked') await auth.endBlockedSession(userId); },
  );
  let ownerSweepRunning = false;
  const ownerSweepTimer = config.credentialOwnerSweepMs > 0 && auth.enabled
    ? setInterval(() => {
      if (ownerSweepRunning) return;
      ownerSweepRunning = true;
      void runOwnerSweep()
        .then((result) => log(`[od-hub] credential owner sweep: ${JSON.stringify({ ...result, disabledCredentialIds: result.disabledCredentialIds.length })}`))
        .catch((error: unknown) => log(`[od-hub] credential owner sweep failed: ${error instanceof Error ? error.message : String(error)}`))
        .finally(() => { ownerSweepRunning = false; });
    }, config.credentialOwnerSweepMs)
    : null;
  ownerSweepTimer?.unref?.();
  const byokMigration = createByokMigration({ store, cipher, credentials, log });
  const credentialFileLimiter = new CredentialFileLimiter({ now: () => now().getTime(), ...(options.credentialFileRate ? { rate: options.credentialFileRate } : {}) });
  const blobs = options.blobs ?? new BlobStore(config.blobDir);
  const resources = new ResourceService({ store, blobs, now, onOutbox: () => void relay.publish() });
  const presence = new PresenceService({ ttlMs: options.presenceTtlMs ?? config.presenceTtlMs, now });
  const collab = new CollabService({ store, presence, now, onOutbox: () => void relay.publish() });
  // F14f §5.2 — review events → message-center rows + workspace-event.
  const reviewEvents = new ReviewEventsService({ store, now, onOutbox: () => void relay.publish() });
  const directory = new DirectoryService({
    store, gitlab, auth, config, now, log,
    onOutbox: () => relay.publish(),
    // A removed member must not linger in project rosters until the TTL sweeps it.
    onMembershipRemoved: (workspaceId, memberId) => collab.evictMemberPresence(workspaceId, memberId),
  });
  const workspaceSettings = new WorkspaceSettingsService({ store, config, now, onOutbox: () => void relay.publish() });
  const templates = options.templates ?? new Templates();
  const workspaceMembers = gitlab
    ? new WorkspaceMemberService({
        gitlab,
        store,
        invalidateUser: (userId) => directory.invalidate(userId),
        onOutbox: () => relay.publish(),
      })
    : null;
  /** Browser-facing origin for console URLs: HUB_CONSOLE_URL, else HUB_PUBLIC_URL, else the request. */
  const consoleOrigin = (req: IncomingMessage): string => config.consoleUrl ?? requestOrigin(req);
  /**
   * Render error.html for browser-context failures (never JSON in a tab).
   * Copy comes from ERROR_COPY by code; `message` is only a fallback for codes
   * the table does not know (e.g. `gitlab_<upstream>` pass-throughs).
   */
  const htmlError = (res: ServerResponse, status: number, code: string, message: string, backUrl = '') => {
    const copy = ERROR_COPY[code] ?? { title: status >= 500 ? 'Something went wrong' : 'Cannot continue', message };
    html(res, status, templates.render('error', { title: copy.title, message: copy.message, code, backUrl }));
  };
  const routes: Route[] = [];

  const route = (method: string, path: string, authRequired: Route['auth'], handler: Handler) => {
    const { pattern, keys } = compile(path);
    routes.push({ method, pattern, keys, auth: authRequired, handler });
  };

  /**
   * Bearer + GitLab-session check shared by every authenticated route. When
   * GitLab rejected the refresh the AuthService has already revoked the user's
   * keys and the response is the plain 401 the daemon maps to reauth (PLAN
   * §5.3). When GitLab was merely unreachable the keys survive and the request
   * fails with 503 so the daemon retries instead of latching reauth_required.
   * Unless `allowInsufficientScope`, a user whose grant lacks `api` +
   * `write_repository` — including a dev-seed account with no grant at all —
   * gets `428 gitlab_scope_upgrade_required`: connect GitLab first. Returns the
   * GitLab access token; null only on the `allowInsufficientScope` path for a
   * user with no grant (`/api/v1/me`).
   */
  async function gitlabAccessOr401(
    ctx: RequestContext,
    options: { allowInsufficientScope?: boolean } = {},
  ): Promise<string | null | undefined> {
    try {
      const token = await auth.ensureGitLabAccess(ctx.principal!.user);
      if (!options.allowInsufficientScope) {
        const access = await auth.gitlabAccessSummary(ctx.principal!.user);
        if (!access.scopeSufficient) {
          json(ctx.res, 428, { error: 'gitlab_scope_upgrade_required' });
          return undefined;
        }
      }
      return token;
    } catch (error) {
      if (error instanceof GitLabSessionRevokedError) {
        unauthorized(ctx.res);
        return undefined;
      }
      if (error instanceof GitLabUnavailableError) {
        gitlabUnavailable(ctx.res);
        return undefined;
      }
      throw error;
    }
  }

  /** Key-kind gate (I8): `/me/keys*` are control-key surfaces; an `odr_` bearer is told so and refused. */
  function controlKeyOr403(ctx: RequestContext): boolean {
    if (ctx.principal!.apiKey.kind === 'control') return true;
    json(ctx.res, 403, { error: 'control_key_required' });
    return false;
  }

  /**
   * Operator-surface key gate (F13d): `/console/admin/audit` and
   * `/api/v1/admin/audit` widen visibility to every user's audit metadata, so
   * they accept an `odc_` control key only. The `odr_` runtime key is by design
   * handed to agent child processes (a lower trust boundary); presenting it
   * here is refused and audited like `reveal_denied`, because the daemon
   * holds both keys and using the wrong one is a bug worth seeing. Returns
   * false after writing the audit row; the caller renders the 403 itself.
   */
  async function operatorControlKeyOrDeny(principal: AuthenticatedPrincipal, req: IncomingMessage, surface: string): Promise<boolean> {
    if (principal.apiKey.kind === 'control') return true;
    await store.appendAudit({
      actorUserId: principal.user.id,
      ip: clientIp(req),
      userAgent: headerString(req, 'user-agent'),
      workspaceId: null,
      action: 'reveal_denied',
      target: principal.apiKey.id,
      details: { reason: 'runtime_key', keyId: principal.apiKey.id, kind: principal.apiKey.kind, surface },
    });
    return false;
  }

  /** Actor columns for an audit row written on behalf of the authenticated caller. */
  function auditBase(ctx: RequestContext): AuditBase {
    return { actorUserId: ctx.principal!.user.id, ip: clientIp(ctx.req), userAgent: headerString(ctx.req, 'user-agent') };
  }

  /**
   * Reveal gate (S2): only an `odr_` bearer may read plaintext. A control key
   * is refused with 403 and the attempt is audited as `reveal_denied` — the
   * daemon holds both keys, so a control-key reveal is a programming error
   * worth seeing, not a routine miss.
   */
  async function runtimeKeyOr403(ctx: RequestContext): Promise<boolean> {
    const { user, apiKey } = ctx.principal!;
    if (apiKey.kind === 'runtime') return true;
    await store.appendAudit({
      ...auditBase(ctx),
      actorUserId: user.id,
      workspaceId: null,
      action: 'reveal_denied',
      target: apiKey.id,
      details: { reason: 'control_key', keyId: apiKey.id, kind: apiKey.kind },
    });
    json(ctx.res, 403, { error: 'runtime_key_required' });
    return false;
  }

  /** Membership gate for workspace-scoped routes; writes the 400/403 itself and returns null. */
  async function activeMembershipOr403(ctx: RequestContext) {
    const workspaceId = workspaceIdHeader(ctx.req);
    if (!workspaceId) {
      json(ctx.res, 400, { error: 'workspace_id_required' });
      return null;
    }
    const token = await gitlabAccessOr401(ctx);
    if (token === undefined) return null;
    try {
      await directory.ensureFresh(ctx.principal!.user, token);
    } catch (error) {
      if (error instanceof GitLabSessionRevokedError) {
        unauthorized(ctx.res);
        return null;
      }
      throw error;
    }
    const membership = await store.getMembership(ctx.principal!.user.id, workspaceId);
    if (!membership) {
      json(ctx.res, 403, { error: 'workspace_not_authorized' });
      return null;
    }
    return { workspaceId, membership };
  }

  /**
   * Mirror-only membership gate for latency-critical routes (presence). No
   * GitLab refresh, no directory sync: the stored membership row decides. A
   * removal still takes effect within the directory cache window because the
   * removing refresh deletes the mirror row.
   */
  async function mirrorMembershipOr403(ctx: RequestContext) {
    const workspaceId = workspaceIdHeader(ctx.req);
    if (!workspaceId) {
      json(ctx.res, 400, { error: 'workspace_id_required' });
      return null;
    }
    const membership = await store.getMembership(ctx.principal!.user.id, workspaceId);
    if (!membership) {
      json(ctx.res, 403, { error: 'workspace_not_authorized' });
      return null;
    }
    return { workspaceId, membership };
  }

  /**
   * F14b §4.2 shared gate for routes that name the workspace in the PATH
   * (`/workspaces/:workspaceId/...`). `WORKSPACE_ID_PATTERN` → 404; GitLab
   * session check; directory refresh (revoked → 401); active membership else
   * 403 `workspace_forbidden`. `manage:true` adds the owner/admin ∪
   * `HUB_ADMIN_USERS` predicate — same 403 code, so a member learns nothing.
   * The operator override is scoped to `canEdit` only: a hub operator still
   * needs an ACTIVE membership row to pass the plain gate (a non-member
   * operator is 403 on GET and PUT alike). `viaHubAdmin` marks a write that
   * passed `manage` only through the override.
   * `X-Workspace-Id`, when present, must agree with the path (else 400).
   */
  async function workspaceMemberOr403(
    ctx: RequestContext,
    options: { manage: boolean },
  ): Promise<{ workspace: WorkspaceRow; membership: WorkspaceMemberRow; viaHubAdmin: boolean; accessToken: string | null } | null> {
    const workspaceId = ctx.params.workspaceId;
    if (!WORKSPACE_ID_PATTERN.test(workspaceId)) {
      json(ctx.res, 404, { error: 'workspace_not_found' });
      return null;
    }
    const header = workspaceIdHeader(ctx.req);
    if (header !== null && header !== workspaceId) {
      json(ctx.res, 400, { error: 'workspace_id_mismatch' });
      return null;
    }
    const token = await gitlabAccessOr401(ctx);
    if (token === undefined) return null;
    try {
      await directory.ensureFresh(ctx.principal!.user, token);
    } catch (error) {
      if (error instanceof GitLabSessionRevokedError) {
        unauthorized(ctx.res);
        return null;
      }
      // GitLab down (§4.3): 503, keys intact; the daemon retries instead of latching reauth.
      if (isGitLabTransient(error)) {
        gitlabUnavailable(ctx.res);
        return null;
      }
      throw error;
    }
    const userId = ctx.principal!.user.id;
    const workspace = await store.getWorkspace(workspaceId);
    const membership = workspace ? await store.getMembership(userId, workspaceId) : null;
    if (!workspace || !membership) {
      json(ctx.res, 403, { error: 'workspace_forbidden' });
      return null;
    }
    if (options.manage && !workspaceSettings.canEdit(userId, membership)) {
      json(ctx.res, 403, { error: 'workspace_forbidden' });
      return null;
    }
    return { workspace, membership, accessToken: token, viaHubAdmin: config.adminUserIds.includes(userId) && !canManageAll(membership) };
  }

  route('GET', '/healthz', false, ({ res }) => {
    json(res, 200, { ok: true, service: 'od-hub', listenerEpoch, gitlab: auth.enabled, at: now().toISOString() });
  });

  route('GET', '/api/v1/capabilities', false, ({ res }) => {
    json(res, 200, {
      schemaVersion: 1,
      protocol: 'design-loom-hub',
      capabilities: [...HUB_NATIVE_CAPABILITIES],
      workspaceHeader: WORKSPACE_HEADER,
      invocationSourceHeader: INVOCATION_SOURCE_HEADER,
      authentication: { gitlab: auth.enabled, controlKeys: true },
    } satisfies NativeHubCapabilitiesResponse);
  });

  // ---- GitLab device flow (PLAN §5.1) -----------------------------------------------
  route('POST', '/api/v1/auth/device', false, async ({ req, res }) => {
    if (!auth.enabled) return notSupported(res);
    const body = await readJsonBody(req);
    if (Object.keys(body).length > 0) return json(res, 400, { error: 'invalid_request' });
    const started = await auth.startDevice();
    json(res, 200, {
      deviceCode: started.deviceCode,
      userCode: started.userCode,
      verificationUri: started.verificationUri,
      verificationUriComplete: started.verificationUriComplete ?? started.verificationUri,
      interval: started.interval,
      expiresIn: started.expiresIn,
    });
  });

  route('POST', '/api/v1/auth/device/token', false, async ({ req, res }) => {
    if (!auth.enabled) return notSupported(res);
    const body = await readJsonBody(req);
    const deviceCode = typeof body.deviceCode === 'string' ? body.deviceCode.trim() : '';
    if (!deviceCode) return json(res, 400, { error: 'invalid_request' });
    const outcome = await auth.pollDevice(deviceCode, {
      apiUrl: requestOrigin(req),
      ip: clientIp(req),
      userAgent: headerString(req, 'user-agent'),
    });
    switch (outcome.kind) {
      case 'pending':
        return json(res, DEVICE_FLOW_PENDING_STATUS, { error: 'authorization_pending' });
      case 'slow_down':
        return json(res, DEVICE_FLOW_SLOW_DOWN_STATUS, { error: 'slow_down' });
      case 'denied':
        return json(res, 400, { error: 'access_denied' });
      case 'expired':
        return json(res, 400, { error: 'expired_token' });
      case 'unknown_device':
        return json(res, 400, { error: 'invalid_grant' });
      case 'success':
        return json(res, 200, outcome.result);
      default:
        return json(res, 500, { error: 'internal_error' });
    }
  });

  route('POST', '/api/v1/auth/revoke', true, async ({ req, res, principal, bearer }) => {
    await drainBody(req).catch(() => Buffer.alloc(0));
    await auth.revokeKey(bearer, principal!.user.id);
    json(res, 200, { ok: true });
  });

  // ---- daemon browser login: code exchange (F10b §3.3) ---------------------------------
  // Anonymous by design: the code + the daemon's PKCE verifier are the proof.
  route('POST', '/api/v1/auth/browser/exchange', false, async ({ req, res }) => {
    const body = await readJsonBody(req);
    const code = typeof body.code === 'string' ? body.code : '';
    const codeVerifier = typeof body.code_verifier === 'string' ? body.code_verifier : '';
    const redirectUri = body.redirect_uri;
    if (!SECRET_PATTERN.test(code) || !CODE_VERIFIER_PATTERN.test(codeVerifier)) return json(res, 400, { error: 'invalid_request' });
    if (redirectUri !== undefined && (typeof redirectUri !== 'string' || redirectUri.length > 1024)) return json(res, 400, { error: 'invalid_request' });
    const outcome = await auth.exchangeBrowserSession({
      code,
      codeVerifier,
      redirectUri: redirectUri as string | undefined,
      apiUrl: requestOrigin(req),
      ip: clientIp(req),
      userAgent: headerString(req, 'user-agent'),
    });
    switch (outcome.kind) {
      case 'invalid_grant':
        return json(res, 400, { error: 'invalid_grant' });
      case 'consumed':
        return json(res, 410, { error: 'code_consumed' });
      case 'success':
        return json(res, 200, outcome.result);
      default:
        return json(res, 500, { error: 'internal_error' });
    }
  });

  // ---- identity ---------------------------------------------------------------
  // Consumed by the CLI/console; optional fields are omitted rather than null.
  route('GET', '/api/v1/me', true, async (ctx) => {
    const token = await gitlabAccessOr401(ctx, { allowInsufficientScope: true });
    if (token === undefined) return;
    const { user } = ctx.principal!;
    // F14a: the grant's scope is a per-user fact the daemon needs for consent
    // (A8: explicit field pick, never the token, never the grant row).
    const gitlab = auth.enabled && config.gitlabUrl
      ? {
          gitlab: {
            url: config.gitlabUrl,
            pagesUrl: config.gitlabPagesUrl,
            id: user.gitlabId,
            username: user.gitlabUsername,
            ...(await auth.gitlabAccessSummary(user)),
          },
        }
      : {};
    json(ctx.res, 200, {
      user: {
        id: user.id,
        email: user.email,
        ...(user.name ? { name: user.name } : {}),
        ...(user.avatarUrl ? { image: user.avatarUrl } : {}),
      },
      // The caller's own HUB_ADMIN_USERS standing (system credential bindings); never about anyone else.
      admin: credentials.isAdmin(user.id),
      ...gitlab,
    });
  });

  // ---- F14a reconsent: widen an existing grant's scope -----------------------------------
  // A4: a control key asks for an authorization URL; the browser runs the same
  // authorize → GitLab → callback machinery under cookie kind `reconsent`; the
  // callback rewrites the grant (scope included) and mints NO keys.
  const consumedReconsentSeals = new Set<string>();
  route('POST', '/api/v1/auth/reconsent', true, async (ctx) => {
    if (!auth.enabled) return notSupported(ctx.res);
    const body = await readJsonBody(ctx.req);
    if (!controlKeyOr403(ctx)) return;
    const redirectUri = typeof body.redirect_uri === 'string' ? body.redirect_uri : '';
    const decision = isAllowedDaemonRedirect(config.allowedDaemonRedirects, redirectUri);
    if (!decision.ok) {
      if (decision.reason === 'malformed') return json(ctx.res, 400, { error: 'invalid_request' });
      log(`[od-hub] reconsent redirect refused: origin=${safeOriginForLog(redirectUri)}`);
      return json(ctx.res, 403, { error: 'redirect_not_allowed' });
    }
    const seal = sealReconsent(cipher, { kind: 'reconsent', userId: ctx.principal!.user.id, redirectUri: decision.url.href, nonce: randomUUID(), at: now().getTime() });
    const authorizationUrl = new URL('/console/oauth/reconsent', consoleOrigin(ctx.req));
    authorizationUrl.searchParams.set('rc', seal);
    json(ctx.res, 200, { authorizationUrl: authorizationUrl.toString(), scope: DEVICE_SCOPE.split(' ') });
  });

  // ---- key self-service (F10b §3.4-3.5) -------------------------------------------------
  // No GitLab call on either route (I12): a user must be able to see and cut
  // their keys while GitLab is down.
  route('GET', '/api/v1/me/keys', true, async (ctx) => {
    if (!controlKeyOr403(ctx)) return;
    const rows = await store.listUserKeys(ctx.principal!.user.id, now());
    json(ctx.res, 200, { keys: rows.map((row) => toKeyWire(row, ctx.principal!.apiKey.id)) });
  });

  route('DELETE', '/api/v1/me/keys/:id', true, async (ctx) => {
    await drainBody(ctx.req).catch(() => Buffer.alloc(0));
    if (!controlKeyOr403(ctx)) return;
    const id = ctx.params.id;
    // Malformed, foreign, unknown, and already-revoked ids all read the same (I10).
    if (!KEY_ID_PATTERN.test(id)) return json(ctx.res, 404, { error: 'key_not_found' });
    const revoked = await auth.revokeOwnKey(ctx.principal!.user.id, id, { ip: clientIp(ctx.req), userAgent: headerString(ctx.req, 'user-agent') });
    if (revoked.length === 0) return json(ctx.res, 404, { error: 'key_not_found' });
    ctx.res.writeHead(204, { 'cache-control': 'no-store' });
    ctx.res.end();
  });

  // ---- user settings and secrets (F11a/F11b §3.4) ----------------------------------------
  // S1 — plaintext egress: a secret value leaves the hub only in a 200 body of
  //      POST /me/secrets/reveal to an odr_ bearer. Never in log() lines, never
  //      in audit details (name + <=4-char tail only), never in error bodies,
  //      never in GET /me/settings. Wire projection is an explicit field pick
  //      (toSecretMetaWire), never a spread of a store row.
  // S2 — key kinds: reveal requires kind==='runtime' (403 runtime_key_required);
  //      mutation (PUT/DELETE /me/secrets/:name, PUT /me/settings) requires
  //      kind==='control' (403 control_key_required); GET accepts either.
  //      Wrong kind is 403, never 404.
  // S3 — no GitLab: none of these routes calls gitlabAccessOr401; they work
  //      while GitLab is down.
  // S4 — decrypt failure is soft: the name lands in unavailable[] with
  //      reasons[name]='unavailable', one secret_unavailable audit row, status
  //      stays 200, and no key/session/grant is ever revoked. A non-
  //      TokenCipherError rethrows (generic 500).
  // S5 — every reveal is audited: exactly one secret_read per 200 reveal (even
  //      with empty values), written before json(). Denied reveals write
  //      reveal_denied.
  // S6 — settings CAS: PUT /me/settings requires `revision`; the write happens
  //      iff it equals the stored revision (0 = no row).
  // S7 — no secrets in the settings doc: validateUserSettingsDoc rejects
  //      credential-shaped KEYS (secret names, *_API_KEY/*_TOKEN/*_SECRET
  //      suffixes, apiKey/token/secret/password property suffixes) anywhere in
  //      agentEnv, agentModels (deep), byokProfiles and mediaProviders, and any
  //      URL carrying userinfo, a query or a fragment. Free-text VALUES (labels,
  //      model ids, defaultAgentId) are not scanned and are stored in the clear.
  route('GET', '/api/v1/me/settings', true, async (ctx) => {
    json(ctx.res, 200, await userSecrets.snapshot(ctx.principal!.user.id));
  });

  route('PUT', '/api/v1/me/settings', true, async (ctx) => {
    if (!controlKeyOr403(ctx)) {
      ctx.req.resume();
      return;
    }
    const body = await readJsonBody(ctx.req);
    const revision = body.revision;
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) return json(ctx.res, 400, { error: 'invalid_revision' });
    const checked = validateUserSettingsDoc(body.settings);
    if (!checked.ok) return json(ctx.res, 400, { error: checked.error, path: checked.path });
    const outcome = await userSecrets.putSettings(ctx.principal!.user.id, checked.doc, checked.json, revision, auditBase(ctx));
    if (outcome.kind === 'conflict') return json(ctx.res, 409, { error: 'resource_version_conflict', revision: outcome.revision });
    json(ctx.res, 200, { revision: outcome.revision, updatedAt: outcome.updatedAt });
  });

  route('POST', '/api/v1/me/secrets/reveal', true, async (ctx) => {
    if (!(await runtimeKeyOr403(ctx))) {
      ctx.req.resume();
      return;
    }
    const body = await readJsonBody(ctx.req, 4 * 1024);
    const parsed = parseRevealBody(body);
    if ('error' in parsed) {
      if (parsed.error === 'invalid_secret_name') return json(ctx.res, 400, { error: parsed.error, names: parsed.names });
      return json(ctx.res, 400, { error: parsed.error });
    }
    // F14b: a lease may end in 429 (budget), 401 (GitLab rejected the refresh —
    // the user is already revoked), or 503 (GitLab unreachable). A grant the
    // cipher cannot open is deliberately the hard 401 path, not user_secrets'
    // soft `unavailable`: such a grant has lost its refresh token too.
    try {
      const result = await userSecrets.reveal(ctx.principal!, parsed.names, parsed.purpose, auditBase(ctx));
      json(ctx.res, 200, result);
    } catch (error) {
      if (error instanceof LeaseRateLimitedError) {
        if (error.firstDenial) {
          await store.appendAudit({
            ...auditBase(ctx),
            workspaceId: null,
            action: 'reveal_denied',
            target: ctx.principal!.apiKey.id,
            details: { reason: 'rate_limited', keyId: ctx.principal!.apiKey.id, retryAfterSec: error.retryAfterSec, daemonInstanceId: parsed.purpose.daemonInstanceId },
          });
        }
        ctx.res.setHeader('retry-after', String(error.retryAfterSec));
        return json(ctx.res, 429, { error: 'rate_limited', retryAfterSec: error.retryAfterSec });
      }
      if (error instanceof GitLabSessionRevokedError) return unauthorized(ctx.res);
      if (isGitLabTransient(error)) return gitlabUnavailable(ctx.res);
      throw error;
    }
  });

  route('PUT', '/api/v1/me/secrets/:name', true, async (ctx) => {
    if (!controlKeyOr403(ctx)) {
      ctx.req.resume();
      return;
    }
    const name = ctx.params.name;
    if (!isSecretName(name)) {
      await drainBody(ctx.req).catch(() => Buffer.alloc(0));
      return json(ctx.res, 400, { error: 'invalid_secret_name' });
    }
    // F14b B13: the lease pseudo-name is grammar-valid but can never hold a stored value.
    if (isReservedSecretName(name)) {
      await drainBody(ctx.req).catch(() => Buffer.alloc(0));
      return json(ctx.res, 400, { error: 'reserved_secret_name' });
    }
    const body = await readJsonBody(ctx.req, 8 * 1024);
    if (!isValidSecretValue(body.value)) return json(ctx.res, 400, { error: 'invalid_secret_value' });
    json(ctx.res, 200, await userSecrets.setSecret(ctx.principal!.user.id, name, body.value, auditBase(ctx)));
  });

  route('DELETE', '/api/v1/me/secrets/:name', true, async (ctx) => {
    // Gate first, then discard whatever body arrived: a wrong-kind key must not
    // make the hub read up to the body cap before it answers 403 (matches PUT/reveal).
    if (!controlKeyOr403(ctx)) {
      ctx.req.resume();
      return;
    }
    const name = ctx.params.name;
    ctx.req.resume();
    if (!isSecretName(name)) return json(ctx.res, 400, { error: 'invalid_secret_name' });
    if (isReservedSecretName(name)) return json(ctx.res, 400, { error: 'reserved_secret_name' });
    // Absent rows are a 204 too (idempotent); only an existing row is audited.
    await userSecrets.deleteSecret(ctx.principal!.user.id, name, auditBase(ctx));
    ctx.res.writeHead(204, { 'cache-control': 'no-store' });
    ctx.res.end();
  });

  // ---- F15: user login files (`/me/credential-files`) ---------------------------------------
  // L1 owner-only (rows keyed by the bearer's user id; foreign rows are 404 alike).
  // L2 plaintext egress: value leaves only in a 200 of POST /me/credential-files/reveal to an
  //    odr_ bearer; audit rows carry agent/fileKey/bytes/fpTail/revision only.
  // L4 fixed allowlist: (agent, fileKey) must be in CREDENTIAL_FILE_TABLE (400 unknown_login_file).
  // L6 the odr_ PUT is the one deliberate widening of S2, fenced to this table, requires
  //    purpose.kind + expectedRevision, and is a CAS (409 login_file_conflict).
  // G6 limits: 96 KiB raw body (read fully, then reject), 64 KiB plaintext, hub JSON.parse, 8 rows/user,
  //    per-user hourly buckets (one login_file_denied row per window).
  async function credentialFileBudgetOr429(ctx: RequestContext, surface: CredentialFileSurface): Promise<boolean> {
    const taken = credentialFileLimiter.take(ctx.principal!.user.id, surface);
    if (taken.ok) return true;
    if (taken.firstDenial) {
      await store.appendAudit({
        ...auditBase(ctx),
        workspaceId: null,
        action: 'login_file_denied',
        target: ctx.principal!.apiKey.id,
        details: { reason: 'rate_limited', surface, keyId: ctx.principal!.apiKey.id, retryAfterSec: taken.retryAfterSec },
      });
    }
    ctx.res.setHeader('retry-after', String(taken.retryAfterSec));
    json(ctx.res, 429, { error: 'rate_limited', retryAfterSec: taken.retryAfterSec });
    return false;
  }

  route('POST', '/api/v1/me/credential-files/reveal', true, async (ctx) => {
    if (!(await runtimeKeyOr403(ctx))) {
      ctx.req.resume();
      return;
    }
    const body = await readJsonBody(ctx.req, 4 * 1024);
    const agent = typeof body.agent === 'string' ? body.agent : '';
    if (!lookupCredentialFile(agent, 'auth.json') && !lookupCredentialFile(agent, '.credentials.json')) return json(ctx.res, 400, { error: 'unknown_login_file' });
    const purpose = parseRunPurpose(body.purpose);
    if (!purpose) return json(ctx.res, 400, { error: 'invalid_request' });
    if (!(await credentialFileBudgetOr429(ctx, 'reveal'))) return;
    try {
      json(ctx.res, 200, await credentialFiles.reveal(ctx.principal!, agent, purpose, auditBase(ctx)));
    } catch (error) {
      if (error instanceof CredentialFileDisabledError) return json(ctx.res, 409, { error: 'credential_file_disabled', reason: error.reason, fileKey: error.fileKey });
      throw error;
    }
  });

  route('PUT', '/api/v1/me/credential-files/:agent/:fileKey', true, async (ctx) => {
    const kind = ctx.principal!.apiKey.kind;
    const spec = lookupCredentialFile(ctx.params.agent, ctx.params.fileKey);
    if (!spec) {
      await drainBody(ctx.req, CREDENTIAL_FILE_BODY_LIMIT).catch(() => Buffer.alloc(0));
      return json(ctx.res, 400, { error: 'unknown_login_file' });
    }
    const body = await readJsonBody(ctx.req, CREDENTIAL_FILE_BODY_LIMIT);
    const checked = checkCredentialFileValue(body.value);
    if (!checked.ok) return json(ctx.res, 400, { error: checked.error });
    if (body.method !== undefined && body.method !== spec.method) return json(ctx.res, 400, { error: 'invalid_credential_file_method' });
    if (kind === 'control') {
      if (body.purpose !== undefined || body.expectedRevision !== undefined) return json(ctx.res, 400, { error: 'invalid_request' });
      if (!(await credentialFileBudgetOr429(ctx, 'put'))) return;
      const outcome = await credentialFiles.put(ctx.principal!.user.id, spec.agent, spec.fileKey, spec.method, body.value as string, auditBase(ctx), { by: 'control' });
      if (outcome.kind === 'quota') return json(ctx.res, 409, { error: 'credential_file_quota' });
      if (outcome.kind === 'conflict') return json(ctx.res, 409, { error: 'login_file_conflict', currentRevision: outcome.currentRevision, fpTail: outcome.fpTail });
      const { kind: _kind, ...meta } = outcome;
      return json(ctx.res, 200, meta);
    }
    const purpose = parseRunPurpose(body.purpose);
    const expectedRevision = body.expectedRevision;
    if (!purpose || purpose.kind !== 'run' && purpose.kind !== 'routine') return json(ctx.res, 400, { error: 'invalid_request' });
    if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) return json(ctx.res, 400, { error: 'invalid_revision' });
    if (!(await credentialFileBudgetOr429(ctx, 'writeback'))) return;
    let outcome;
    try {
      outcome = await credentialFiles.put(ctx.principal!.user.id, spec.agent, spec.fileKey, spec.method, body.value as string, auditBase(ctx), { by: 'run', expectedRevision, purpose });
    } catch (error) {
      // G7 (M9): the row was disabled while the run held the bytes; fail closed, no write.
      if (error instanceof CredentialFileDisabledError) return json(ctx.res, 409, { error: 'credential_file_disabled', reason: error.reason, fileKey: error.fileKey });
      throw error;
    }
    if (outcome.kind === 'conflict') return json(ctx.res, 409, { error: 'login_file_conflict', currentRevision: outcome.currentRevision, fpTail: outcome.fpTail });
    if (outcome.kind === 'quota') return json(ctx.res, 409, { error: 'credential_file_quota' });
    const { kind: _kind, ...meta } = outcome;
    json(ctx.res, 200, meta);
  });

  route('DELETE', '/api/v1/me/credential-files/:agent/:fileKey', true, async (ctx) => {
    if (!controlKeyOr403(ctx)) {
      ctx.req.resume();
      return;
    }
    ctx.req.resume();
    const spec = lookupCredentialFile(ctx.params.agent, ctx.params.fileKey);
    if (!spec) return json(ctx.res, 400, { error: 'unknown_login_file' });
    await credentialFiles.delete(ctx.principal!.user.id, spec.agent, spec.fileKey, auditBase(ctx));
    ctx.res.writeHead(204, { 'cache-control': 'no-store' });
    ctx.res.end();
  });

  // ---- P1: credential scopes (`/me/credentials`, `/credential-bindings`, `/credential-route`) ----
  // C1 owner-only: credentials are created, edited, verified and deleted by their owner (foreign → 404).
  // C2 plaintext egress: a value leaves only in a 200 of `/me/credentials/:id/reveal` (owner, odr_)
  //    or `/credential-route` with `reveal:true` (odr_, route resolved here); one audit row each.
  // C3 bindings name the caller's own credential; Developer+ in the governing workspace
  //    (HUB_ADMIN_USERS for system); unbind = creator, Maintainer+ or admin.
  // C4 the route is `explicit > project > workspace > system`; the first layer holding a binding
  //    decides, a refused top binding never falls through to a wider layer.
  const CREDENTIAL_BODY_LIMIT = 96 * 1024;

  // ---- Feishu account links (docs/next/feishu.md §4) ---------------------------------------
  // Control key only: the agent-facing odr_ key can neither read nor change a
  // link. Every route acts on the caller's own row; no token, code, state or
  // verifier ever leaves in a response.
  const feishuError = (ctx: RequestContext, error: unknown): void => {
    if (error instanceof FeishuLinkError) return json(ctx.res, error.status, { error: error.code });
    throw error;
  };

  route('GET', '/api/v1/me/feishu', true, async (ctx) => {
    ctx.req.resume();
    if (!controlKeyOr403(ctx)) return;
    json(ctx.res, 200, await feishu.status(ctx.principal!.user));
  });

  route('POST', '/api/v1/me/feishu/link', true, async (ctx) => {
    if (!controlKeyOr403(ctx)) {
      ctx.req.resume();
      return;
    }
    const body = await readJsonBody(ctx.req, 4 * 1024);
    const raw = body.scopeGroups;
    if (raw !== undefined && (!Array.isArray(raw) || raw.length > 16 || raw.some((g) => typeof g !== 'string'))) {
      return json(ctx.res, 400, { error: 'invalid_scope_group' });
    }
    try {
      json(ctx.res, 200, await feishu.startLink(ctx.principal!.user, (raw as string[] | undefined) ?? []));
    } catch (error) {
      if (error instanceof FeishuLinkError && error.code === 'feishu_too_many_pending') {
        ctx.res.setHeader('retry-after', '600');
        return json(ctx.res, 429, { error: 'rate_limited', retryAfterSec: 600 });
      }
      feishuError(ctx, error);
    }
  });

  // QR linking (§3a): the hub begins Feishu's registration device flow and
  // polls it; callers read the session (status + QR URL) until it settles.
  const onboardOr404 = (ctx: RequestContext): boolean => {
    if (feishu.methods.includes('qr')) return true;
    json(ctx.res, 404, { error: 'feishu_not_configured' });
    return false;
  };

  route('POST', '/api/v1/me/feishu/onboard', true, async (ctx) => {
    if (!controlKeyOr403(ctx) || !onboardOr404(ctx)) {
      ctx.req.resume();
      return;
    }
    const body = await readJsonBody(ctx.req, 1024);
    const user = ctx.principal!.user;
    // A scan replaces the link: only on an explicit re-link, never silently.
    if (body.relink !== true && (await feishu.hasLink(user.id))) return json(ctx.res, 409, { error: 'feishu_already_linked' });
    // Shown on Feishu's scan page: printable characters only, whatever the display name holds.
    // eslint-disable-next-line no-control-regex
    const who = (user.gitlabUsername ?? user.name).replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, '').trim().slice(0, 48) || user.id;
    const label = `Design Loom · @${who}`;
    try {
      json(ctx.res, 200, await feishuOnboard.begin(user.id, label));
    } catch (error) {
      if (error instanceof FeishuOnboardRateLimitedError) {
        ctx.res.setHeader('retry-after', String(error.retryAfterSec));
        return json(ctx.res, 429, { error: 'rate_limited', retryAfterSec: error.retryAfterSec });
      }
      if (error instanceof FeishuUnavailableError) return json(ctx.res, 503, { error: 'feishu_unavailable' });
      throw error;
    }
  });

  route('GET', '/api/v1/me/feishu/onboard/:id', true, async (ctx) => {
    ctx.req.resume();
    if (!controlKeyOr403(ctx) || !onboardOr404(ctx)) return;
    const view = feishuOnboard.get(ctx.principal!.user.id, ctx.params.id);
    if (!view) return json(ctx.res, 404, { error: 'feishu_onboard_not_found' });
    json(ctx.res, 200, view);
  });

  route('DELETE', '/api/v1/me/feishu/onboard/:id', true, async (ctx) => {
    ctx.req.resume();
    if (!controlKeyOr403(ctx) || !onboardOr404(ctx)) return;
    const view = feishuOnboard.cancel(ctx.principal!.user.id, ctx.params.id);
    if (!view) return json(ctx.res, 404, { error: 'feishu_onboard_not_found' });
    json(ctx.res, 200, view);
  });

  route('POST', '/api/v1/me/feishu/callback', true, async (ctx) => {
    if (!controlKeyOr403(ctx)) {
      ctx.req.resume();
      return;
    }
    const body = await readJsonBody(ctx.req, 8 * 1024);
    const state = typeof body.state === 'string' ? body.state : '';
    const code = typeof body.code === 'string' && body.code.length > 0 ? body.code : null;
    const error = typeof body.error === 'string' && body.error.length > 0 ? body.error.slice(0, 64) : null;
    try {
      json(ctx.res, 200, await feishu.completeLink(ctx.principal!.user, { state, code, error }, auditBase(ctx)));
    } catch (err) {
      feishuError(ctx, err);
    }
  });

  // ---- User authorization: the second scan (specs/current/feishu-requirements.md §2) ---------
  const authorizeOr404 = (ctx: RequestContext): boolean => {
    if (feishuAuthorize.enabled && feishu.methods.includes('qr')) return true;
    json(ctx.res, 404, { error: 'feishu_not_configured' });
    return false;
  };

  route('POST', '/api/v1/me/feishu/authorize', true, async (ctx) => {
    if (!controlKeyOr403(ctx) || !authorizeOr404(ctx)) {
      ctx.req.resume();
      return;
    }
    const { extension } = await readJsonBody(ctx.req, 1024);
    if (extension !== undefined && !isFeishuAuthorizationExtension(extension)) {
      return json(ctx.res, 400, { error: 'feishu_invalid_request' });
    }
    try {
      json(ctx.res, 200, await feishuAuthorize.begin(ctx.principal!.user.id, extension));
    } catch (error) {
      if (error instanceof FeishuAuthorizeUnavailableError) return json(ctx.res, 409, { error: error.code });
      if (error instanceof FeishuAuthorizeRateLimitedError) {
        ctx.res.setHeader('retry-after', String(error.retryAfterSec));
        return json(ctx.res, 429, { error: 'rate_limited', retryAfterSec: error.retryAfterSec });
      }
      if (error instanceof FeishuUnavailableError) return json(ctx.res, 503, { error: 'feishu_unavailable' });
      if (error instanceof FeishuApiError) {
        log(`[od-hub] feishu device authorization refused user=${ctx.principal!.user.id} http=${error.httpStatus} code=${error.feishuCode ?? 'none'}`);
        return json(ctx.res, 502, { error: 'feishu_exchange_failed' });
      }
      throw error;
    }
  });

  route('GET', '/api/v1/me/feishu/authorize/:id', true, async (ctx) => {
    ctx.req.resume();
    if (!controlKeyOr403(ctx) || !authorizeOr404(ctx)) return;
    const view = feishuAuthorize.get(ctx.principal!.user.id, ctx.params.id);
    if (!view) return json(ctx.res, 404, { error: 'feishu_onboard_not_found' });
    json(ctx.res, 200, view);
  });

  route('DELETE', '/api/v1/me/feishu/authorize/:id', true, async (ctx) => {
    ctx.req.resume();
    if (!controlKeyOr403(ctx) || !authorizeOr404(ctx)) return;
    const view = feishuAuthorize.cancel(ctx.principal!.user.id, ctx.params.id);
    if (!view) return json(ctx.res, 404, { error: 'feishu_onboard_not_found' });
    json(ctx.res, 200, view);
  });

  // ---- Document operations (spec §3, §9): the hub calls Feishu, the caller gets content ---------
  // A closed list of named operations on the caller's own authorization. The
  // runtime key (odr_) is refused like every /me/feishu route.
  const feishuDocError = (ctx: RequestContext, error: unknown): void => {
    if (error instanceof FeishuDocError) {
      if (error.detail.retryAfterSec) ctx.res.setHeader('retry-after', String(error.detail.retryAfterSec));
      return json(ctx.res, error.status, {
        error: error.code,
        ...(error.detail.reason ? { reason: error.detail.reason } : {}),
        ...(error.detail.missing ? { missing: error.detail.missing } : {}),
        ...(error.detail.feishuCode != null ? { feishuCode: error.detail.feishuCode } : {}),
        ...(error.detail.retryAfterSec ? { retryAfterSec: error.detail.retryAfterSec } : {}),
      });
    }
    throw error;
  };

  // ---- Write allow-list (spec §3a): admins only, control key only --------------------------
  const feishuAdminOr403 = async (ctx: RequestContext): Promise<boolean> => {
    if (!(await operatorControlKeyOrDeny(ctx.principal!, ctx.req, '/api/v1/admin/feishu/write-allowlist'))) {
      json(ctx.res, 403, { error: 'control_key_required' });
      return false;
    }
    if (!config.adminUserIds.includes(ctx.principal!.user.id)) {
      json(ctx.res, 403, { error: 'admin_required' });
      return false;
    }
    return true;
  };
  const allowlistView = async () => ({ entries: await feishuDocs.allowlist(), dryRunForced: config.feishu.writeDryRun });

  route('GET', '/api/v1/admin/feishu/write-allowlist', true, async (ctx) => {
    ctx.req.resume();
    if (!(await feishuAdminOr403(ctx))) return;
    json(ctx.res, 200, await allowlistView());
  });

  for (const method of ['POST', 'DELETE'] as const) {
    route(method, '/api/v1/admin/feishu/write-allowlist', true, async (ctx) => {
      if (!(await feishuAdminOr403(ctx))) {
        ctx.req.resume();
        return;
      }
      const body = await readJsonBody(ctx.req, 4 * 1024);
      try {
        const entry = parseAllowEntry(body);
        const allow = feishuStore;
        if (!allow) return json(ctx.res, 404, { error: 'feishu_not_configured' });
        const at = now().toISOString();
        let changed = true;
        if (method === 'POST') await allow.addFeishuWriteAllow({ ...entry, addedBy: ctx.principal!.user.id, addedAt: at });
        else changed = await allow.removeFeishuWriteAllow(entry.spaceId, entry.parentNodeToken);
        if (changed) {
          await store.appendAudit({ ...auditBase(ctx), workspaceId: null, action: method === 'POST' ? 'feishu_write_allowlist_add' : 'feishu_write_allowlist_remove', target: entry.spaceId, details: { spaceId: entry.spaceId, parentNodeToken: entry.parentNodeToken } });
        }
        json(ctx.res, 200, await allowlistView());
      } catch (error) {
        feishuDocError(ctx, error);
      }
    });
  }

  // ---- Project location (spec §4) ---------------------------------------------------------
  // Trust boundary (written down on purpose): the hub cannot see Design Loom
  // project roles — projects and their permissions live in the daemon, keyed
  // by the daemon's project id — so it relies on the daemon having checked
  // project-level authority for the caller's own control key. A daemon that
  // lied could only point a project at a location that is ALREADY inside the
  // admin's allow-list and visible to that user; the hard guards (allow-list,
  // registry of our own documents) never depend on this route.
  route('GET', '/api/v1/me/feishu/projects/:key/target', true, async (ctx) => {
    ctx.req.resume();
    if (!controlKeyOr403(ctx)) return;
    try {
      const target = await feishuDocs.projectTarget(parseProjectKey(ctx.params.key));
      const labels = target && ctx.url.searchParams.get('labels') === '1'
        ? await feishuDocs.projectTargetLabels(ctx.principal!.user.id, target).catch(() => ({})) : {};
      json(ctx.res, 200, { projectKey: ctx.params.key, target: target ? {
        spaceId: target.spaceId, parentNodeToken: target.parentNodeToken, setAt: target.setAt, ...labels,
      } : null });
    } catch (error) {
      feishuDocError(ctx, error);
    }
  });

  route('PUT', '/api/v1/me/feishu/projects/:key/target', true, async (ctx) => {
    if (!controlKeyOr403(ctx)) {
      ctx.req.resume();
      return;
    }
    const body = await readJsonBody(ctx.req, 4 * 1024);
    try {
      const key = parseProjectKey(ctx.params.key);
      const entry = parseAllowEntry(body);
      if (!entry.parentNodeToken) return json(ctx.res, 400, { error: 'feishu_invalid_request', reason: 'parentNodeToken_required' });
      const target = await feishuDocs.setProjectTarget(ctx.principal!.user.id, key, { spaceId: entry.spaceId, parentNodeToken: entry.parentNodeToken });
      json(ctx.res, 200, { projectKey: key, target: { spaceId: target.spaceId, parentNodeToken: target.parentNodeToken, setAt: target.setAt } });
    } catch (error) {
      feishuDocError(ctx, error);
    }
  });

  route('POST', '/api/v1/me/feishu/docs/:op', true, async (ctx) => {
    if (!controlKeyOr403(ctx)) {
      ctx.req.resume();
      return;
    }
    const op = ctx.params.op;
    if (!(FEISHU_DOC_OPS as readonly string[]).includes(op)) {
      ctx.req.resume();
      return json(ctx.res, 404, { error: 'unknown_operation' });
    }
    if (!feishu.enabled) {
      ctx.req.resume();
      return json(ctx.res, 404, { error: 'feishu_not_configured' });
    }
    const body = await readJsonBody(ctx.req, 2 * 1024 * 1024);
    try {
      json(ctx.res, 200, await runFeishuDocOp(feishuDocs, ctx.principal!.user.id, op, body));
    } catch (error) {
      feishuDocError(ctx, error);
    }
  });

  // ---- Feishu Bot, IM group import, and Task v2 ticket bridge ----------------------------------
  const feishuBotError = (ctx: RequestContext, error: unknown): void => {
    if (error instanceof FeishuBotError) {
      if (error.detail.retryAfterSec) ctx.res.setHeader('retry-after', String(error.detail.retryAfterSec));
      return json(ctx.res, error.status, {
        error: error.code,
        ...(error.detail.reason ? { reason: error.detail.reason } : {}),
        ...(error.detail.missing ? { missing: error.detail.missing } : {}),
        ...(error.detail.feishuCode != null ? { feishuCode: error.detail.feishuCode } : {}),
        ...(error.detail.retryAfterSec ? { retryAfterSec: error.detail.retryAfterSec } : {}),
      });
    }
    throw error;
  };

  // Provider callbacks authenticate against the exact body and application
  // secrets. Hub keys are used only on the sender's separate inbox routes.
  route('POST', '/api/v1/feishu/events', false, async ({ req, res }) => {
    if (!intake) {
      req.resume();
      return json(res, 404, { error: 'feishu_not_configured' });
    }
    const raw = await drainBody(req, 64 * 1024);
    const receivedAt = now();
    try {
      const callback = verifyFeishuCallback(raw, req.headers, intake.config, intake.appId, receivedAt);
      if ('challenge' in callback) return json(res, 200, callback);
      const message = await readFeishuGroupIntake(callback.event, receivedAt, () => feishuBot.deploymentBotOpenId());
      if (message) intake.store.accept(message, receivedAt);
      return json(res, 200, { code: 0 });
    } catch (error) {
      if (error instanceof FeishuEventVerificationError) return json(res, 401, { error: 'feishu_event_invalid' });
      if (error instanceof FeishuBotError) return json(res, 503, { error: 'feishu_unavailable' });
      throw error;
    }
  });

  route('GET', '/api/v1/me/feishu/intake', 'without-renewal', (ctx) => {
    if (!controlKeyOr403(ctx)) return;
    if (!intake) return json(ctx.res, 404, { error: 'feishu_not_configured' });
    const chatId = ctx.url.searchParams.get('chat_id') ?? '';
    const sentAfter = ctx.url.searchParams.get('sent_after') ?? '0';
    if (!FEISHU_INTAKE_CHAT_ID.test(chatId) || !/^\d{1,15}$/u.test(sentAfter)) return json(ctx.res, 400, { error: 'feishu_invalid_request' });
    const entries = intake.store.pending(ctx.principal!.user.id, intake.appId, chatId, now(), Number(sentAfter));
    return json(ctx.res, 200, { entries });
  });

  route('POST', '/api/v1/me/feishu/intake/:id/ack', 'without-renewal', (ctx) => {
    ctx.req.resume();
    if (!controlKeyOr403(ctx)) return;
    if (!intake) return json(ctx.res, 404, { error: 'feishu_not_configured' });
    const id = ctx.params.id ?? '';
    if (!/^[0-9a-f]{64}$/u.test(id)) return json(ctx.res, 400, { error: 'feishu_invalid_request' });
    intake.store.acknowledge(ctx.principal!.user.id, intake.appId, id, now());
    return json(ctx.res, 200, { ok: true });
  });

  route('POST', '/api/v1/me/feishu/bot/notify', true, async (ctx) => {
    if (!controlKeyOr403(ctx)) {
      ctx.req.resume();
      return;
    }
    const body = await readJsonBody(ctx.req, 64 * 1024);
    try {
      const channel = body.channel === 'webhook' || body.channel === 'app' || body.channel === 'auto' ? body.channel : 'auto';
      const result = await feishuBot.notifyBot(ctx.principal!.user.id, {
        channel,
        ...(typeof body.webhookUrl === 'string' ? { webhookUrl: body.webhookUrl } : {}),
        ...(typeof body.webhookSecret === 'string' ? { webhookSecret: body.webhookSecret } : {}),
        ...(typeof body.chatId === 'string' ? { chatId: body.chatId } : {}),
        eventType: typeof body.eventType === 'string' ? body.eventType : 'test',
        title: typeof body.title === 'string' ? body.title : 'Design Loom Notification',
        summary: typeof body.summary === 'string' ? body.summary : '',
        ...(typeof body.actionUrl === 'string' ? { actionUrl: body.actionUrl } : {}),
      }, auditBase(ctx));
      json(ctx.res, 200, result);
    } catch (error) {
      feishuBotError(ctx, error);
    }
  });

  route('POST', '/api/v1/me/feishu/im/chats', true, async (ctx) => {
    if (!controlKeyOr403(ctx)) {
      ctx.req.resume();
      return;
    }
    if (!feishu.enabled) {
      ctx.req.resume();
      return json(ctx.res, 404, { error: 'feishu_not_configured' });
    }
    const body = await readJsonBody(ctx.req, 4 * 1024);
    try {
      const pageSize = typeof body.pageSize === 'number' && Number.isFinite(body.pageSize) ? Math.min(100, Math.max(1, Math.floor(body.pageSize))) : undefined;
      const pageToken = typeof body.pageToken === 'string' ? body.pageToken : undefined;
      json(ctx.res, 200, await feishuBot.listImChats(ctx.principal!.user.id, { pageSize, pageToken }));
    } catch (error) {
      feishuBotError(ctx, error);
    }
  });

  route('POST', '/api/v1/me/feishu/im/messages', true, async (ctx) => {
    if (!controlKeyOr403(ctx)) {
      ctx.req.resume();
      return;
    }
    if (!feishu.enabled) {
      ctx.req.resume();
      return json(ctx.res, 404, { error: 'feishu_not_configured' });
    }
    const body = await readJsonBody(ctx.req, 4 * 1024);
    const chatId = typeof body.chatId === 'string' ? body.chatId.trim() : '';
    if (!chatId) return json(ctx.res, 400, { error: 'feishu_invalid_request', reason: 'chatId_required' });
    try {
      const pageSize = typeof body.pageSize === 'number' && Number.isFinite(body.pageSize) ? Math.min(50, Math.max(1, Math.floor(body.pageSize))) : undefined;
      const pageToken = typeof body.pageToken === 'string' ? body.pageToken : undefined;
      json(ctx.res, 200, await feishuBot.listImMessages(ctx.principal!.user.id, { chatId, pageSize, pageToken }));
    } catch (error) {
      feishuBotError(ctx, error);
    }
  });

  route('POST', '/api/v1/me/feishu/tickets', true, async (ctx) => {
    if (!controlKeyOr403(ctx)) {
      ctx.req.resume();
      return;
    }
    if (!feishu.enabled) {
      ctx.req.resume();
      return json(ctx.res, 404, { error: 'feishu_not_configured' });
    }
    const body = await readJsonBody(ctx.req, 32 * 1024);
    try {
      const ticket = await feishuBot.createTicket(ctx.principal!.user.id, {
        summary: typeof body.summary === 'string' ? body.summary : (typeof body.title === 'string' ? body.title : ''),
        ...(typeof body.description === 'string' ? { description: body.description } : {}),
        ...(typeof body.actionUrl === 'string' ? { actionUrl: body.actionUrl } : {}),
        ...(typeof body.backend === 'string' ? { backend: body.backend } : {}),
      }, auditBase(ctx));
      json(ctx.res, 200, ticket);
    } catch (error) {
      feishuBotError(ctx, error);
    }
  });

  route('GET', '/api/v1/me/feishu/tickets/:id', true, async (ctx) => {
    ctx.req.resume();
    if (!controlKeyOr403(ctx)) return;
    if (!feishu.enabled) return json(ctx.res, 404, { error: 'feishu_not_configured' });
    try {
      json(ctx.res, 200, await feishuBot.getTicket(ctx.principal!.user.id, ctx.params.id));
    } catch (error) {
      feishuBotError(ctx, error);
    }
  });

  route('PATCH', '/api/v1/me/feishu/tickets/:id', true, async (ctx) => {
    if (!controlKeyOr403(ctx)) {
      ctx.req.resume();
      return;
    }
    if (!feishu.enabled) {
      ctx.req.resume();
      return json(ctx.res, 404, { error: 'feishu_not_configured' });
    }
    const body = await readJsonBody(ctx.req, 16 * 1024);
    try {
      const status = body.status === 'todo' || body.status === 'in_progress' || body.status === 'in_review' || body.status === 'done'
        ? body.status
        : undefined;
      json(ctx.res, 200, await feishuBot.updateTicket(ctx.principal!.user.id, ctx.params.id, {
        ...(status !== undefined ? { status } : {}),
        ...(typeof body.summary === 'string' ? { summary: body.summary } : {}),
        ...(typeof body.description === 'string' ? { description: body.description } : {}),
      }));
    } catch (error) {
      feishuBotError(ctx, error);
    }
  });

  route('DELETE', '/api/v1/me/feishu', true, async (ctx) => {
    ctx.req.resume();
    if (!controlKeyOr403(ctx)) return;
    feishuAuthorize.forget(ctx.principal!.user.id);
    try {
      json(ctx.res, 200, await feishu.unlink(ctx.principal!.user, auditBase(ctx)));
    } catch (error) {
      feishuError(ctx, error);
    }
  });

  function credentialError(ctx: RequestContext, error: unknown): void {
    if (error instanceof CredentialServiceError) return json(ctx.res, error.status, { error: error.code });
    throw error;
  }

  function parseRouteRequest(body: Record<string, unknown>): RouteRequest | null {
    const runner = body.runner;
    if (typeof runner !== 'string' || !RUNNER_PATTERN.test(runner)) return null;
    const projectId = body.projectId === undefined || body.projectId === null ? null : body.projectId;
    const workspaceId = body.workspaceId === undefined || body.workspaceId === null ? null : body.workspaceId;
    const explicit = body.explicitCredentialId === undefined || body.explicitCredentialId === null ? null : body.explicitCredentialId;
    if (projectId !== null && (typeof projectId !== 'string' || !parseScope(`project:${projectId}`))) return null;
    if (workspaceId !== null && !isWorkspaceIdLike(workspaceId)) return null;
    if (explicit !== null && (typeof explicit !== 'string' || !CREDENTIAL_ID_PATTERN.test(explicit))) return null;
    return { projectId: projectId as string | null, workspaceId: workspaceId as string | null, runner, explicitCredentialId: explicit as string | null };
  }

  route('GET', '/api/v1/me/credentials', true, async (ctx) => {
    // Lazy, idempotent BYOK → custom-provider migration for this user (byok-migration.ts).
    await byokMigration.migrateUser(ctx.principal!.user.id, auditBase(ctx));
    json(ctx.res, 200, { credentials: await credentials.list(ctx.principal!.user.id) });
  });

  route('POST', '/api/v1/me/credentials', true, async (ctx) => {
    if (!controlKeyOr403(ctx)) {
      ctx.req.resume();
      return;
    }
    const body = await readJsonBody(ctx.req, CREDENTIAL_BODY_LIMIT);
    const checked = validateCreateCredential(body);
    if (!checked.ok) return json(ctx.res, 400, { error: checked.error });
    try {
      json(ctx.res, 201, await credentials.create(ctx.principal!.user.id, checked.input, auditBase(ctx)));
    } catch (error) {
      credentialError(ctx, error);
    }
  });

  route('PATCH', '/api/v1/me/credentials/:id', true, async (ctx) => {
    if (!controlKeyOr403(ctx)) {
      ctx.req.resume();
      return;
    }
    const id = ctx.params.id;
    const body = await readJsonBody(ctx.req, CREDENTIAL_BODY_LIMIT);
    if (!CREDENTIAL_ID_PATTERN.test(id)) return json(ctx.res, 404, { error: 'credential_not_found' });
    const patch: { name?: string; status?: 'active' | 'disabled'; agents?: string[]; settings?: Record<string, unknown>; secret?: string } = {};
    if (body.name !== undefined) {
      if (typeof body.name !== 'string' || !body.name.trim() || body.name.trim().length > 80 || /[\x00-\x1f\x7f]/.test(body.name)) return json(ctx.res, 400, { error: 'invalid_credential_name' });
      patch.name = body.name.trim();
    }
    if (body.status !== undefined) {
      if (body.status !== 'active' && body.status !== 'disabled') return json(ctx.res, 400, { error: 'invalid_status' });
      patch.status = body.status;
    }
    if (body.agents !== undefined) {
      const agents = validateAgents(body.agents);
      if (!agents) return json(ctx.res, 400, { error: 'invalid_agents' });
      patch.agents = agents;
    }
    if (body.settings !== undefined) {
      const settings = validateSettings(body.settings);
      if (!settings) return json(ctx.res, 400, { error: 'invalid_settings' });
      patch.settings = settings;
    }
    if (body.secret !== undefined) {
      if (typeof body.secret !== 'string' || body.secret.length === 0 || Buffer.byteLength(body.secret, 'utf8') > 65536) return json(ctx.res, 400, { error: 'invalid_secret_value' });
      patch.secret = body.secret;
    }
    try {
      json(ctx.res, 200, await credentials.update(ctx.principal!.user.id, id, patch, auditBase(ctx)));
    } catch (error) {
      credentialError(ctx, error);
    }
  });

  route('DELETE', '/api/v1/me/credentials/:id', true, async (ctx) => {
    if (!controlKeyOr403(ctx)) {
      ctx.req.resume();
      return;
    }
    ctx.req.resume();
    const id = ctx.params.id;
    if (!CREDENTIAL_ID_PATTERN.test(id)) return json(ctx.res, 404, { error: 'credential_not_found' });
    try {
      const deleted = await credentials.remove(ctx.principal!.user.id, id, auditBase(ctx));
      if (!deleted) return json(ctx.res, 404, { error: 'credential_not_found' });
      ctx.res.writeHead(204, { 'cache-control': 'no-store' });
      ctx.res.end();
    } catch (error) {
      credentialError(ctx, error);
    }
  });

  route('PUT', '/api/v1/me/credentials/:id/verification', true, async (ctx) => {
    if (!controlKeyOr403(ctx)) {
      ctx.req.resume();
      return;
    }
    const id = ctx.params.id;
    const body = await readJsonBody(ctx.req, 16 * 1024);
    if (!CREDENTIAL_ID_PATTERN.test(id)) return json(ctx.res, 404, { error: 'credential_not_found' });
    if (typeof body.ok !== 'boolean') return json(ctx.res, 400, { error: 'invalid_request' });
    const error = typeof body.error === 'string' ? body.error : null;
    const models = Array.isArray(body.models) ? body.models.filter((m): m is string => typeof m === 'string' && m.length <= 128) : undefined;
    try {
      json(ctx.res, 200, await credentials.recordVerification(ctx.principal!.user.id, id, { ok: body.ok, error, ...(models ? { models } : {}) }, auditBase(ctx)));
    } catch (err) {
      credentialError(ctx, err);
    }
  });

  route('POST', '/api/v1/me/credentials/:id/reveal', true, async (ctx) => {
    if (!(await runtimeKeyOr403(ctx))) {
      ctx.req.resume();
      return;
    }
    const id = ctx.params.id;
    const body = await readJsonBody(ctx.req, 4 * 1024);
    if (!CREDENTIAL_ID_PATTERN.test(id)) return json(ctx.res, 404, { error: 'credential_not_found' });
    const purpose = parseRunPurpose(body.purpose);
    if (!purpose) return json(ctx.res, 400, { error: 'invalid_request' });
    try {
      json(ctx.res, 200, await credentials.revealOwn(ctx.principal!, id, purpose, auditBase(ctx)));
    } catch (error) {
      credentialError(ctx, error);
    }
  });

  route('GET', '/api/v1/me/credentials/:id/audit', true, async (ctx) => {
    const id = ctx.params.id;
    if (!CREDENTIAL_ID_PATTERN.test(id)) return json(ctx.res, 404, { error: 'credential_not_found' });
    const limitRaw = Number(ctx.url.searchParams.get('limit') ?? 100);
    try {
      const rows = await credentials.auditFor(ctx.principal!.user.id, id, Number.isFinite(limitRaw) ? limitRaw : 100);
      json(ctx.res, 200, {
        credentialId: id,
        entries: rows.map((row) => ({ id: row.id, at: row.at, action: row.action, actorUserId: row.actorUserId, details: row.details ?? {} })),
      });
    } catch (error) {
      credentialError(ctx, error);
    }
  });

  route('GET', '/api/v1/credential-bindings', true, async (ctx) => {
    const scope = parseScope(ctx.url.searchParams.get('scope'));
    if (!scope) return json(ctx.res, 400, { error: 'invalid_scope' });
    const workspaceId = ctx.url.searchParams.get('workspaceId');
    if (scope.kind === 'project' && !isWorkspaceIdLike(workspaceId)) return json(ctx.res, 400, { error: 'workspace_required' });
    try {
      json(ctx.res, 200, { scope: ctx.url.searchParams.get('scope'), ...(await credentials.listBindings(ctx.principal!.user.id, scope, scope.kind === 'project' ? workspaceId : null)) });
    } catch (error) {
      credentialError(ctx, error);
    }
  });

  route('PUT', '/api/v1/credential-bindings', true, async (ctx) => {
    if (!controlKeyOr403(ctx)) {
      ctx.req.resume();
      return;
    }
    const body = await readJsonBody(ctx.req, 16 * 1024);
    const scope = parseScope(body.scope);
    if (!scope) return json(ctx.res, 400, { error: 'invalid_scope' });
    if (typeof body.runner !== 'string' || !RUNNER_PATTERN.test(body.runner)) return json(ctx.res, 400, { error: 'invalid_runner' });
    if (typeof body.credentialId !== 'string' || !CREDENTIAL_ID_PATTERN.test(body.credentialId)) return json(ctx.res, 404, { error: 'credential_not_found' });
    const workspaceId = body.workspaceId === undefined || body.workspaceId === null ? null : body.workspaceId;
    if (workspaceId !== null && !isWorkspaceIdLike(workspaceId)) return json(ctx.res, 400, { error: 'workspace_required' });
    const modelMapping = validateModelMapping(body.modelMapping);
    if (modelMapping === 'invalid') return json(ctx.res, 400, { error: 'invalid_model_mapping' });
    try {
      const result = await credentials.bind(ctx.principal!.user.id, { scope, workspaceId: workspaceId as string | null, runner: body.runner, credentialId: body.credentialId, modelMapping }, auditBase(ctx));
      // The first binding of a credential migrated from a BYOK profile retires that profile.
      const bound = await credentials.describe(body.credentialId);
      if (bound) await byokMigration.retireProfile(ctx.principal!.user.id, bound.id, bound.settings, auditBase(ctx)).catch((error: unknown) => log(`byok retire failed: ${error instanceof Error ? error.message : String(error)}`));
      json(ctx.res, result.created ? 201 : 200, result);
    } catch (error) {
      credentialError(ctx, error);
    }
  });

  route('GET', '/api/v1/credential-bindings/:id', true, async (ctx) => {
    const binding = await credentials.getBinding(ctx.principal!.user.id, ctx.params.id);
    if (!binding) return json(ctx.res, 404, { error: 'binding_not_found' });
    json(ctx.res, 200, binding);
  });

  route('PATCH', '/api/v1/credential-bindings/:id', true, async (ctx) => {
    if (!controlKeyOr403(ctx)) {
      ctx.req.resume();
      return;
    }
    const body = await readJsonBody(ctx.req, 16 * 1024);
    const modelMapping = validateModelMapping(body.modelMapping);
    if (modelMapping === 'invalid') return json(ctx.res, 400, { error: 'invalid_model_mapping' });
    try {
      json(ctx.res, 200, await credentials.setModelMapping(ctx.principal!.user.id, ctx.params.id, modelMapping, auditBase(ctx)));
    } catch (error) {
      credentialError(ctx, error);
    }
  });

  route('DELETE', '/api/v1/credential-bindings/:id', true, async (ctx) => {
    if (!controlKeyOr403(ctx)) {
      ctx.req.resume();
      return;
    }
    ctx.req.resume();
    try {
      const deleted = await credentials.unbind(ctx.principal!.user.id, ctx.params.id, auditBase(ctx));
      if (!deleted) return json(ctx.res, 404, { error: 'binding_not_found' });
      ctx.res.writeHead(204, { 'cache-control': 'no-store' });
      ctx.res.end();
    } catch (error) {
      credentialError(ctx, error);
    }
  });

  route('POST', '/api/v1/credential-route', true, async (ctx) => {
    const body = await readJsonBody(ctx.req, 4 * 1024);
    const request = parseRouteRequest(body);
    if (!request) return json(ctx.res, 400, { error: 'invalid_request' });
    const reveal = body.reveal === true;
    let purpose = null;
    if (reveal) {
      if (!(await runtimeKeyOr403(ctx))) return;
      purpose = parseRunPurpose(body.purpose);
      if (!purpose) return json(ctx.res, 400, { error: 'invalid_request' });
    }
    try {
      json(ctx.res, 200, await credentials.resolve(ctx.principal!, request, { reveal, purpose, audit: auditBase(ctx) }));
    } catch (error) {
      credentialError(ctx, error);
    }
  });

  // A live run's route no longer picks its credential? The hub re-decides and audits (odr_ of the run actor).
  route('POST', '/api/v1/credentials/:id/revoked-running', true, async (ctx) => {
    if (!(await runtimeKeyOr403(ctx))) {
      ctx.req.resume();
      return;
    }
    const id = ctx.params.id;
    const body = await readJsonBody(ctx.req, 4 * 1024);
    if (!CREDENTIAL_ID_PATTERN.test(id)) return json(ctx.res, 404, { error: 'credential_not_found' });
    const routeReq = body.route && typeof body.route === 'object' && !Array.isArray(body.route) ? parseRouteRequest(body.route as Record<string, unknown>) : null;
    const purpose = parseRunPurpose(body.purpose);
    const runId = typeof body.runId === 'string' && /^[\x21-\x7e]{1,128}$/.test(body.runId) ? body.runId : purpose?.runId ?? null;
    const bindingId = body.bindingId === undefined || body.bindingId === null ? null : body.bindingId;
    if (!routeReq || !purpose || !runId || (bindingId !== null && (typeof bindingId !== 'string' || !/^cbd_[A-Za-z0-9_-]{8,64}$/.test(bindingId)))) {
      return json(ctx.res, 400, { error: 'invalid_request' });
    }
    json(ctx.res, 200, await credentials.confirmRevokedRunning(ctx.principal!, id, { route: routeReq, bindingId: bindingId as string | null, runId, purpose }, auditBase(ctx)));
  });

  // P1 owner sweep on demand (hub administrators, control key). The daily timer runs the same pass.
  route('POST', '/api/v1/admin/credentials/owner-sweep', true, async (ctx) => {
    ctx.req.resume();
    if (!(await operatorControlKeyOrDeny(ctx.principal!, ctx.req, '/api/v1/admin/credentials/owner-sweep'))) return json(ctx.res, 403, { error: 'control_key_required' });
    if (!credentials.isAdmin(ctx.principal!.user.id)) return json(ctx.res, 403, { error: 'admin_required' });
    json(ctx.res, 200, await runOwnerSweep());
  });

  route('PUT', '/api/v1/credentials/:id/login-file', true, async (ctx) => {
    if (!(await runtimeKeyOr403(ctx))) {
      ctx.req.resume();
      return;
    }
    const id = ctx.params.id;
    const body = await readJsonBody(ctx.req, CREDENTIAL_BODY_LIMIT);
    if (!CREDENTIAL_ID_PATTERN.test(id)) return json(ctx.res, 404, { error: 'credential_not_found' });
    const routeReq = body.route && typeof body.route === 'object' && !Array.isArray(body.route) ? parseRouteRequest(body.route as Record<string, unknown>) : null;
    const purpose = parseRunPurpose(body.purpose);
    const expectedRevision = body.expectedRevision;
    if (!routeReq || !purpose || typeof body.fileKey !== 'string' || typeof body.value !== 'string') return json(ctx.res, 400, { error: 'invalid_request' });
    if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) return json(ctx.res, 400, { error: 'invalid_revision' });
    try {
      JSON.parse(body.value);
    } catch {
      return json(ctx.res, 400, { error: 'login_file_not_json' });
    }
    const outcome = await credentials.writeBackLogin(ctx.principal!, id, { route: routeReq, fileKey: body.fileKey, value: body.value, expectedRevision, purpose }, auditBase(ctx));
    if (outcome.kind === 'conflict') return json(ctx.res, 409, { error: 'login_file_conflict', currentRevision: outcome.currentRevision });
    if (outcome.kind === 'denied') return json(ctx.res, 403, { error: 'route_denied', reason: outcome.reason });
    json(ctx.res, 200, { revision: outcome.revision });
  });

  // ---- F14b §5: eligible groups for the create-in-group picker -----------------------------
  // Read-only, `odc_` or `odr_`, no audit row (a non-secret read like /workspaces). The only
  // GitLab REST the hub proxies (D5): listGroups + getGroupMember, floor-clamped >= 30.
  // #27 G1 — "what did agents read with my GitLab account": the caller's own
  // `secret_read` rows whose purpose was a read lease (`operation:'read'`),
  // newest first. Claims only (recorded before the read); never a token or tail.
  route('GET', '/api/v1/me/gitlab-reads', true, async (ctx) => {
    const q = ctx.url.searchParams;
    const limitRaw = q.get('limit');
    const cursorRaw = q.get('cursor');
    const limit = limitRaw === null ? 50 : /^\d+$/.test(limitRaw) ? Number.parseInt(limitRaw, 10) : 0;
    if (limit < 1 || limit > 200) return json(ctx.res, 400, { error: 'invalid_request' });
    let beforeId: number | null = null;
    if (cursorRaw !== null) {
      if (!/^[1-9]\d{0,15}$/.test(cursorRaw)) return json(ctx.res, 400, { error: 'invalid_request' });
      beforeId = Number.parseInt(cursorRaw, 10);
    }
    const rows = await store.listGitLabReadLeases(ctx.principal!.user.id, beforeId, limit + 1);
    const page = rows.slice(0, limit);
    const str = (value: unknown): string | null => (typeof value === 'string' ? value : null);
    json(ctx.res, 200, {
      items: page.map((row) => {
        const d = row.details ?? {};
        return {
          at: row.at,
          verb: str(d.verb) ?? 'resolve',
          repository: { id: typeof d.targetRepositoryId === 'number' ? d.targetRepositoryId : null, pathWithNamespace: str(d.targetRepositoryPath) },
          ref: str(d.ref),
          odProjectId: str(d.projectId),
          runId: str(d.runId),
        };
      }),
      nextCursor: rows.length > limit ? String(page[page.length - 1]!.id) : null,
    });
  });

  route('GET', '/api/v1/me/gitlab/groups', true, async (ctx) => {
    const q = ctx.url.searchParams;
    const intParam = (name: string, fallback: number, min: number, max: number): number | null => {
      const raw = q.get(name);
      if (raw === null) return fallback;
      if (!/^\d+$/.test(raw)) return null;
      const n = Number.parseInt(raw, 10);
      return n >= min && n <= max ? n : null;
    };
    const askedFloor = intParam('minAccessLevel', 30, 0, 50);
    const page = intParam('page', 1, 1, Number.MAX_SAFE_INTEGER);
    const perPage = intParam('perPage', 100, 1, 100);
    if (askedFloor === null || page === null || perPage === null) return json(ctx.res, 400, { error: 'invalid_request' });
    const minAccessLevel = Math.max(30, config.gitlabMinAccessLevel, askedFloor);
    const token = await gitlabAccessOr401(ctx);
    if (token === undefined) return;
    const { user } = ctx.principal!;
    const personal = { workspaceId: personalWorkspaceId(user), fullPath: user.gitlabUsername, mergePolicy: 'direct_merge' as const };
    // Defensive only: gitlabAccessOr401 already answered 428 for a user with
    // no grant (dev-seed accounts must connect GitLab first).
    if (token === null) return json(ctx.res, 200, { personal, items: [], page, perPage, total: 0 });
    let eligible;
    try {
      eligible = await directory.listEligibleGroups(user, token, { minAccessLevel, refresh: q.get('refresh') === '1' });
    } catch (error) {
      if (error instanceof GitLabSessionRevokedError) return unauthorized(ctx.res);
      // Refresh-path outage, 5xx from the list itself, or a transport failure: all 503.
      if (isGitLabTransient(error)) return gitlabUnavailable(ctx.res);
      throw error;
    }
    const slice = eligible.slice((page - 1) * perPage, page * perPage);
    const items = [];
    for (const { group, accessLevel } of slice) {
      const workspaceId = groupWorkspaceId(group.id);
      const workspace = await store.getWorkspace(workspaceId);
      const policy = workspace ? await workspaceSettings.effective(workspace) : effectiveSettings({ gitlabKind: 'team' }, await store.getWorkspaceSettings(workspaceId));
      // `isWorkspace`: already in the caller's directory. In in-use-subgroups mode a
      // subgroup is listed (it can be picked or adopted) before it is a Workspace.
      const membership = await store.getMembership(user.id, workspaceId);
      items.push({
        id: group.id, fullPath: group.full_path, fullName: group.full_name, accessLevel, workspaceId,
        workspaceMemberId: membership?.memberId ?? null,
        lifecycleState: workspace?.lifecycleState
          ?? (group.marked_for_deletion_on ? 'deleting' : group.archived ? 'locked' : 'active'),
        mergePolicy: policy.mergePolicy, requiredApprovals: policy.requiredApprovals,
        parentId: group.parent_id ?? null,
        isWorkspace: Boolean(membership),
        // From the (cached) list response; the daemon re-reads it live at create.
        projectCreationLevel: typeof group.project_creation_level === 'string' ? group.project_creation_level : null,
      });
    }
    json(ctx.res, 200, { personal, items, page, perPage, total: eligible.length });
  });

  // A self-hosted Workspace is one GitLab group. Creating the Workspace here
  // keeps GitLab as the membership authority instead of inventing a second
  // local team model that would immediately drift from it.
  route('POST', '/api/v1/workspaces', true, async (ctx) => {
    if (!controlKeyOr403(ctx)) {
      ctx.req.resume();
      return;
    }
    const body = await readJsonBody(ctx.req, 4 * 1024);
    // Three ways to get a Workspace, all backed by one GitLab group:
    //  - `groupId`             adopt an existing group the caller can reach;
    //  - `parentId` + name/path create a subgroup under an existing group;
    //  - name/path             create a new top-level group.
    const adoptId = Number.isSafeInteger(body.groupId) && (body.groupId as number) > 0 ? body.groupId as number : null;
    const parentId = Number.isSafeInteger(body.parentId) && (body.parentId as number) > 0 ? body.parentId as number : null;
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const path = typeof body.path === 'string' ? body.path.trim() : '';
    const visibility: 'private' | 'internal' | 'public' = body.visibility === 'internal' || body.visibility === 'public' ? body.visibility : 'private';
    if (adoptId === null && (name.length < 1 || name.length > 255 || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/.test(path))) {
      return json(ctx.res, 400, { error: 'invalid_workspace' });
    }
    let token = await gitlabAccessOr401(ctx);
    if (token === undefined) return;
    if (!token || !gitlab) return json(ctx.res, 409, { error: 'gitlab_identity_required' });
    const user = ctx.principal!.user;

    let group: GitLabGroup | null = null;
    let action: 'workspace_create' | 'workspace_adopt' = 'workspace_create';
    try {
      if (adoptId !== null) {
        // Adopting needs membership at the directory floor; anything less would
        // give the caller a Workspace they are not a member of.
        const member = user.gitlabId !== null ? await gitlab.getGroupMember(token, adoptId, user.gitlabId) : null;
        if (!member || member.access_level < Math.max(config.gitlabMinAccessLevel, 30)) {
          return json(ctx.res, 403, { error: 'workspace_adopt_forbidden' });
        }
        group = await gitlab.getGroup(token, adoptId);
        if (!group) return json(ctx.res, 404, { error: 'group_not_found' });
        action = 'workspace_adopt';
      } else {
        const input = { name, path, visibility, ...(parentId !== null ? { parent_id: parentId } : {}) };
        try {
          group = await gitlab.createGroup(token, input);
        } catch (error) {
          if (!(error instanceof GitLabHttpError) || error.status !== 401) throw error;
          token = await auth.handleRejectedToken(user, token);
          group = await gitlab.createGroup(token, input);
        }
      }
    } catch (error) {
      if (error instanceof GitLabSessionRevokedError) return unauthorized(ctx.res);
      if (error instanceof GitLabHttpError && (error.status === 400 || error.status === 409)) return json(ctx.res, 409, { error: 'workspace_path_taken' });
      if (error instanceof GitLabHttpError && error.status === 403) return json(ctx.res, 403, { error: 'workspace_create_forbidden' });
      if (error instanceof GitLabHttpError && error.status === 404) return json(ctx.res, 404, { error: 'group_not_found' });
      if (isGitLabTransient(error)) return gitlabUnavailable(ctx.res);
      throw error;
    }

    // A subgroup is a Workspace only once adopted (in-use-subgroups mode);
    // recording it for every subgroup keeps the choice when the mode changes.
    if (group.parent_id !== null && group.parent_id !== undefined) await directory.adopt(user, group.id);
    else directory.invalidate(user.id);
    try {
      await directory.ensureFresh(user, token);
    } catch (error) {
      if (error instanceof GitLabSessionRevokedError) return unauthorized(ctx.res);
      if (isGitLabTransient(error)) return gitlabUnavailable(ctx.res);
      throw error;
    }
    const workspaceId = groupWorkspaceId(group.id);
    const workspace = (await directory.directoryFor(user)).find((item) => item.workspaceId === workspaceId);
    if (!workspace) return json(ctx.res, 502, { error: 'workspace_mirror_failed' });
    await store.appendAudit({
      ...auditBase(ctx),
      actorMemberId: workspace.workspaceMemberId,
      workspaceId,
      action,
      target: String(group.id),
      details: { fullPath: group.full_path, visibility: group.visibility ?? visibility, ...(parentId !== null ? { parentId } : {}) },
    });
    json(ctx.res, action === 'workspace_adopt' ? 200 : 201, {
      workspace,
      gitlab: {
        id: group.id,
        fullPath: group.full_path,
        webUrl: group.web_url ?? `${config.gitlabUrl}/${group.full_path}`,
        visibility: group.visibility ?? visibility,
      },
    });
  });

  // ---- directory -----------------------------------------------------------
  route('GET', '/api/v1/workspaces', true, async (ctx) => {
    const strict = ctx.url.searchParams.get('fresh') === 'required';
    const token = await gitlabAccessOr401(ctx);
    if (token === undefined) return;
    try {
      if (strict) await directory.requireFresh(ctx.principal!.user, token);
      else await directory.ensureFresh(ctx.principal!.user, token);
    } catch (error) {
      // GitLab rejected the token AND the one refresh retry: the user has been revoked.
      if (error instanceof GitLabSessionRevokedError) return unauthorized(ctx.res);
      if (strict) return json(ctx.res, 503, { error: 'fresh_workspace_authority_unavailable' });
      // GitLab down: serve the mirror rather than a 5xx, but say so.
      log(`[od-hub] directory refresh failed for ${ctx.principal!.user.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const items = await directory.directoryFor(ctx.principal!.user);
    json(ctx.res, 200, strict ? { schemaVersion: 1, authority: 'fresh', userId: ctx.principal!.user.id, items } : { items });
  });

  // ---- SSE ------------------------------------------------------------------
  route('GET', '/api/v1/collab/events', true, async (ctx) => {
    const gate = await activeMembershipOr403(ctx);
    if (!gate) return;
    const { req, res, principal } = ctx;
    const { workspaceId, membership } = gate;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      // Reverse proxies must not buffer SSE (PLAN §11.4.1).
      'x-accel-buffering': 'no',
    });
    const status = { listenerEpoch, listenerHealth: 'healthy' as const, sourceGap: false };
    res.write(sseFrame(SSE_EVENT_READY, { workspaceId, capabilities: [...HUB_CAPABILITIES], ...status }));
    const writeHeartbeat = () => {
      if (res.destroyed || res.writableEnded) return;
      res.write(sseFrame(SSE_EVENT_HEARTBEAT, status));
    };
    // Immediate heartbeat: `ready` alone is not authority health for the daemon.
    writeHeartbeat();
    const timer = setInterval(writeHeartbeat, heartbeatIntervalMs);
    timer.unref?.();
    let unsubscribe = () => {};
    const subscriber = {
      workspaceId,
      userId: principal!.user.id,
      memberId: membership.memberId,
      res,
      close: () => {
        clearInterval(timer);
        unsubscribe();
        if (!res.writableEnded) res.end();
      },
    };
    unsubscribe = relay.subscribe(subscriber);
    req.on('close', subscriber.close);
  });

  // ---- sync digest ----------------------------------------------------------
  route('GET', '/api/v1/collab/sync-digest', true, async (ctx) => {
    const gate = await activeMembershipOr403(ctx);
    if (!gate) return;
    const digest = await store.getSyncDigest(gate.workspaceId);
    json(ctx.res, 200, {
      catalogToken: digest.catalogToken,
      membersToken: digest.membersToken,
      contextToken: digest.contextToken,
    });
  });

  // ---- blobs (native Hub contract) ----
  // Blobs are content-addressed and workspace-agnostic (a digest is a digest);
  // reads still require an active membership of SOME workspace so an
  // unauthenticated or removed principal cannot probe for known content.
  route('POST', '/api/v1/blobs/missing', true, async (ctx) => {
    const gate = await activeMembershipOr403(ctx);
    if (!gate) return;
    const body = await readJsonBody(ctx.req, 16 * 1024 * 1024);
    const list = Array.isArray(body.sha256) ? body.sha256 : null;
    if (!list || list.some((d) => typeof d !== 'string' || !SHA256_HEX_PATTERN.test(d))) {
      return json(ctx.res, 400, { error: 'invalid_sha256' });
    }
    json(ctx.res, 200, { missing: await blobs.missing(list as string[]) });
  });

  route('PUT', '/api/v1/blobs/:sha256', true, async (ctx) => {
    const gate = await activeMembershipOr403(ctx);
    if (!gate) {
      ctx.req.resume();
      return;
    }
    const digest = ctx.params.sha256;
    if (!SHA256_HEX_PATTERN.test(digest)) {
      ctx.req.resume();
      return json(ctx.res, 400, { error: 'invalid_sha256' });
    }
    try {
      const { size, created } = await blobs.put(digest, ctx.req);
      json(ctx.res, created ? 201 : 200, { sha256: digest, size });
    } catch (error) {
      if (error instanceof BlobDigestMismatchError) return json(ctx.res, 400, { error: 'blob_digest_mismatch' });
      if (error instanceof BlobTooLargeError) return json(ctx.res, 413, { error: 'payload_too_large' });
      throw error;
    }
  });

  route('GET', '/api/v1/blobs/:sha256', true, async (ctx) => {
    const gate = await activeMembershipOr403(ctx);
    if (!gate) return;
    const digest = ctx.params.sha256;
    if (!SHA256_HEX_PATTERN.test(digest)) return json(ctx.res, 400, { error: 'invalid_sha256' });
    const size = await blobs.size(digest);
    if (size === null) return json(ctx.res, 404, { error: 'blob_not_found' });
    ctx.res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': size,
      'cache-control': 'private, max-age=31536000, immutable',
      etag: `"${digest}"`,
    });
    await pipeline(blobs.open(digest), ctx.res);
  });

  // ---- resources / versions (PLAN §3.4) ----------------------------------------
  const resourceActor = (ctx: RequestContext, gate: NonNullable<Awaited<ReturnType<typeof activeMembershipOr403>>>): Actor => ({
    workspaceId: gate.workspaceId,
    membership: gate.membership,
    userId: ctx.principal!.user.id,
  });

  /** Translate ResourceServiceError into the typed JSON reply; rethrow anything else. */
  const resourceRoute = (handler: (ctx: RequestContext, actor: Actor) => Promise<void>): Handler => async (ctx) => {
    const gate = await activeMembershipOr403(ctx);
    if (!gate) return;
    try {
      await handler(ctx, resourceActor(ctx, gate));
    } catch (error) {
      if (error instanceof ResourceServiceError) return json(ctx.res, error.status, { error: error.code });
      throw error;
    }
  };

  const validResourceId = (ctx: RequestContext, id: string): boolean => {
    if (RESOURCE_ID_PATTERN.test(id)) return true;
    json(ctx.res, 400, { error: 'invalid_resource_id' });
    return false;
  };

  route('GET', '/api/v1/resources/shared', true, resourceRoute(async (ctx, actor) => {
    json(ctx.res, 200, { resources: await resources.shared(actor.workspaceId) });
  }));

  route('POST', '/api/v1/resources/:kind/:id/versions', true, resourceRoute(async (ctx, actor) => {
    if (!isResourceKind(ctx.params.kind)) return json(ctx.res, 400, { error: 'invalid_resource_kind' });
    if (!validResourceId(ctx, ctx.params.id)) return;
    const body = await readJsonBody(ctx.req, 64 * 1024 * 1024);
    const { resource, version } = await resources.publish(actor, ctx.params.kind, ctx.params.id, body);
    json(ctx.res, 201, {
      version: version.version,
      versionId: version.versionId,
      manifestDigest: version.manifestDigest,
      entryCount: version.entryCount,
      ownerMemberId: resource.ownerMemberId,
    });
  }));

  route('GET', '/api/v1/resources/:id/head', true, resourceRoute(async (ctx, actor) => {
    if (!validResourceId(ctx, ctx.params.id)) return;
    json(ctx.res, 200, await resources.head(actor.workspaceId, ctx.params.id, ctx.url.searchParams.get('ref') ?? 'published'));
  }));

  route('GET', '/api/v1/resources/:id/versions/:versionId/manifest', true, resourceRoute(async (ctx, actor) => {
    if (!validResourceId(ctx, ctx.params.id)) return;
    const version = await resources.manifest(actor.workspaceId, ctx.params.id, ctx.params.versionId);
    json(ctx.res, 200, {
      resourceId: version.resourceId,
      version: version.version,
      versionId: version.versionId,
      manifestDigest: version.manifestDigest,
      entryCount: version.entryCount,
      manifest: version.manifest,
      createdAt: version.createdAt,
    });
  }));

  route('DELETE', '/api/v1/resources/:id', true, resourceRoute(async (ctx, actor) => {
    if (!validResourceId(ctx, ctx.params.id)) return;
    await drainBody(ctx.req).catch(() => Buffer.alloc(0));
    // Idempotent: an already-tombstoned id is still `{ok:true}`.
    await resources.remove(actor, ctx.params.id);
    json(ctx.res, 200, { ok: true });
  }));

  // ---- team project catalog ------------------------------------------------------
  route('GET', '/api/v1/team-projects', true, resourceRoute(async (ctx, actor) => {
    json(ctx.res, 200, { workspaceId: actor.workspaceId, projects: await resources.listTeamProjects(actor) });
  }));

  route('GET', '/api/v1/team-projects/:projectId', true, resourceRoute(async (ctx, actor) => {
    json(ctx.res, 200, await resources.getTeamProject(actor, ctx.params.projectId));
  }));

  route('PUT', '/api/v1/team-projects/:projectId', true, resourceRoute(async (ctx, actor) => {
    const body = await readJsonBody(ctx.req, 1024 * 1024);
    json(ctx.res, 200, await resources.upsertTeamProject(actor, ctx.params.projectId, body));
  }));

  route('DELETE', '/api/v1/team-projects/:projectId', true, resourceRoute(async (ctx, actor) => {
    await drainBody(ctx.req).catch(() => Buffer.alloc(0));
    // Idempotent: a missing row is still `{ok:true}` (the daemon's unshare retry expects it).
    await resources.removeTeamProject(actor, ctx.params.projectId);
    json(ctx.res, 200, { ok: true });
  }));

  route('POST', '/api/v1/team-projects/:projectId/pull-authorization', true, resourceRoute(async (ctx, actor) => {
    const body = await readJsonBody(ctx.req);
    json(ctx.res, 200, await resources.authorizePull(actor, ctx.params.projectId, body));
  }));

  // ---- collab: members / comments / presence (PLAN §4.3) --------------------------
  const collabRoute = (
    handler: (ctx: RequestContext, actor: Actor) => Promise<void>,
    gate: (ctx: RequestContext) => ReturnType<typeof activeMembershipOr403> = activeMembershipOr403,
  ): Handler => async (ctx) => {
    const g = await gate(ctx);
    if (!g) return;
    try {
      await handler(ctx, resourceActor(ctx, g));
    } catch (error) {
      if (error instanceof CollabServiceError) return json(ctx.res, error.status, { error: error.code });
      throw error;
    }
  };

  route('GET', '/api/v1/collab/members', true, collabRoute(async (ctx, actor) => {
    json(ctx.res, 200, { members: await collab.listMembers(actor.workspaceId) });
  }));

  route('POST', '/api/v1/collab/members/register', true, collabRoute(async (ctx, actor) => {
    const body = await readJsonBody(ctx.req);
    json(ctx.res, 200, { member: await collab.registerMember(actor, body) });
  }));

  route('POST', '/api/v1/collab/projects/:projectId/comments', true, collabRoute(async (ctx, actor) => {
    const body = await readJsonBody(ctx.req, 1024 * 1024);
    json(ctx.res, 200, await collab.pushComment(actor, ctx.params.projectId, body));
  }));

  route('GET', '/api/v1/collab/projects/:projectId/comments', true, collabRoute(async (ctx, actor) => {
    const raw = ctx.url.searchParams.get('sinceSeq') ?? '0';
    const sinceSeq = Number(raw);
    if (!Number.isSafeInteger(sinceSeq) || sinceSeq < 0) return json(ctx.res, 400, { error: 'invalid_since_seq' });
    // F14e K5: `?ref=<line>` → that line; `?ref=` → NULL (legacy/default) rows; absent → everything.
    const refParam = ctx.url.searchParams.get('ref');
    const filter = refParam === null ? {} : { ref: refParam === '' ? null : refParam };
    json(ctx.res, 200, await collab.pullComments(actor.workspaceId, ctx.params.projectId, sinceSeq, filter));
  }));

  // F14f §5.2 — a daemon reports a review event after the GitLab call succeeded. The daemon
  // always posts with the requester's control key; the `odr_` key handed to agent children
  // may not write into teammates' inboxes (403 control_key_required).
  route('POST', '/api/v1/collab/projects/:projectId/review-events', true, collabRoute(async (ctx, actor) => {
    if (!controlKeyOr403(ctx)) return;
    const body = await readJsonBody(ctx.req, 64 * 1024);
    const result = await reviewEvents.report(actor, ctx.params.projectId, body);
    json(ctx.res, 202, { ok: true, recipients: result.recipients.length });
  }));

  // Presence answers from the mirror only (p99 < 2s; the daemon kills the shim at 10s).
  route('POST', '/api/v1/collab/projects/:projectId/presence/heartbeat', true, collabRoute(async (ctx, actor) => {
    const body = await readJsonBody(ctx.req);
    json(ctx.res, 200, await collab.heartbeat(actor, ctx.params.projectId, body));
  }, mirrorMembershipOr403));

  route('GET', '/api/v1/collab/projects/:projectId/presence', true, collabRoute(async (ctx, actor) => {
    json(ctx.res, 200, await collab.listPresence(actor.workspaceId, ctx.params.projectId));
  }, mirrorMembershipOr403));

  route('POST', '/api/v1/collab/projects/:projectId/presence/leave', true, collabRoute(async (ctx, actor) => {
    const body = await readJsonBody(ctx.req);
    json(ctx.res, 200, await collab.leavePresence(actor, ctx.params.projectId, body));
  }, mirrorMembershipOr403));

  // ---- GitLab-native Group membership ---------------------------------------------------------
  route('POST', '/api/v1/workspaces/:workspaceId/members', true, async (ctx) => {
    if (!controlKeyOr403(ctx)) {
      ctx.req.resume();
      return;
    }
    const gate = await workspaceMemberOr403(ctx, { manage: false });
    if (!gate) {
      ctx.req.resume();
      return;
    }
    if (!workspaceMembers || !gate.accessToken) return notSupported(ctx.res);
    const body = await readJsonBody(ctx.req);
    const target = body.target && typeof body.target === 'object'
      ? body.target as Record<string, unknown>
      : null;
    if (!target || target.kind !== 'username') return json(ctx.res, 400, { error: 'invalid_member_target' });
    try {
      const result = await workspaceMembers.grant({
        accessToken: gate.accessToken,
        workspace: gate.workspace,
        actor: ctx.principal!.user,
        actorMembership: gate.membership,
        username: target.username,
        accessRole: body.accessRole,
        ip: clientIp(ctx.req),
        userAgent: headerString(ctx.req, 'user-agent'),
      });
      json(ctx.res, result.outcome === 'added' ? 201 : 200, result);
    } catch (error) {
      if (error instanceof WorkspaceMemberServiceError) {
        // This request's Hub control key already passed authentication. Preserve
        // the service code (including a GitLab-originated 401) so a daemon batch
        // can retain earlier successes and report each failed row accurately.
        return json(ctx.res, error.status, { error: error.code });
      }
      throw error;
    }
  });

  // ---- workspace settings / merge policy (F14b §4.3) --------------------------------------------
  route('GET', '/api/v1/workspaces/:workspaceId/settings', true, async (ctx) => {
    const gate = await workspaceMemberOr403(ctx, { manage: false });
    if (!gate) return;
    const effective = await workspaceSettings.effective(gate.workspace);
    json(ctx.res, 200, { ...effective, canEdit: gate.workspace.gitlabKind !== 'personal' && workspaceSettings.canEdit(ctx.principal!.user.id, gate.membership) });
  });

  route('PUT', '/api/v1/workspaces/:workspaceId/settings', true, async (ctx) => {
    if (!controlKeyOr403(ctx)) {
      ctx.req.resume();
      return;
    }
    const gate = await workspaceMemberOr403(ctx, { manage: true });
    if (!gate) {
      ctx.req.resume();
      return;
    }
    const body = await readJsonBody(ctx.req);
    const checked = validateWorkspaceSettingsPut(body);
    if (!checked.ok) return json(ctx.res, 400, { error: checked.error });
    const outcome = await workspaceSettings.put(gate.workspace, checked.put, {
      ...auditBase(ctx),
      userId: ctx.principal!.user.id,
      memberId: gate.membership?.memberId ?? null,
      viaHubAdmin: gate.viaHubAdmin,
    });
    if (outcome.kind === 'personal_fixed') return json(ctx.res, 409, { error: 'personal_workspace_fixed_policy' });
    if (outcome.kind === 'conflict') return json(ctx.res, 409, { error: 'resource_version_conflict', revision: outcome.revision });
    json(ctx.res, 200, { revision: outcome.revision, updatedAt: outcome.updatedAt });
  });

  /**
   * Common tail of the browser flows: mint the hub<->GitLab pair (A), seal it
   * with the flow payload into the cookie, and 302 to GitLab. Only pair A's
   * `state` and challenge ever reach GitLab (I1).
   */
  function startGitLabAuthorization(ctx: RequestContext, payload: OAuthCookieStart): void {
    const origin = consoleOrigin(ctx.req);
    const state = mintSecret();
    const verifier = mintSecret();
    const sealed = sealOauthCookie(cipher, { ...payload, state, verifier, at: now().getTime() } as OAuthCookiePayload);
    const location = auth.browserAuthorizationUrl({ redirectUri: `${origin}/console/oauth/callback`, state, codeChallenge: pkceChallenge(verifier) });
    ctx.res.writeHead(302, {
      location,
      'set-cookie': oauthCookie(sealed, origin.startsWith('https:')),
      'cache-control': 'no-store',
    });
    ctx.res.end();
  }

  // ---- daemon browser login: authorize (F10b §3.1) -------------------------------------
  // A daemon (F10c) sends the browser here with its own PKCE challenge and
  // state (pair B). Every failure renders error.html with no Location and no
  // Set-Cookie, so a rejected redirect_uri can never be turned into a redirect.
  route('GET', '/console/oauth/authorize', false, async (ctx) => {
    if (!auth.enabled) return htmlError(ctx.res, 501, NOT_SUPPORTED_CODE, 'GitLab sign-in is not configured on this hub.');
    const q = ctx.url.searchParams;
    const redirectUri = q.get('redirect_uri') ?? '';
    const decision = isAllowedDaemonRedirect(config.allowedDaemonRedirects, redirectUri);
    if (!decision.ok) {
      if (decision.reason === 'malformed') return htmlError(ctx.res, 400, 'invalid_request', 'The sign-in request is malformed.');
      log(`[od-hub] daemon redirect refused: origin=${safeOriginForLog(redirectUri)}`);
      return htmlError(ctx.res, 403, 'redirect_not_allowed', 'This application is not registered with the hub.');
    }
    const state = q.get('state') ?? '';
    if (!DAEMON_STATE_PATTERN.test(state)) return htmlError(ctx.res, 400, 'invalid_state', 'The sign-in request is malformed.');
    const challenge = q.get('code_challenge') ?? '';
    const method = q.get('code_challenge_method');
    if (!SECRET_PATTERN.test(challenge) || (method !== null && method !== 'S256')) {
      return htmlError(ctx.res, 400, 'invalid_code_challenge', 'The sign-in request is malformed.');
    }
    let deviceLabel: string | null = null;
    const rawLabel = q.get('device_label');
    if (rawLabel !== null) {
      deviceLabel = normalizeDeviceLabel(rawLabel);
      if (deviceLabel === null) return htmlError(ctx.res, 400, 'invalid_request', 'The sign-in request is malformed.');
    }
    startGitLabAuthorization(ctx, { kind: 'daemon', daemon: { redirectUri: decision.url.href, state, challenge, deviceLabel } });
  });

  // ---- F14a reconsent: browser entry -----------------------------------------------------
  route('GET', '/console/oauth/reconsent', false, async (ctx) => {
    if (!auth.enabled) return htmlError(ctx.res, 501, NOT_SUPPORTED_CODE, 'GitLab sign-in is not configured on this hub.');
    const sealed = ctx.url.searchParams.get('rc') ?? '';
    const seal = sealed ? openReconsentSeal(cipher, sealed, now().getTime()) : null;
    if (!seal || consumedReconsentSeals.has(seal.nonce)) return htmlError(ctx.res, 400, 'reconsent_invalid', 'This link is not valid any more. Start again from Design Loom.');
    consumedReconsentSeals.add(seal.nonce);
    if (consumedReconsentSeals.size > 10_000) consumedReconsentSeals.clear();
    // The allowlist may have shrunk since the daemon asked.
    if (!isAllowedDaemonRedirect(config.allowedDaemonRedirects, seal.redirectUri).ok) {
      return htmlError(ctx.res, 403, 'redirect_not_allowed', 'This application is not registered with the hub.');
    }
    startGitLabAuthorization(ctx, { kind: 'reconsent', reconsent: { userId: seal.userId, redirectUri: seal.redirectUri } });
  });

  route('GET', '/console/oauth/callback', false, async (ctx) => {
    const origin = consoleOrigin(ctx.req);
    const clear = oauthCookie('', origin.startsWith('https:'), 0);
    const fail = (status: number, code: string, message: string) => {
      ctx.res.setHeader('set-cookie', clear);
      htmlError(ctx.res, status, code, message);
    };
    const sealed = parseCookies(ctx.req)[OAUTH_COOKIE];
    if (!sealed) return fail(400, 'oauth_state_missing', 'Your sign-in session expired. Start sign-in again from the application.');
    const session = openOauthCookie(cipher, sealed);
    if (!session) return fail(400, 'oauth_state_invalid', 'Your sign-in session is not valid. Start sign-in again from the application.');
    if (now().getTime() - session.at > OAUTH_COOKIE_TTL_S * 1000) return fail(400, 'oauth_state_expired', 'Your sign-in session expired. Start sign-in again from the application.');
    const upstreamError = ctx.url.searchParams.get('error');
    // A reconsent the user declined at GitLab still goes back to the daemon (A5: the
    // product decides what "not now" means); every other flow renders the error page.
    if (upstreamError && session.kind === 'reconsent') return finishReconsent(ctx, session, null, clear, `gitlab_${upstreamError}`);
    if (upstreamError) return fail(403, `gitlab_${upstreamError}`, 'GitLab did not authorize the sign-in.');
    const state = ctx.url.searchParams.get('state') ?? '';
    const code = ctx.url.searchParams.get('code') ?? '';
    if (!code || !secretEquals(state, session.state)) return fail(400, 'oauth_state_mismatch', 'The sign-in response did not match this browser session.');
    const exchange = { code, redirectUri: `${origin}/console/oauth/callback`, codeVerifier: session.verifier };
    let user;
    try {
      if (session.kind === 'reconsent') {
        // Verify the proven account against the sealed requester BEFORE anything is persisted.
        const result = await auth.completeReconsent({ ...exchange, expectedUserId: session.reconsent.userId });
        if (!result.ok) return finishReconsentMismatch(ctx, session, result.provenUserId, clear);
        return finishReconsent(ctx, session, result.user, clear, null);
      }
      user = await auth.completeBrowserLogin(exchange);
    } catch (error) {
      if (error instanceof GitLabTokenError) return fail(403, `gitlab_${error.code}`, 'GitLab rejected the sign-in code.');
      throw error;
    }
    // Mirror the fresh account's GitLab memberships before returning to the caller.
    try {
      await directory.ensureFresh(user, await auth.ensureGitLabAccess(user));
    } catch (error) {
      if (error instanceof GitLabSessionRevokedError) return fail(403, 'gitlab_session_revoked', 'GitLab rejected the sign-in.');
      if (!(error instanceof GitLabUnavailableError)) throw error;
      log(`[od-hub] directory refresh after browser login for ${user.id} failed transiently: ${error.message}`);
    }
    if (session.kind === 'daemon') return finishDaemonLogin(ctx, session, user, clear);
    return finishConsoleLogin(ctx, user, clear);
  });

  /**
   * Console branch of the callback (F13d): the proven account must be a hub
   * operator; otherwise clear the flow cookie, 403, audit. On success set the
   * sealed console cookie and 302 to the fixed page (no user-controlled returnTo).
   */
  async function finishConsoleLogin(ctx: RequestContext, user: UserRow, clear: string): Promise<void> {
    const origin = consoleOrigin(ctx.req);
    const base = { ip: clientIp(ctx.req), userAgent: headerString(ctx.req, 'user-agent') };
    if (!config.adminUserIds.includes(user.id)) {
      await store.appendAudit({ actorUserId: user.id, workspaceId: null, action: 'console_admin_denied', target: null, ...base, details: { ip: base.ip, userAgent: base.userAgent } });
      ctx.res.setHeader('set-cookie', clear);
      return htmlError(ctx.res, 403, 'admin_required', 'Operators only.');
    }
    await store.appendAudit({ actorUserId: user.id, workspaceId: null, action: 'console_login', target: null, ...base, details: { ip: base.ip, userAgent: base.userAgent } });
    ctx.res.writeHead(302, {
      location: '/console/admin/audit',
      'set-cookie': [clear, consoleCookie(sealConsoleCookie(cipher, { kind: 'console', userId: user.id, at: now().getTime() }), origin.startsWith('https:'))],
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    });
    ctx.res.end();
  }

  /**
   * F14a reconsent mismatch: the GitLab account that proved itself is not the
   * user who asked. `completeReconsent` persisted nothing (no grant, no user
   * row), so there is nothing to roll back — audit against the requester and
   * refuse. A consent screen must never move one account's grant onto
   * another account's session.
   */
  async function finishReconsentMismatch(
    ctx: RequestContext,
    session: Extract<OAuthCookiePayload, { kind: 'reconsent' }>,
    provenUserId: string,
    clear: string,
  ): Promise<void> {
    const base = { ip: clientIp(ctx.req), userAgent: headerString(ctx.req, 'user-agent') };
    await store.appendAudit({ actorUserId: session.reconsent.userId, workspaceId: null, action: 'gitlab_reconsent_mismatch', target: provenUserId, ...base, details: {} });
    ctx.res.setHeader('set-cookie', clear);
    return htmlError(ctx.res, 403, 'reconsent_account_mismatch', 'Sign in to GitLab with the same account you use in Design Loom, then try again.');
  }

  /**
   * F14a reconsent branch: the grant of the (verified) requester has been
   * widened, or GitLab declined (`provenUser === null`). No key is minted; the
   * daemon session that asked is untouched; the browser lands on the daemon.
   */
  async function finishReconsent(
    ctx: RequestContext,
    session: Extract<OAuthCookiePayload, { kind: 'reconsent' }>,
    provenUser: UserRow | null,
    clear: string,
    upstreamError: string | null,
  ): Promise<void> {
    const decision = isAllowedDaemonRedirect(config.allowedDaemonRedirects, session.reconsent.redirectUri);
    if (!decision.ok) {
      ctx.res.setHeader('set-cookie', clear);
      return htmlError(ctx.res, 403, 'redirect_not_allowed', 'This application is not registered with the hub.');
    }
    const base = { ip: clientIp(ctx.req), userAgent: headerString(ctx.req, 'user-agent') };
    let outcome: 'ok' | 'error' = 'ok';
    if (provenUser === null) {
      outcome = 'error';
      await store.appendAudit({ actorUserId: session.reconsent.userId, workspaceId: null, action: 'gitlab_reconsent_declined', target: null, ...base, details: { reason: upstreamError } });
    } else {
      const summary = await auth.gitlabAccessSummary(provenUser);
      await store.appendAudit({ actorUserId: provenUser.id, workspaceId: null, action: 'gitlab_reconsent', target: null, ...base, details: { scope: summary.scope, scopeSufficient: summary.scopeSufficient } });
    }
    const location = new URL(decision.url.href);
    location.searchParams.set('reconsent', outcome);
    ctx.res.writeHead(302, {
      location: location.toString(),
      'set-cookie': clear,
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    });
    ctx.res.end();
  }

  /**
   * Daemon branch of the callback: re-check the allowlist (it may have shrunk
   * since authorize), mint the one-time code, and 302 the browser back to the
   * daemon with `code` + the daemon's own `state`. No keys are minted here.
   */
  async function finishDaemonLogin(ctx: RequestContext, session: Extract<OAuthCookiePayload, { kind: 'daemon' }>, user: UserRow, clear: string): Promise<void> {
    const decision = isAllowedDaemonRedirect(config.allowedDaemonRedirects, session.daemon.redirectUri);
    if (!decision.ok) {
      ctx.res.setHeader('set-cookie', clear);
      if (decision.reason === 'malformed') return htmlError(ctx.res, 400, 'invalid_request', 'The sign-in request is malformed.');
      log(`[od-hub] daemon redirect refused: origin=${safeOriginForLog(session.daemon.redirectUri)}`);
      return htmlError(ctx.res, 403, 'redirect_not_allowed', 'This application is not registered with the hub.');
    }
    const deviceLabel = `browser:${session.daemon.deviceLabel ?? decision.url.host}`;
    const { code } = await auth.issueBrowserSession(user, { redirectUri: decision.url.href, codeChallenge: session.daemon.challenge, deviceLabel });
    const location = new URL(decision.url.href);
    location.searchParams.set('code', code);
    location.searchParams.set('state', session.daemon.state);
    ctx.res.writeHead(302, {
      location: location.toString(),
      'set-cookie': clear,
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    });
    ctx.res.end();
  }

  /**
   * Friendlier landing after the device flow completed; the CLI may print this
   * URL. Identity is shown only when the request itself proves it (a Bearer
   * the store accepts); a `?user=` hint is ignored because a URL parameter is
   * not proof of identity and GitLab ids are enumerable.
   */
  route('GET', '/console/device/done', false, async (ctx) => {
    const principal = ctx.bearer ? await store.authenticate(ctx.bearer, now(), { slidingTtlMs: config.controlKeyTtlMs }) : null;
    const gitlabHost = config.gitlabUrl ? new URL(config.gitlabUrl).host : 'GitLab';
    const deeplink = ctx.url.searchParams.get('deeplink') ?? '';
    html(ctx.res, 200, templates.render('device-authorized', {
      userName: principal?.user.name ?? 'your GitLab account',
      userEmail: principal?.user.email ?? '',
      gitlabHost,
      deeplinkUrl: deeplink.startsWith(`${DESIGN_LOOM_PRODUCT.protocol}://`) ? deeplink : '',
    }));
  });

  // ---- admin audit console (F13d §4) ------------------------------------------------------
  // Registered before the /console/* catch-all (routes.find takes the first match).
  route('GET', '/console/admin/login', false, (ctx) => {
    if (!auth.enabled) return htmlError(ctx.res, 501, NOT_SUPPORTED_CODE, 'GitLab sign-in is not configured on this hub.');
    startGitLabAuthorization(ctx, { kind: 'console' });
  });

  /**
   * Operator principal for the console page: Bearer first (curl/tests, auth-
   * disabled hubs), then the sealed console cookie. Writes the redirect/error
   * itself and returns null when there is no admin identity.
   */
  async function consoleAdminOr401(ctx: RequestContext): Promise<UserRow | null> {
    let user: UserRow | null = null;
    if (ctx.bearer) {
      const principal = await store.authenticate(ctx.bearer, now(), { slidingTtlMs: config.controlKeyTtlMs });
      if (principal) {
        if (!(await operatorControlKeyOrDeny(principal, ctx.req, '/console/admin/audit'))) {
          htmlError(ctx.res, 403, 'control_key_required', 'Control key required.');
          return null;
        }
        user = principal.user;
      }
    }
    if (!user) {
      const sealed = parseCookies(ctx.req)[CONSOLE_COOKIE];
      const session = sealed ? openConsoleCookie(cipher, sealed, now().getTime()) : null;
      if (session) user = await store.getUser(session.userId);
    }
    if (!user) {
      if (auth.enabled) {
        ctx.res.writeHead(302, { location: '/console/admin/login', 'cache-control': 'no-store' });
        ctx.res.end();
      } else {
        htmlError(ctx.res, 401, 'sign_in_required', 'Sign in required.');
      }
      return null;
    }
    if (!config.adminUserIds.includes(user.id)) {
      htmlError(ctx.res, 403, 'admin_required', 'Operators only.');
      return null;
    }
    return user;
  }

  route('GET', '/console/admin/audit', false, async (ctx) => {
    const admin = await consoleAdminOr401(ctx);
    if (!admin) return;
    const parsed = parseAuditQueryParams(ctx.url.searchParams, { defaultLimit: 50, maxLimit: 200, defaultSinceMs: 24 * 60 * 60 * 1000, now });
    if (!parsed.ok) return htmlError(ctx.res, 400, parsed.error, 'The filter is not valid.');
    const rows = await store.queryAudit({ ...parsed.query, visibility: { kind: 'all' }, afterId: parsed.afterId, limit: parsed.limit + 1 });
    const pageRows = rows.slice(0, parsed.limit);
    let olderUrl = '';
    if (rows.length > parsed.limit) {
      const next = new URLSearchParams(ctx.url.searchParams);
      next.set('cursor', encodeAuditCursor(pageRows[pageRows.length - 1]!.id));
      olderUrl = `/console/admin/audit?${next.toString()}`;
    }
    // Display names, cached per request (<= 200 rows).
    const names = new Map<string, string>();
    const nameOf = async (userId: string | null): Promise<string> => {
      if (!userId) return '';
      if (!names.has(userId)) names.set(userId, (await store.getUser(userId))?.name ?? '');
      return names.get(userId)!;
    };
    const rowVars: TemplateVars[] = [];
    for (const row of pageRows) {
      const details = row.details ?? null;
      rowVars.push({
        id: row.id,
        at: row.at,
        action: row.action,
        actorUserId: row.actorUserId ?? '',
        actorName: await nameOf(row.actorUserId),
        workspaceId: row.workspaceId ?? '',
        target: row.target ?? '',
        hasDetails: details !== null,
        summary: details ? Object.entries(details).map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`).join(' ').slice(0, 160) : '',
        detailsJson: details ? JSON.stringify(details, null, 2) : '',
      });
    }
    // Envelope key panel: user_secrets ⋈ oauth_grants ⋈ cipher.keyIds.
    const secretCounts = await store.countUserSecretsByKeyId();
    const grantCounts = await store.countOAuthGrantsByKeyId();
    // F15: login files are counted per key id, never listed (L1 — admins see a count only).
    const fileCounts = await store.countUserCredentialFilesByKeyId();
    const keyIds = new Set<string>([...cipher.keyIds, ...secretCounts.map((c) => c.keyId), ...fileCounts.map((c) => c.keyId), ...grantCounts.flatMap((c) => (c.keyId ? [c.keyId] : []))]);
    const keys: TemplateVars[] = [...keyIds].sort((a, b) => (a === cipher.keyId ? -1 : b === cipher.keyId ? 1 : a.localeCompare(b))).map((keyId) => {
      const secrets = secretCounts.find((c) => c.keyId === keyId)?.count ?? 0;
      const loginFiles = fileCounts.find((c) => c.keyId === keyId)?.count ?? 0;
      const grants = grantCounts.find((c) => c.keyId === keyId)?.count ?? 0;
      const loadable = cipher.canDecrypt(keyId);
      const current = keyId === cipher.keyId;
      return {
        keyId,
        badge: current ? 'current' : loadable ? 'previous (loadable)' : 'NOT LOADABLE',
        secrets,
        loginFiles,
        grants,
        notLoadable: !loadable,
        hintRewrap: loadable && !current && (secrets > 0 || loginFiles > 0),
        hintRemovable: loadable && !current && secrets === 0 && loginFiles === 0 && grants === 0,
      };
    });
    const selected = new Set(parsed.query.actions ?? []);
    const actions: TemplateVars[] = CONSOLE_ACTIONS.map((action) => ({ action, checked: selected.has(action) }));
    const actionText = [...selected].filter((a) => !CONSOLE_ACTIONS.includes(a)).join(',');
    // datetime-local echo: the UTC clock reading without zone. The shared parser
    // reads a zone-less value back as UTC, so a re-submit is the same instant.
    const local = (iso: string | null | undefined) => (iso ? iso.replace(/\.\d{3}Z$/, '').replace(/Z$/, '') : '');
    const q = ctx.url.searchParams;
    html(ctx.res, 200, templates.render('admin-audit', {
      adminName: admin.name,
      adminUserId: admin.id,
      since: q.get('since') ? local(parsed.query.since) : '',
      until: local(parsed.query.until),
      actor: parsed.query.actorUserId ?? '',
      daemon: parsed.query.daemonInstanceId ?? '',
      run: parsed.query.runId ?? '',
      actionText,
      limit: parsed.limit,
      rowCount: pageRows.length,
      olderUrl,
      resetUrl: '/console/admin/audit',
      currentKeyId: cipher.keyId,
      keys,
      actions,
      rows: rowVars,
    }));
  });

  // Any other /console path renders the error page, never a JSON 404 in a browser tab.
  route('GET', '/console/*', false, (ctx) => htmlError(ctx.res, 404, 'not_found', 'There is nothing at this address.'));

  // ---- audit export ---------------------------------------------------------------------------
  /**
   * Visibility: a hub operator (`HUB_ADMIN_USERS`) sees every row — including
   * other users' secret metadata (names, tails, purposes; never values).
   * Anyone else sees rows in workspaces they administer (owner/admin, active)
   * plus their own actions anywhere. Cursor paging by row id. Params are
   * parsed by the shared `parseAuditQueryParams` (W9).
   */
  route('GET', '/api/v1/admin/audit', true, async (ctx) => {
    if (!(await operatorControlKeyOrDeny(ctx.principal!, ctx.req, '/api/v1/admin/audit'))) return json(ctx.res, 403, { error: 'control_key_required' });
    const token = await gitlabAccessOr401(ctx);
    if (token === undefined) return;
    try {
      await directory.ensureFresh(ctx.principal!.user, token);
    } catch (error) {
      if (error instanceof GitLabSessionRevokedError) return unauthorized(ctx.res);
      throw error;
    }
    const userId = ctx.principal!.user.id;
    const memberships = await store.listMemberships(userId);
    const administered = memberships.filter(canManageAll).map((m) => m.workspaceId);
    const visibility = auditVisibilityFor(userId, config.adminUserIds, administered);
    if (visibility.kind === 'scoped' && administered.length === 0) return json(ctx.res, 403, { error: 'admin_required' });
    const parsed = parseAuditQueryParams(ctx.url.searchParams, { defaultLimit: 100, maxLimit: 1000 });
    if (!parsed.ok) return json(ctx.res, 400, { error: parsed.error });
    const rows = await store.queryAudit({ ...parsed.query, visibility, afterId: parsed.afterId, limit: parsed.limit + 1 });
    const page = rows.slice(0, parsed.limit);
    const nextCursor = rows.length > parsed.limit ? encodeAuditCursor(page[page.length - 1]!.id) : null;
    json(ctx.res, 200, { events: page.map(toAuditWire), nextCursor });
  });

  // ---- telemetry / analytics sinks -----------------------------------------
  route('POST', '/api/v1/open-design/telemetry', true, async ({ req, res }) => {
    await drainBody(req).catch(() => Buffer.alloc(0));
    res.writeHead(202, { 'content-length': 0 });
    res.end();
  });
  route('POST', '/api/v1/analytics/events', false, async ({ req, res }) => {
    await drainBody(req).catch(() => Buffer.alloc(0));
    res.writeHead(204);
    res.end();
  });

  // ---- message center (native compatibility route; F14f §5.2 makes the targeted rows real) ------
  const emptyMessages = { messages: [], nextCursor: null, unreadCount: 0 };
  route('GET', '/api/v1/message-center/messages', true, async ({ req, res, url, principal }) => {
    await drainBody(req).catch(() => Buffer.alloc(0));
    const filterRaw = url.searchParams.get('filter');
    const filter = filterRaw === 'unread' || filterRaw === 'read' ? filterRaw : 'all';
    const limitRaw = Number(url.searchParams.get('limit'));
    const limit = Number.isSafeInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 100) : 100;
    const cursorRaw = url.searchParams.get('cursor');
    let before: { publishedAt: string; id: string } | null = null;
    if (cursorRaw) {
      const sep = cursorRaw.indexOf('|');
      if (sep <= 0) return json(res, 400, { error: 'invalid_cursor' });
      before = { publishedAt: cursorRaw.slice(0, sep), id: cursorRaw.slice(sep + 1) };
    }
    const rows = await store.listMessages(principal!.user.id, { filter, limit: limit + 1, before });
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    json(res, 200, {
      messages: page.map(messageToWire),
      nextCursor: rows.length > limit && last ? `${last.publishedAt}|${last.id}` : null,
      unreadCount: await store.countUnreadMessages(principal!.user.id),
    });
  });
  route('POST', '/api/v1/message-center/read-all', true, async ({ req, res, principal }) => {
    await drainBody(req).catch(() => Buffer.alloc(0));
    await store.markAllMessagesRead(principal!.user.id, now().toISOString());
    json(res, 200, { ok: true, unreadCount: 0 });
  });
  route('POST', '/api/v1/message-center/messages/:id/read', true, async ({ req, res, params, principal }) => {
    await drainBody(req).catch(() => Buffer.alloc(0));
    const row = await store.markMessageRead(principal!.user.id, params.id, now().toISOString());
    if (!row) return json(res, 404, { error: 'message_not_found' });
    json(res, 200, { ok: true, id: row.id, readAt: row.readAt, unreadCount: await store.countUnreadMessages(principal!.user.id) });
  });
  // Public variant used by the signed-out web shell; no auth by design, never a targeted row.
  route('GET', '/api/v1/message-center-public/messages', false, ({ res }) => json(res, 200, emptyMessages));

  const server = createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://od-hub.local');
    try {
      // The WHATWG parser silently resolves `.`/`..` (and `%2e%2e`) segments. A
      // request whose raw path is not already normal was written by something
      // probing for traversal; refuse it before any route sees it.
      const rawPath = (req.url ?? '/').split('?')[0]!.split('#')[0]!;
      if (rawPath !== url.pathname) {
        // Under the anonymous public tree a probe gets the same answer as a
        // missing file, so it cannot distinguish "blocked" from "absent".
        if (rawPath.startsWith('/api/v1/public/')) return json(res, 404, { error: 'not_found' });
        return json(res, 400, { error: 'invalid_path' });
      }
      const matched = routes.find((r) => r.method === method && r.pattern.test(url.pathname));
      if (!matched) {
        const pathKnown = routes.some((r) => r.pattern.test(url.pathname));
        if (pathKnown) return json(res, 405, { error: 'method_not_allowed' });
        // Public capability snapshots were removed before launch. Keep their
        // anonymous namespace fail-closed instead of feeding the generic
        // compatibility fallback below; old capability URLs are deliberately
        // dead and never migrate or dual-read.
        if (url.pathname.startsWith('/api/v1/public/')) return json(res, 404, { error: 'not_found' });
        // Anything under /api/v1 the hub does not implement yet is a typed 501,
        // never an untyped 404 (untyped 404s trigger daemon compat fallbacks).
        if (url.pathname.startsWith('/api/v1/')) return notSupported(res);
        return json(res, 404, { error: 'not_found' });
      }
      let principal: AuthenticatedPrincipal | null = null;
      // CSRF invariant (I7): /api/* authenticates by Bearer only; cookies are never consulted.
      const bearer = bearerToken(req);
      if (matched.auth) {
        const options = matched.auth === true ? { slidingTtlMs: config.controlKeyTtlMs } : undefined;
        principal = await store.authenticate(bearer, now(), options);
        if (!principal) return unauthorized(res);
      }
      const values = matched.pattern.exec(url.pathname) ?? [];
      const params: Record<string, string> = {};
      try {
        matched.keys.forEach((key, index) => {
          params[key] = decodeURIComponent(values[index + 1] ?? '');
        });
      } catch {
        // A malformed percent-escape in a path parameter is the client's error, not a 500.
        req.resume();
        return json(res, 400, { error: 'invalid_request' });
      }
      await matched.handler({ req, res, url, principal, params, bearer });
    } catch (error) {
      if (error instanceof GitLabNotConfiguredError) {
        if (!res.headersSent) return url.pathname.startsWith('/console/') ? htmlError(res, 501, NOT_SUPPORTED_CODE, 'GitLab sign-in is not configured on this hub.') : notSupported(res);
      }
      if (error instanceof BodyError) {
        if (!res.headersSent) return json(res, error.status, { error: error.code });
      }
      log(`[od-hub] ${method} ${url.pathname} failed: ${error instanceof Error ? error.message : String(error)}`);
      if (!res.headersSent) {
        if (url.pathname.startsWith('/console/')) htmlError(res, 500, 'internal_error', 'The hub hit an unexpected error. Try again in a moment.');
        else json(res, 500, { error: 'internal_error' });
      } else res.end();
    }
  });

  return {
    server,
    auth,
    directory,
    relay,
    resources,
    collab,
    presence,
    workspaceMembers,
    blobs,
    userSecrets,
    credentialFiles,
    feishu,
    feishuOnboard,
    feishuAuthorize,
    feishuDocs,
    feishuUserTokens,
    workspaceSettings,
    listen(port, host = '127.0.0.1') {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          const address = server.address() as AddressInfo;
          const hostname = host.includes(':') ? `[${host}]` : host;
          resolve({ port: address.port, url: `http://${hostname}:${address.port}` });
        });
      });
    },
    close() {
      relay.closeAll();
      feishuOnboard.close();
      feishuAuthorize.close();
      closing = true;
      if (keepAliveTimer) clearTimeout(keepAliveTimer);
      if (ownerSweepTimer) clearInterval(ownerSweepTimer);
      return new Promise((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}
