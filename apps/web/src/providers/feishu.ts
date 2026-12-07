// docs/next/feishu.md — web fetchers for the signed-in user's Feishu link.
// Same daemon routes as `od feishu status|link|unlink`.

import {
  FEISHU_RETURN_QUERY,
  isFeishuReturnResult,
  pickFeishuLinkStatus,
  pickFeishuAuthorizeSession,
  pickFeishuOnboardSession,
  USER_FEISHU_AUTHORIZE_PATH,
  USER_FEISHU_LINK_PATH,
  USER_FEISHU_ONBOARD_PATH,
  USER_FEISHU_PATH,
  type FeishuAuthorizationExtension,
  type FeishuAuthorizeSession,
  type FeishuLinkStartRequest,
  type FeishuLinkStartResponse,
  type FeishuLinkStatus,
  type FeishuOnboardSession,
  type FeishuReturnResult,
} from '@open-design/contracts';

import { readApiErrorPayload } from './api-error';

export class FeishuRequestError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  constructor(status: number, code: string | undefined, message: string) {
    super(message);
    this.name = 'FeishuRequestError';
    this.status = status;
    this.code = code;
  }
}

async function request(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<unknown> {
  const resp = await fetch(path, {
    method,
    cache: 'no-store',
    ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  if (!resp.ok) {
    const payload = await readApiErrorPayload(resp);
    throw new FeishuRequestError(resp.status, payload.code, payload.message ?? `HTTP ${resp.status}`);
  }
  return resp.json();
}

export async function fetchFeishuLinkStatus(): Promise<FeishuLinkStatus> {
  return pickFeishuLinkStatus(await request('GET', USER_FEISHU_PATH));
}

export async function startFeishuLink(input: FeishuLinkStartRequest = {}): Promise<FeishuLinkStartResponse> {
  const body = (await request('POST', USER_FEISHU_LINK_PATH, input)) as Partial<FeishuLinkStartResponse> | null;
  if (typeof body?.authorizeUrl !== 'string' || !/^https?:\/\//.test(body.authorizeUrl)) throw new FeishuRequestError(503, 'HUB_UNAVAILABLE', 'no authorization URL');
  return { authorizeUrl: body.authorizeUrl, expiresAt: typeof body.expiresAt === 'string' ? body.expiresAt : '' };
}

function session(raw: unknown): FeishuOnboardSession {
  const picked = pickFeishuOnboardSession(raw);
  if (!picked) throw new FeishuRequestError(503, 'HUB_UNAVAILABLE', 'no linking session');
  return picked;
}

/** QR method: start a session (the server talks to Feishu and polls it). */
export async function beginFeishuOnboard(options: { relink?: boolean } = {}): Promise<FeishuOnboardSession> {
  return session(await request('POST', USER_FEISHU_ONBOARD_PATH, options.relink ? { relink: true } : {}));
}

export async function readFeishuOnboard(id: string): Promise<FeishuOnboardSession> {
  return session(await request('GET', `${USER_FEISHU_ONBOARD_PATH}/${encodeURIComponent(id)}`));
}

export async function cancelFeishuOnboard(id: string): Promise<FeishuOnboardSession> {
  return session(await request('DELETE', `${USER_FEISHU_ONBOARD_PATH}/${encodeURIComponent(id)}`));
}

function authorizeSession(raw: unknown): FeishuAuthorizeSession {
  const picked = pickFeishuAuthorizeSession(raw);
  if (!picked) throw new FeishuRequestError(503, 'HUB_UNAVAILABLE', 'no authorization session');
  return picked;
}

/** Second scan (specs/current/feishu-requirements.md §2): allow access to requirement documents. */
export async function beginFeishuAuthorize(extension?: FeishuAuthorizationExtension): Promise<FeishuAuthorizeSession> {
  return authorizeSession(await request('POST', USER_FEISHU_AUTHORIZE_PATH, extension ? { extension } : undefined));
}

export async function readFeishuAuthorize(id: string): Promise<FeishuAuthorizeSession> {
  return authorizeSession(await request('GET', `${USER_FEISHU_AUTHORIZE_PATH}/${encodeURIComponent(id)}`));
}

export async function cancelFeishuAuthorize(id: string): Promise<FeishuAuthorizeSession> {
  return authorizeSession(await request('DELETE', `${USER_FEISHU_AUTHORIZE_PATH}/${encodeURIComponent(id)}`));
}

export async function unlinkFeishu(): Promise<FeishuLinkStatus> {
  return pickFeishuLinkStatus(await request('DELETE', USER_FEISHU_PATH));
}

/** `?feishu=<result>` the daemon's callback left on `/settings`, if any. */
export function feishuReturnResultFromLocation(search: string = typeof window === 'undefined' ? '' : window.location.search): FeishuReturnResult | null {
  const value = new URLSearchParams(search).get(FEISHU_RETURN_QUERY);
  return isFeishuReturnResult(value) ? value : null;
}

/** Drop `?feishu=` so a reload does not show the result again. */
export function clearFeishuReturnQuery(): void {
  if (typeof window === 'undefined') return;
  const url = new URL(window.location.href);
  if (!url.searchParams.has(FEISHU_RETURN_QUERY)) return;
  url.searchParams.delete(FEISHU_RETURN_QUERY);
  window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
}
