import { request as httpRequest } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest, type AgentOptions } from 'node:https';
import type { Duplex } from 'node:stream';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';

import type { FeishuConfig, FeishuOAuthApp } from './config.js';

/**
 * The hub's only HTTP client for Feishu (docs/next/feishu.md §1). Hosts come
 * from configuration; when `httpsProxy` is set every https call is tunnelled
 * through that CONNECT proxy (the cluster egress gateway) while the rest of
 * the hub keeps dialling directly. Node's built-in fetch ignores proxy env, so
 * the tunnel is explicit.
 *
 * Nothing here logs. Errors carry Feishu's numeric code and the HTTP status,
 * never a request body, token, code or verifier.
 */

export interface FeishuTokenSet {
  accessToken: string;
  /** Seconds. */
  expiresIn: number;
  refreshToken: string | null;
  /** Seconds; null when Feishu did not issue a refresh token. */
  refreshExpiresIn: number | null;
  /** Space-separated scopes granted; null when the response omitted it. */
  scope: string | null;
}

export interface FeishuIdentity {
  openId: string;
  unionId: string | null;
  tenantKey: string | null;
  name: string;
  avatarUrl: string | null;
  email: string | null;
}

/** Feishu answered, and refused. `permanent` false means retrying later can succeed. */
export class FeishuApiError extends Error {
  constructor(readonly httpStatus: number, readonly feishuCode: number | null, readonly permanent: boolean) {
    super(`feishu refused the request (http ${httpStatus}, code ${feishuCode ?? 'none'})`);
    this.name = 'FeishuApiError';
  }
}

/** Feishu could not be reached or answered garbage. Always transient. */
export class FeishuUnavailableError extends Error {
  constructor(readonly reason: string) {
    super(`feishu unavailable: ${reason}`);
    this.name = 'FeishuUnavailableError';
  }
}

/** Codes the refresh / token docs list as server-side and retryable. */
const TRANSIENT_CODES = new Set([20050, 20072]);

export interface FeishuHttpResponse {
  status: number;
  body: unknown;
}

export type FeishuHttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

export type FeishuHttp = (url: string, init: { method: FeishuHttpMethod; headers: Record<string, string>; body?: string; timeoutMs: number; maxBodyBytes?: number }) => Promise<FeishuHttpResponse>;

const TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 256 * 1024;

/** Authorization-code client for the deployment's own self-built app (optional method). */
export class FeishuClient {
  private readonly http: FeishuHttp;
  private readonly app: FeishuOAuthApp;

  constructor(private readonly config: FeishuConfig, http?: FeishuHttp) {
    if (!config.oauth) throw new Error('FeishuClient needs FEISHU_APP_ID');
    this.app = config.oauth;
    this.http = http ?? createFeishuHttp(config.httpsProxy, config.proxyToken);
  }

  authorizeUrl(input: { state: string; codeChallenge: string; scope: string }): string {
    const url = new URL('/open-apis/authen/v1/authorize', this.config.accountsUrl);
    url.searchParams.set('client_id', this.app.appId);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('redirect_uri', this.app.redirectUri);
    url.searchParams.set('scope', input.scope);
    url.searchParams.set('state', input.state);
    url.searchParams.set('code_challenge', input.codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    return url.toString();
  }

  exchangeCode(code: string, codeVerifier: string): Promise<FeishuTokenSet> {
    return this.token({
      grant_type: 'authorization_code',
      client_id: this.app.appId,
      client_secret: this.app.appSecret,
      code,
      redirect_uri: this.app.redirectUri,
      code_verifier: codeVerifier,
    });
  }

  refresh(refreshToken: string): Promise<FeishuTokenSet> {
    return this.token({
      grant_type: 'refresh_token',
      client_id: this.app.appId,
      client_secret: this.app.appSecret,
      refresh_token: refreshToken,
    });
  }

  async userInfo(accessToken: string): Promise<FeishuIdentity> {
    const response = await this.call(new URL('/open-apis/authen/v1/user_info', this.config.openUrl).toString(), {
      method: 'GET',
      headers: { authorization: `Bearer ${accessToken}` },
    });
    return parseFeishuIdentity(response);
  }

  /** `POST /oauth/v3/token` (form-encoded): the documented current token endpoint. */
  private async token(form: Record<string, string>): Promise<FeishuTokenSet> {
    const response = await this.call(new URL('/oauth/v3/token', this.config.accountsUrl).toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(form).toString(),
    });
    return parseFeishuTokenSet(response);
  }

  private async call(url: string, init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string }): Promise<FeishuHttpResponse> {
    try {
      return await this.http(url, { ...init, headers: { accept: 'application/json', ...init.headers }, timeoutMs: TIMEOUT_MS });
    } catch (error) {
      if (error instanceof FeishuApiError || error instanceof FeishuUnavailableError) throw error;
      throw new FeishuUnavailableError(error instanceof Error ? error.name : 'network');
    }
  }
}

/** `authen/v1/user_info` envelope → identity. */
export function parseFeishuIdentity(response: FeishuHttpResponse): FeishuIdentity {
  const envelope = asRecord(response.body);
  const code = numberOrNull(envelope?.code);
  if (response.status >= 500 || (code !== null && TRANSIENT_CODES.has(code))) throw new FeishuApiError(response.status, code, false);
  if (response.status !== 200 || code !== 0) throw new FeishuApiError(response.status, code, true);
  const data = asRecord(envelope?.data);
  const openId = stringOrNull(data?.open_id);
  if (!data || !openId) throw new FeishuUnavailableError('user_info without open_id');
  return {
    openId,
    unionId: stringOrNull(data.union_id),
    tenantKey: stringOrNull(data.tenant_key),
    name: stringOrNull(data.name) ?? stringOrNull(data.en_name) ?? openId,
    avatarUrl: httpsUrlOrNull(data.avatar_url),
    email: stringOrNull(data.email) ?? stringOrNull(data.enterprise_email),
  };
}

/** A token endpoint answer (v2 or v3) → token set; refusals throw `FeishuApiError`. */
export function parseFeishuTokenSet(response: FeishuHttpResponse): FeishuTokenSet {
  const body = asRecord(response.body);
  const code = numberOrNull(body?.code);
  if (response.status >= 500 || (code !== null && TRANSIENT_CODES.has(code))) throw new FeishuApiError(response.status, code, false);
  const accessToken = stringOrNull(body?.access_token);
  const expiresIn = numberOrNull(body?.expires_in);
  if (response.status !== 200 || (code !== null && code !== 0) || !accessToken || expiresIn === null || expiresIn <= 0) {
    throw new FeishuApiError(response.status, code, true);
  }
  const refreshToken = stringOrNull(body?.refresh_token);
  const refreshExpiresIn = numberOrNull(body?.refresh_token_expires_in);
  return {
    accessToken,
    expiresIn,
    refreshToken,
    refreshExpiresIn: refreshToken && refreshExpiresIn !== null && refreshExpiresIn > 0 ? refreshExpiresIn : null,
    scope: stringOrNull(body?.scope),
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function httpsUrlOrNull(value: unknown): string | null {
  const raw = stringOrNull(value);
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : null;
  } catch {
    return null;
  }
}

function parseJsonBody(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new FeishuUnavailableError('non-json response');
  }
}

/**
 * Default transport. Without a proxy: the built-in fetch. With one: node:https
 * through a CONNECT tunnel for https targets (plain-http targets — tests — go
 * direct either way).
 */
/** `proxyToken` is required on purpose: a caller that forgets it is refused (407) by the Hub egress gateway. */
export function createFeishuHttp(httpsProxy: string | null, proxyToken: string | null): FeishuHttp {
  const agent = httpsProxy ? new ConnectTunnelAgent(new URL(httpsProxy), proxyToken) : null;
  return async (url, init) => {
    if (agent && new URL(url).protocol === 'https:') return viaAgent(url, init, agent);
    const response = await fetch(url, {
      method: init.method,
      headers: init.headers,
      ...(init.body !== undefined ? { body: init.body } : {}),
      signal: AbortSignal.timeout(init.timeoutMs),
      redirect: 'error',
    });
    const text = await response.text();
    if (Buffer.byteLength(text) > (init.maxBodyBytes ?? MAX_BODY_BYTES)) throw new FeishuUnavailableError('response too large');
    return { status: response.status, body: parseJsonBody(text) };
  };
}

function viaAgent(url: string, init: { method: FeishuHttpMethod; headers: Record<string, string>; body?: string; timeoutMs: number; maxBodyBytes?: number }, agent: HttpsAgent): Promise<FeishuHttpResponse> {
  return new Promise((resolveOuter, rejectOuter) => {
    // One deadline for the whole exchange (CONNECT, TLS, headers, body): the
    // socket idle `timeout` alone never fires on a slow drip.
    let settled = false;
    const deadline = setTimeout(() => req.destroy(new FeishuUnavailableError('timeout')), init.timeoutMs);
    deadline.unref?.();
    const resolve = (value: FeishuHttpResponse) => { if (!settled) { settled = true; clearTimeout(deadline); resolveOuter(value); } };
    const reject = (error: unknown) => { if (!settled) { settled = true; clearTimeout(deadline); rejectOuter(error); } };
    const req = httpsRequest(url, { method: init.method, headers: { ...init.headers, ...(init.body !== undefined ? { 'content-length': String(Buffer.byteLength(init.body)) } : {}) }, agent, timeout: init.timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > (init.maxBodyBytes ?? MAX_BODY_BYTES)) {
          req.destroy(new FeishuUnavailableError('response too large'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode ?? 0, body: parseJsonBody(Buffer.concat(chunks).toString('utf8')) });
        } catch (error) {
          reject(error);
        }
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new FeishuUnavailableError('timeout')));
    req.on('error', reject);
    if (init.body !== undefined) req.write(init.body);
    req.end();
  });
}

/** An https Agent whose sockets are TLS over an HTTP CONNECT tunnel. */
class ConnectTunnelAgent extends HttpsAgent {
  private readonly proxyAuthorization: string | null;

  constructor(private readonly proxy: URL, proxyToken: string | null = null, options: AgentOptions = {}) {
    super({ keepAlive: false, ...options });
    this.proxyAuthorization = proxyToken ? `Basic ${Buffer.from(`hub:${proxyToken}`).toString('base64')}` : null;
  }

  override createConnection(options: { host?: string | null; hostname?: string | null; port?: number | string | null; servername?: string | null }, callback: (error: Error | null, socket?: Duplex) => void): Duplex | undefined {
    const host = options.hostname ?? options.host ?? '';
    const port = Number(options.port ?? 443);
    // Exactly one callback, whichever of CONNECT / TLS settles or fails first.
    let done = false;
    const finish = (error: Error | null, socket?: Duplex) => {
      if (done) return;
      done = true;
      callback(error, socket);
    };
    const connect = httpRequest({
      host: this.proxy.hostname,
      port: Number(this.proxy.port || 80),
      method: 'CONNECT',
      path: `${host}:${port}`,
      headers: { host: `${host}:${port}`, ...(this.proxyAuthorization ? { 'proxy-authorization': this.proxyAuthorization } : {}) },
    });
    connect.once('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        // 407: the egress credential is missing or wrong (operator configuration, not a Feishu outage).
        finish(new FeishuUnavailableError(res.statusCode === 407 ? 'egress_credential_rejected' : `proxy refused (${res.statusCode ?? 0})`));
        return;
      }
      const tls: TLSSocket = tlsConnect({ socket, servername: options.servername ?? host });
      tls.once('secureConnect', () => finish(null, tls));
      // After secureConnect the request owns the socket and its errors.
      tls.once('error', (error) => finish(error));
    });
    connect.once('error', (error) => finish(error));
    connect.end();
    return undefined;
  }
}
