/**
 * Copilot pass-through proxy.
 *
 * A Copilot bearer lives ~30 minutes and must never reach an agent CLI, so a
 * Copilot-routed run talks to this proxy instead: its "API key" is a one-time
 * per-run token (`odp_…`) that the proxy swaps, on every request, for the
 * freshest bearer of the credential the token was issued for. No wire-format
 * conversion: Copilot natively serves Anthropic `/v1/messages` (Claude Code)
 * and OpenAI `/chat/completions` + `/responses` (Codex). Bodies are forwarded
 * byte-for-byte and responses — including SSE — are piped back with
 * backpressure.
 *
 * Exposure (see `specs/current/provider-runtime.md`):
 * - process isolation: a dedicated listener on 127.0.0.1 (ephemeral
 *   port); host children share the daemon's network namespace.
 * - kubernetes isolation: agent Pods are not in the daemon's network
 *   namespace, so the same handler is mounted on the daemon's HTTP server at
 *   `PROVIDER_PROXY_MOUNT_PATH` and reached through `OD_ISOLATION_DAEMON_URL`
 *   (already on the Pods' NO_PROXY list). The per-run token is the only
 *   authorization on that path; it is revoked when the run ends.
 *
 * Tokens, bearers and request bodies are never logged.
 */
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';

import { copilotRequestHeaders } from './copilot/constants.js';
import type { CopilotSessions } from './copilot/sessions.js';
import { isProviderError } from './errors.js';
import { createUsageTap, type ProviderUsageReport } from './usage-tap.js';

/** Mount path on the daemon HTTP server (kubernetes isolation only). */
export const PROVIDER_PROXY_MOUNT_PATH = '/provider-proxy/copilot';

const TOKEN_PREFIX = 'odp_';
/** Hard ceiling even if a run never releases (daemon bug, crash between steps). */
const DEFAULT_TOKEN_MAX_AGE_MS = 24 * 60 * 60_000;
const MAX_BODY_BYTES = 64 * 1024 * 1024;
const UPSTREAM_HEADERS_TIMEOUT_MS = 120_000;

/** Upstream paths an agent may reach, per method. Everything else is 404. */
const ALLOWED_ROUTES: Record<string, ReadonlySet<string>> = {
  POST: new Set(['/v1/messages', '/v1/messages/count_tokens', '/chat/completions', '/responses']),
  GET: new Set(['/models']),
};

const PASSTHROUGH_REQUEST_HEADERS = ['anthropic-version', 'anthropic-beta', 'openai-beta'];
const PASSTHROUGH_RESPONSE_HEADERS = ['content-type', 'cache-control', 'x-request-id', 'request-id'];
/** Model calls the usage tap accounts for (P4); token counting and model listing are not requests. */
const GENERATION_ROUTES: ReadonlySet<string> = new Set(['/v1/messages', '/chat/completions', '/responses']);

export interface ProxyGrant {
  runId: string;
  credentialId: string;
  secretRef: string;
}

export interface ProxyTokenRegistry {
  issue(grant: ProxyGrant): string;
  resolve(token: string): ProxyGrant | undefined;
  revoke(token: string): void;
  revokeRun(runId: string): void;
  size(): number;
}

const digest = (token: string): string => createHash('sha256').update(token, 'utf8').digest('hex');

export function createProxyTokenRegistry(options: { now?: () => number; maxAgeMs?: number } = {}): ProxyTokenRegistry {
  const now = options.now ?? Date.now;
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_TOKEN_MAX_AGE_MS;
  // Keyed by sha256(token): the map never holds a usable token.
  const grants = new Map<string, ProxyGrant & { expiresAtMs: number }>();
  const sweep = () => {
    const at = now();
    for (const [key, grant] of grants) if (grant.expiresAtMs <= at) grants.delete(key);
  };
  return {
    issue(grant) {
      sweep();
      const token = `${TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
      grants.set(digest(token), { ...grant, expiresAtMs: now() + maxAgeMs });
      return token;
    },
    resolve(token) {
      if (!token.startsWith(TOKEN_PREFIX)) return undefined;
      const grant = grants.get(digest(token));
      if (!grant) return undefined;
      if (grant.expiresAtMs <= now()) {
        grants.delete(digest(token));
        return undefined;
      }
      return { runId: grant.runId, credentialId: grant.credentialId, secretRef: grant.secretRef };
    },
    revoke(token) {
      grants.delete(digest(token));
    },
    revokeRun(runId) {
      for (const [key, grant] of grants) if (grant.runId === runId) grants.delete(key);
    },
    size() {
      sweep();
      return grants.size;
    },
  };
}

export interface ProviderProxyDeps {
  tokens: ProxyTokenRegistry;
  sessions: CopilotSessions;
  fetch?: typeof fetch | undefined;
  /** Called once per refused credential (not per outage); never with a token. */
  onCredentialRefused?: (grant: ProxyGrant, message: string) => void;
  /**
   * P4: read-only usage hook, called once per proxied model call when its
   * response ends (or is aborted) with the response's model and usage counters
   * only — never a body, token or header.
   */
  onUsage?: (grant: ProxyGrant, report: ProviderUsageReport) => void;
}

export type ProviderProxyHandler = (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>;

function headerValue(value: string | string[] | undefined): string | undefined {
  const first = Array.isArray(value) ? value[0] : value;
  return first?.trim() || undefined;
}

function presentedToken(req: http.IncomingMessage): string | undefined {
  const authorization = headerValue(req.headers.authorization);
  if (authorization?.startsWith('Bearer ')) return authorization.slice('Bearer '.length).trim();
  return headerValue(req.headers['x-api-key']);
}

function sendError(res: http.ServerResponse, status: number, type: string, message: string): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  // Both SDK families read `error.message`; Anthropic also reads `error.type`.
  res.end(JSON.stringify({ type: 'error', error: { type, message } }));
}

async function readBody(req: http.IncomingMessage): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks, size);
}

export function createProviderProxyHandler(deps: ProviderProxyDeps): ProviderProxyHandler {
  const doFetch = deps.fetch ?? fetch;
  return async (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase();
    const rawUrl = req.url ?? '/';
    const queryAt = rawUrl.indexOf('?');
    const pathname = queryAt >= 0 ? rawUrl.slice(0, queryAt) : rawUrl;
    const search = queryAt >= 0 ? rawUrl.slice(queryAt) : '';

    const token = presentedToken(req);
    const grant = token ? deps.tokens.resolve(token) : undefined;
    if (!grant) return sendError(res, 401, 'authentication_error', 'Invalid or expired provider proxy token.');
    if (!ALLOWED_ROUTES[method]?.has(pathname)) return sendError(res, 404, 'not_found_error', 'Unsupported provider proxy route.');

    let bearer;
    try {
      bearer = await deps.sessions.bearer(grant.secretRef);
    } catch (error) {
      if (isProviderError(error)) {
        if (!error.retryable) deps.onCredentialRefused?.(grant, error.message);
        return sendError(res, error.retryable ? 503 : 401, error.retryable ? 'overloaded_error' : 'authentication_error', error.message);
      }
      return sendError(res, 502, 'api_error', 'Copilot authorization failed.');
    }

    const body = method === 'GET' ? undefined : await readBody(req);
    if (body === null) return sendError(res, 413, 'request_too_large', 'Request body too large.');

    const headers: Record<string, string> = {
      ...copilotRequestHeaders(bearer.token),
      'content-type': headerValue(req.headers['content-type']) ?? 'application/json',
      accept: headerValue(req.headers.accept) ?? 'application/json',
    };
    for (const name of PASSTHROUGH_REQUEST_HEADERS) {
      const value = headerValue(req.headers[name]);
      if (value) headers[name] = value;
    }

    // A cancelled run closes its connection; the upstream request dies with it.
    // `res` close without `writableFinished` is a client abort, not completion.
    const abort = new AbortController();
    const onClose = () => {
      if (!res.writableFinished) abort.abort();
    };
    res.once('close', onClose);
    // Clearable deadline on HEADERS only: a long SSE body must never be cut.
    const timer = setTimeout(() => abort.abort(new Error('headers-timeout')), UPSTREAM_HEADERS_TIMEOUT_MS);
    let upstream: Response;
    try {
      upstream = await doFetch(`${bearer.account.apiBase}${pathname}${search}`, {
        method,
        headers,
        ...(body ? { body: new Uint8Array(body) } : {}),
        redirect: 'error',
        signal: abort.signal,
      });
    } catch {
      clearTimeout(timer);
      res.off('close', onClose);
      if (abort.signal.aborted && !(abort.signal.reason instanceof Error && abort.signal.reason.message === 'headers-timeout')) return;
      return sendError(res, abort.signal.aborted ? 504 : 502, 'api_error', abort.signal.aborted ? 'Copilot did not respond in time.' : 'Copilot is unreachable.');
    }
    clearTimeout(timer);

    const responseHeaders: Record<string, string> = {};
    for (const name of PASSTHROUGH_RESPONSE_HEADERS) {
      const value = upstream.headers.get(name);
      if (value) responseHeaders[name] = value;
    }
    res.writeHead(upstream.status, responseHeaders);
    const tap = deps.onUsage && method === 'POST' && GENERATION_ROUTES.has(pathname) ? createUsageTap(upstream.headers.get('content-type')) : null;
    const report = () => {
      if (!tap) return;
      try { deps.onUsage!(grant, tap.finish()); } catch { /* accounting never breaks the proxied call */ }
    };
    if (!upstream.body) {
      res.end();
      report();
      return;
    }
    const stream = Readable.fromWeb(upstream.body as unknown as NodeReadableStream);
    stream.on('error', () => res.destroy());
    if (tap) stream.on('data', (chunk: Buffer) => { try { tap.push(chunk); } catch { /* see report() */ } });
    stream.pipe(res);
    await new Promise<void>((resolve) => {
      res.once('close', resolve);
      res.once('finish', resolve);
    });
    res.off('close', onClose);
    report();
  };
}

export interface LoopbackProviderProxy {
  /** `http://127.0.0.1:<port>`; CLIs append their own API paths. */
  baseUrl: string;
  close(): Promise<void>;
}

/** Dedicated listener for process isolation. Never binds anything but loopback. */
export async function startLoopbackProviderProxy(handler: ProviderProxyHandler, options: { port?: number } = {}): Promise<LoopbackProviderProxy> {
  const server = http.createServer((req, res) => {
    handler(req, res).catch(() => sendError(res, 500, 'api_error', 'Provider proxy failed.'));
  });
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}
