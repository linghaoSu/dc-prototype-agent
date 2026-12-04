import type { Express, Request, Response } from 'express';

import { sendApiError } from '../http/api-errors.js';
import { nativeHubAuthorizationFailureForRequest } from '../collab/request-workspace-context.js';

const ACCOUNT_PREFIX = '/api/message-center';
const PUBLIC_PREFIX = '/api/message-center-public';

export interface NativeHubMessageCenterTarget {
  hubUrl: string;
  controlKey: string;
}

export interface RegisterNativeHubMessageCenterRoutesDeps {
  targetForRequest: (req: Request) => NativeHubMessageCenterTarget | null;
  fetch?: typeof fetch;
}

function allowed(method: string, pathname: string): boolean {
  if (method === 'GET' && pathname === '/messages') return true;
  if (method !== 'POST') return false;
  return pathname === '/read-all' || /^\/messages\/[^/]+\/read$/u.test(pathname);
}

function requestBody(req: Request): Buffer | string | undefined {
  if (req.method === 'GET' || req.method === 'HEAD' || req.body == null) return undefined;
  if (Buffer.isBuffer(req.body) || typeof req.body === 'string') return req.body;
  return JSON.stringify(req.body);
}

async function proxy(
  req: Request,
  res: Response,
  target: NativeHubMessageCenterTarget,
  prefix: string,
  authenticated: boolean,
  fetchImpl: typeof fetch,
): Promise<void> {
  const suffix = req.originalUrl.slice(prefix.length);
  const parsed = new URL(suffix, 'http://message-center.local');
  if (!allowed(req.method, parsed.pathname)) {
    res.status(404).json({ error: 'unknown_message_center_path' });
    return;
  }
  const base = new URL(target.hubUrl);
  if ((base.protocol !== 'http:' && base.protocol !== 'https:') || base.username || base.password) {
    res.status(500).json({ error: 'invalid_native_hub_url' });
    return;
  }
  const upstream = new URL(
    `/api/v1/message-center${parsed.pathname}${parsed.search}`,
    base.origin,
  );
  const headers: Record<string, string> = {
    accept: typeof req.headers.accept === 'string' ? req.headers.accept : 'application/json',
  };
  if (authenticated) headers.authorization = `Bearer ${target.controlKey}`;
  if (typeof req.headers['content-type'] === 'string') {
    headers['content-type'] = req.headers['content-type'];
  }
  try {
    const body = requestBody(req);
    const response = await fetchImpl(upstream, {
      method: req.method,
      headers,
      ...(body === undefined ? {} : { body }),
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
    });
    res.status(response.status);
    const contentType = response.headers.get('content-type');
    if (contentType) res.setHeader('content-type', contentType);
    const cacheControl = response.headers.get('cache-control');
    if (cacheControl) res.setHeader('cache-control', cacheControl);
    res.send(Buffer.from(await response.arrayBuffer()));
  } catch {
    res.status(502).json({ error: 'native_hub_message_center_unavailable' });
  }
}

/** Native Hub inbox transport. */
export function registerNativeHubMessageCenterRoutes(
  app: Express,
  deps: RegisterNativeHubMessageCenterRoutesDeps,
): void {
  const fetchImpl = deps.fetch ?? fetch;
  const target = (req: Request, res: Response): NativeHubMessageCenterTarget | null => {
    const value = deps.targetForRequest(req);
    if (value) return value;
    const failure = nativeHubAuthorizationFailureForRequest(req);
    sendApiError(res, failure.status, failure.code, failure.message, { retryable: false });
    return null;
  };

  app.get(`${PUBLIC_PREFIX}/messages`, async (req, res) => {
    const resolved = target(req, res);
    if (resolved) await proxy(req, res, resolved, PUBLIC_PREFIX, false, fetchImpl);
  });

  app.all(`${ACCOUNT_PREFIX}/*splat`, async (req, res) => {
    const resolved = target(req, res);
    if (resolved) await proxy(req, res, resolved, ACCOUNT_PREFIX, true, fetchImpl);
  });
}
