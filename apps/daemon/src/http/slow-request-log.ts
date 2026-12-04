// Per-request latency evidence for `/api/*`.
//
// A request that takes at least `thresholdMs` writes one line:
//
//   [slow-request] GET /api/projects/:id/files 1834ms auth=12ms handler=1822ms status=200
//
// `auth` is the time spent before the identity middleware handed the request
// on (principal resolution); `handler` is everything after it. The route is
// the matched Express template, never the concrete URL, so lines aggregate by
// endpoint and never carry ids, query strings or file names. Streaming
// responses (SSE) are skipped: their duration is the connection lifetime.

import type { NextFunction, Request, Response } from 'express';

const START = Symbol('od.slowRequest.start');
const AUTH_DONE = Symbol('od.slowRequest.authDone');

type Timed = { [START]?: bigint; [AUTH_DONE]?: bigint };

export const SLOW_REQUEST_THRESHOLD_MS = 200;

export function slowRequestLogMiddleware(options: {
  thresholdMs?: number;
  log?: (line: string) => void;
  now?: () => bigint;
} = {}) {
  const threshold = options.thresholdMs ?? SLOW_REQUEST_THRESHOLD_MS;
  const log = options.log ?? ((line: string) => console.warn(line));
  const now = options.now ?? process.hrtime.bigint;
  return function slowRequestLog(req: Request, res: Response, next: NextFunction): void {
    const timed = req as Request & Timed;
    timed[START] = now();
    res.on('finish', () => {
      const start = timed[START];
      if (start === undefined) return;
      const end = now();
      const totalMs = Number(end - start) / 1e6;
      if (totalMs < threshold) return;
      const contentType = String(res.getHeader('content-type') ?? '');
      if (contentType.includes('text/event-stream')) return;
      const authDone = timed[AUTH_DONE];
      const authMs = authDone === undefined ? null : Number(authDone - start) / 1e6;
      const handlerMs = authDone === undefined ? null : Number(end - authDone) / 1e6;
      log(
        `[slow-request] ${req.method} ${routeTemplate(req)} ${Math.round(totalMs)}ms`
        + (authMs === null ? '' : ` auth=${Math.round(authMs)}ms handler=${Math.round(handlerMs!)}ms`)
        + ` status=${res.statusCode}`,
      );
    });
    next();
  };
}

/** Called by the identity middleware the moment it hands the request on. */
export function markRequestAuthResolved(req: Request, now: () => bigint = process.hrtime.bigint): void {
  (req as Request & Timed)[AUTH_DONE] = now();
}

// Fixed words that name a project sub-resource in routes registered with a
// RegExp (raw/preview/files/... take a file path tail). Only these survive in
// a fallback label; everything else in the path is user data.
const PROJECT_SUBRESOURCE_WORDS = new Set([
  'raw', 'preview', 'powered', 'text-preview', 'files', 'history', 'versions',
]);
const API_AREA_RE = /^[a-z][a-z-]{0,40}$/u;

/**
 * The label a log line carries. A string route template is used verbatim.
 * A RegExp route (whose tail is a file path) or an unmatched path is reduced
 * to `/api/<area>/:id[/<sub-resource>]/*`: the second segment is replaced
 * unconditionally (slug ids are ids too) and nothing after the sub-resource
 * word — file names, directories — ever reaches the log.
 */
export function routeTemplate(req: Pick<Request, 'baseUrl' | 'originalUrl' | 'url'> & { route?: { path?: unknown } }): string {
  const route = req.route;
  if (route && typeof route.path === 'string') return `${req.baseUrl ?? ''}${route.path}`;
  const pathOnly = (req.originalUrl ?? req.url ?? '').split('?')[0] ?? '';
  const segments = pathOnly.split('/').filter(Boolean);
  if (segments[0] !== 'api') return '/*';
  const area = segments[1];
  if (!area) return '/api';
  if (!API_AREA_RE.test(area)) return '/api/*';
  if (segments.length === 2) return `/api/${area}`;
  const sub = segments[3];
  const label = sub && PROJECT_SUBRESOURCE_WORDS.has(sub) ? `/api/${area}/:id/${sub}` : `/api/${area}/:id`;
  return segments.length > (sub && PROJECT_SUBRESOURCE_WORDS.has(sub) ? 4 : 3) ? `${label}/*` : label;
}
