import { NATIVE_HUB_INVOCATION_SOURCE_HEADER as INVOCATION_SOURCE_HEADER, NATIVE_HUB_WORKSPACE_HEADER as WORKSPACE_HEADER } from '@open-design/contracts';

/** Explicit connection authority. Callers own credential/config lifetimes. */
export interface HubConnection {
  apiUrl: string;
  controlKey: string | null;
  workspaceId: string | null;
  invocationSource: string;
  signal?: AbortSignal;
  /** Captured caller authority, rechecked before HTTP dispatch and live-directory promotion. */
  assertCurrent?: () => void | Promise<void>;
}
type ShimContext = HubConnection;

export async function assertHubConnectionCurrent(ctx: HubConnection): Promise<void> {
  ctx.signal?.throwIfAborted();
  await ctx.assertCurrent?.();
  ctx.signal?.throwIfAborted();
}

/**
 * Failure classes, PLAN §6.3:
 *   http    -> `Error: <verb> <noun>: API request failed with status <NNN>: <code>` exit 1
 *   network -> `Error: <verb> <noun>: request failed: <detail>`                    exit 1
 *   local   -> `Error: <verb> <noun>: <message>`                                    exit 2
 *   conflict-> `Error: <verb> <noun>: revision conflict: ...`                        exit 3
 */
export class ShimError extends Error {
  /** HTTP status of the failed hub response (only for `ShimError.http`). */
  readonly status: number | null;
  /** Hub error code (`<code>` or `<code> (<path>)`) of the failed response (only for `ShimError.http`). */
  readonly code: string | null;

  constructor(
    readonly scope: string,
    readonly detail: string,
    readonly exitCode: 1 | 2 | 3,
    http?: { status: number; code: string },
  ) {
    super(`${scope}: ${detail}`);
    this.status = http?.status ?? null;
    this.code = http?.code ?? null;
  }

  static http(scope: string, status: number, code: string): ShimError {
    return new ShimError(scope, `API request failed with status ${status}: ${code}`, 1, { status, code });
  }

  static network(scope: string, detail: string): ShimError {
    return new ShimError(scope, `request failed: ${detail}`, 1);
  }

  static local(scope: string, message: string): ShimError {
    return new ShimError(scope, message, 2);
  }

  /** `settings set` lost the CAS race three times in a row (F11b). */
  static conflict(scope: string): ShimError {
    return new ShimError(scope, 'revision conflict: settings changed on the hub, re-run settings set', 3);
  }

  static notSupported(scope: string): ShimError {
    return ShimError.http(scope, 501, 'not_supported');
  }

  /** Full stderr line, including the `Error: ` prefix the daemon regexes expect. */
  get stderrLine(): string {
    return `Error: ${this.message}`;
  }
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface HubRequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  /** Repeated values (`string[]`) append the same key more than once. */
  query?: Record<string, string | string[] | undefined>;
  body?: unknown;
  /** Raw (non-JSON) body; wins over `body`. */
  rawBody?: Uint8Array;
  /**
   * Streamed raw body (wins over `rawBody`/`body`). Sent with `duplex: 'half'`
   * and an explicit `content-length` so a large blob never has to be buffered
   * in the captured command request.
   */
  rawStream?: { stream: ReadableStream<Uint8Array>; size: number };
  timeoutMs?: number;
  /** Override the workspace header for a request scoped to a different workspace. */
  workspaceId?: string | null;
}

export function hubHeaders(ctx: ShimContext, workspaceId: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    accept: 'application/json',
    'cache-control': 'no-store',
    'user-agent': 'design-loom-hub-client/1',
    [INVOCATION_SOURCE_HEADER]: ctx.invocationSource,
  };
  if (ctx.controlKey) headers.authorization = `Bearer ${ctx.controlKey}`;
  if (workspaceId) headers[WORKSPACE_HEADER] = workspaceId;
  return headers;
}

function errorCodeFromBody(text: string, status: number): string {
  try {
    const parsed = JSON.parse(text) as { error?: unknown; path?: unknown };
    const error = parsed?.error;
    // Settings validation (F11b) names the offending field; `<code> (<path>)` keeps the
    // `status NNN: <code>` prefix the daemon regexes match intact.
    const path = typeof parsed?.path === 'string' && /^[\w.$[\]-]{1,256}$/.test(parsed.path) ? ` (${parsed.path})` : '';
    if (typeof error === 'string' && error.trim()) return `${error.trim()}${path}`;
    if (error && typeof error === 'object') {
      const code = (error as { code?: unknown }).code;
      if (typeof code === 'string' && code.trim()) return code.trim();
    }
  } catch {
    // fall through
  }
  // Always emit `status NNN: <code>` — a bare `status 404` without a colon
  // keeps Native Hub errors distinct from capability-probe failures.
  return status === 401 ? 'invalid_api_key' : `http_${status}`;
}

/** Perform one JSON request against the hub, translating failures to ShimError. */
export async function hubRequest<T = unknown>(
  ctx: ShimContext,
  scope: string,
  pathname: string,
  options: HubRequestOptions = {},
  fetchImpl: FetchLike = fetch,
): Promise<T> {
  const response = await hubFetch(ctx, scope, pathname, options, fetchImpl);
  const text = await response.text();
  if (!response.ok) {
    throw ShimError.http(scope, response.status, errorCodeFromBody(text, response.status));
  }
  if (!text.trim()) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw ShimError.network(scope, 'invalid JSON response');
  }
}

/** Binary GET; the caller consumes `response.body`. Non-2xx is translated like `hubRequest`. */
export async function hubFetchBinary(
  ctx: ShimContext,
  scope: string,
  pathname: string,
  options: HubRequestOptions = {},
  fetchImpl: FetchLike = fetch,
): Promise<Response> {
  const response = await hubFetch(ctx, scope, pathname, options, fetchImpl);
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw ShimError.http(scope, response.status, errorCodeFromBody(text, response.status));
  }
  return response;
}

async function hubFetch(
  ctx: ShimContext,
  scope: string,
  pathname: string,
  options: HubRequestOptions,
  fetchImpl: FetchLike,
): Promise<Response> {
  if (!ctx.apiUrl) throw ShimError.local(scope, 'Hub endpoint is not configured; set OD_HUB_URL');
  if (!ctx.controlKey) {
    throw ShimError.local(scope, `not logged in (no explicit Hub control key)`);
  }
  let origin: URL;
  try { origin = new URL(ctx.apiUrl); } catch { throw ShimError.local(scope, 'invalid Hub endpoint'); }
  if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
    throw ShimError.local(scope, 'Hub endpoint must be an HTTP(S) origin');
  }
  const url = new URL(pathname, origin);
  if (url.origin !== origin.origin) throw ShimError.local(scope, 'Hub request must remain on the configured origin');
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value === undefined) continue;
    if (Array.isArray(value)) for (const item of value) url.searchParams.append(key, item);
    else url.searchParams.set(key, value);
  }
  const headers = hubHeaders(ctx, options.workspaceId === undefined ? ctx.workspaceId : options.workspaceId);
  let body: string | Uint8Array | ReadableStream<Uint8Array> | undefined;
  let duplex: 'half' | undefined;
  if (options.rawStream !== undefined) {
    body = options.rawStream.stream;
    duplex = 'half';
    headers['content-type'] = 'application/octet-stream';
    headers['content-length'] = String(options.rawStream.size);
  } else if (options.rawBody !== undefined) {
    body = options.rawBody;
    headers['content-type'] = 'application/octet-stream';
  } else if (options.body !== undefined) {
    body = JSON.stringify(options.body);
    headers['content-type'] = 'application/json';
  }
  // Recheck the captured caller after any earlier resource/discovery await.
  // Keep authority failures outside the transport catch and allocate no timer
  // until the request may be dispatched.
  await assertHubConnectionCurrent(ctx);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 8_000);
  timer.unref?.();
  try {
    return await fetchImpl(url.toString(), {
      method: options.method ?? 'GET',
      redirect: 'error',
      cache: 'no-store',
      headers,
      body,
      signal: ctx.signal ? AbortSignal.any([controller.signal, ctx.signal]) : controller.signal,
      // `duplex` is required by undici for stream bodies; not yet in lib.dom's RequestInit.
      ...(duplex ? ({ duplex } as Record<string, unknown>) : {}),
    });
  } catch (error) {
    const detail = error instanceof Error
      ? (error.name === 'AbortError' ? 'timeout' : ((error as { cause?: { code?: string } }).cause?.code ?? error.message))
      : String(error);
    throw ShimError.network(scope, detail);
  } finally {
    // Covers connect + headers. Body reads have their own bound: the blob
    // routes stream fixed-length bodies and the pipeline fails on a stalled socket.
    clearTimeout(timer);
  }
}
