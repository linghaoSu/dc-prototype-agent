// OAuth 2.1 PKCE client helpers: code verifier / challenge, state,
// authorization URL, code → token exchange, refresh, and an in-memory
// pending-auth cache. The xAI OAuth integration (integrations/xai-oauth.ts)
// is the only user. The external-MCP-server parts (discovery, dynamic client
// registration, its `mcp-oauth-clients.json` cache) were removed with the
// external MCP servers (docs/next/removed-connectors.md).

import { createHash, randomBytes } from 'node:crypto';

// ───────────────────────────────────────────────────────────────────────
// Types — narrow subsets of the relevant RFC payloads.
// ───────────────────────────────────────────────────────────────────────

/** RFC 9728 `oauth-protected-resource` document fields we use. */
/** RFC 8414 / OIDC discovery document fields we use. */
export interface AuthorizationServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  scopes_supported?: string[];
  response_types_supported?: string[];
  grant_types_supported?: string[];
  code_challenge_methods_supported?: string[];
  token_endpoint_auth_methods_supported?: string[];
}

/** Cached client registration for a given auth server + redirect URI. */
/** RFC 6749 §5.1 token endpoint response (subset). */
export interface OAuthTokenResponse {
  access_token: string;
  token_type?: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
}

/** In-flight authorization request. Stashed in memory while the user
 * approves in their browser. */
export interface PendingAuthState {
  serverId: string;
  authServerIssuer: string;
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  codeVerifier: string;
  scope?: string;
  resourceUrl?: string;
  createdAt: number;
}

// ───────────────────────────────────────────────────────────────────────
// PKCE + state helpers.
// ───────────────────────────────────────────────────────────────────────

const VERIFIER_LEN = 64; // RFC 7636 §4.1: 43–128 chars

function base64url(buf: Buffer): string {
  return buf
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

export function generateCodeVerifier(): string {
  return base64url(randomBytes(VERIFIER_LEN));
}

export function deriveCodeChallenge(verifier: string): string {
  return base64url(createHash('sha256').update(verifier).digest());
}

export function generateState(): string {
  return base64url(randomBytes(32));
}

// ───────────────────────────────────────────────────────────────────────
// Authorization URL builder.
// ───────────────────────────────────────────────────────────────────────

export interface AuthorizeUrlInput {
  authServer: AuthorizationServerMetadata;
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  scope?: string;
  resource?: string;
}

export function buildAuthorizeUrl(input: AuthorizeUrlInput): string {
  const u = new URL(input.authServer.authorization_endpoint);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', input.clientId);
  u.searchParams.set('redirect_uri', input.redirectUri);
  u.searchParams.set('state', input.state);
  u.searchParams.set('code_challenge', input.codeChallenge);
  u.searchParams.set('code_challenge_method', 'S256');
  if (input.scope) u.searchParams.set('scope', input.scope);
  // RFC 8707 resource indicator — narrows the issued token to the MCP
  // resource we actually care about. Most authoritative MCP servers
  // require it; harmless when ignored.
  if (input.resource) u.searchParams.set('resource', input.resource);
  return u.toString();
}

// ───────────────────────────────────────────────────────────────────────
// Token endpoint: code exchange + refresh.
// ───────────────────────────────────────────────────────────────────────

export interface ExchangeCodeInput {
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  code: string;
  codeVerifier: string;
  resource?: string;
}

export async function exchangeCodeForToken(
  input: ExchangeCodeInput,
  fetchImpl: typeof fetch = fetch,
): Promise<OAuthTokenResponse> {
  const form = new URLSearchParams();
  form.set('grant_type', 'authorization_code');
  form.set('code', input.code);
  form.set('redirect_uri', input.redirectUri);
  form.set('client_id', input.clientId);
  form.set('code_verifier', input.codeVerifier);
  if (input.resource) form.set('resource', input.resource);
  return tokenRequest(input.tokenEndpoint, form, input.clientSecret, fetchImpl);
}

export interface RefreshTokenInput {
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string;
  refreshToken: string;
  scope?: string;
  resource?: string;
}

export async function refreshAccessToken(
  input: RefreshTokenInput,
  fetchImpl: typeof fetch = fetch,
): Promise<OAuthTokenResponse> {
  const form = new URLSearchParams();
  form.set('grant_type', 'refresh_token');
  form.set('refresh_token', input.refreshToken);
  form.set('client_id', input.clientId);
  if (input.scope) form.set('scope', input.scope);
  if (input.resource) form.set('resource', input.resource);
  return tokenRequest(input.tokenEndpoint, form, input.clientSecret, fetchImpl);
}

async function tokenRequest(
  tokenEndpoint: string,
  form: URLSearchParams,
  clientSecret: string | undefined,
  fetchImpl: typeof fetch,
): Promise<OAuthTokenResponse> {
  const headers: Record<string, string> = {
    'content-type': 'application/x-www-form-urlencoded',
    accept: 'application/json',
  };
  if (clientSecret) {
    // RFC 6749 §2.3.1 — confidential clients use HTTP Basic with the
    // client_id we already put in the form. Public clients (PKCE-only)
    // skip this branch.
    const basic = Buffer.from(`${form.get('client_id')}:${clientSecret}`).toString('base64');
    headers['authorization'] = `Basic ${basic}`;
  }
  const res = await fetchImpl(tokenEndpoint, {
    method: 'POST',
    headers,
    body: form.toString(),
  });
  if (!res.ok) {
    const txt = await safeText(res);
    throw new Error(
      `token endpoint rejected request: HTTP ${res.status} ${res.statusText} ${txt}`,
    );
  }
  const json = (await res.json()) as OAuthTokenResponse;
  if (!json.access_token) {
    throw new Error('token endpoint response missing access_token');
  }
  return json;
}

async function safeText(res: Response): Promise<string> {
  try {
    const t = await res.text();
    return t.slice(0, 500);
  } catch {
    return '';
  }
}

// ───────────────────────────────────────────────────────────────────────
// In-memory pending-state cache.
// ───────────────────────────────────────────────────────────────────────

/**
 * The OAuth dance is split across two HTTP requests on our side:
 *   1. the start request                   — we mint state + verifier
 *   2. the callback                        — browser returns code + state
 * State has to survive between (1) and (2) on the daemon. We keep it in a
 * Map with a TTL sweeper; persistence isn't needed because the user has
 * to complete auth in the same daemon process anyway (state is single-use).
 */
export class PendingAuthCache {
  private store = new Map<string, PendingAuthState>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly ttlMs: number = 10 * 60 * 1000) {}

  put(state: string, value: PendingAuthState): void {
    this.store.set(state, value);
    this.startSweeper();
  }

  /** One-shot consume — any successful callback removes the state so a
   * replay can't reuse it. */
  consume(state: string): PendingAuthState | null {
    const v = this.store.get(state);
    if (!v) return null;
    this.store.delete(state);
    if (Date.now() - v.createdAt > this.ttlMs) return null;
    return v;
  }

  size(): number {
    return this.store.size;
  }

  /** Stop the background sweeper. Used by tests; production lets the
   * timer ride on the daemon process lifetime. */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private startSweeper(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.sweep(), Math.min(this.ttlMs, 60_000));
    // unref so the cache doesn't keep the event loop alive in tests
    if (typeof this.timer === 'object' && this.timer && typeof (this.timer as { unref?: () => void }).unref === 'function') {
      (this.timer as { unref: () => void }).unref();
    }
  }

  private sweep(): void {
    const now = Date.now();
    for (const [k, v] of this.store) {
      if (now - v.createdAt > this.ttlMs) this.store.delete(k);
    }
    if (this.store.size === 0 && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
