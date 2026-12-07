// ---------------------------------------------------------------------------
// Feishu (Lark) account linking — docs/next/feishu.md.
//
// The hub owns the link (tokens never leave it); the daemon proxies the
// signed-in user's own requests. Nothing in these shapes carries a token,
// authorization code, state or PKCE verifier. The hub cannot import this
// package, so `FeishuLinkStatus` mirrors the hub's `FeishuLinkStatusWire`.
// ---------------------------------------------------------------------------

import type { ApiErrorCode } from '../errors.js';

/** Daemon routes (web + `od feishu`). */
export const USER_FEISHU_PATH = '/api/user/feishu';
/** OAuth method (optional): start an authorization-code link. */
export const USER_FEISHU_LINK_PATH = '/api/user/feishu/link';
/** QR method (default): `POST` begins a session; `GET|DELETE …/:id` reads or cancels it. */
export const USER_FEISHU_ONBOARD_PATH = '/api/user/feishu/onboard';
/** Browser-only: the redirect URL registered in the Feishu console. */
export const USER_FEISHU_CALLBACK_PATH = '/api/user/feishu/callback';
/** Where the callback sends the browser; the `feishu` query carries the result. */
export const FEISHU_RETURN_PATH = '/settings';
export const FEISHU_RETURN_QUERY = 'feishu';

export type FeishuLinkStatusValue = 'linked' | 'needs_reauth';

export type FeishuReauthReason = 'refresh_rejected' | 'refresh_expired' | 'key_unavailable' | 'app_changed' | 'app_secret_rejected';

/** `qr`: scan a QR code; Feishu creates a personal agent app for the user. `oauth`: the deployment's self-built app. */
export type FeishuLinkMethodOption = 'qr' | 'oauth';
export type FeishuLinkMethod = 'qr_app' | 'oauth';
export type FeishuTenantBrand = 'feishu' | 'lark';

export interface FeishuLinkStatus {
  /** At least one linking method is available. False: every other field is empty. */
  configured: boolean;
  methods: FeishuLinkMethodOption[];
  method: FeishuLinkMethod | null;
  tenantBrand: FeishuTenantBrand | null;
  /** QR links: the user's own Feishu app id (client_id; not a secret). */
  appId: string | null;
  /** The caller is a hub operator (may be shown setup guidance). */
  canConfigure: boolean;
  /** The server is misconfigured for Feishu; every method is off until an operator fixes it. */
  setupIssue: 'egress_credential_missing' | null;
  linked: boolean;
  status: FeishuLinkStatusValue | null;
  name: string | null;
  avatarUrl: string | null;
  /** Email Feishu reports (admin-imported, unverified); display only. */
  email: string | null;
  gitlabEmail: string | null;
  /** Both emails known and different: warn, never block. */
  emailMismatch: boolean;
  /** Scopes Feishu granted, e.g. `offline_access`. */
  scopes: string[];
  linkedAt: string | null;
  reauthReason: FeishuReauthReason | null;
  /** Document access (specs/current/feishu-requirements.md §2). */
  userAuth: FeishuUserAuthStatus;
}

/**
 * The user authorization behind document access. QR links get it from a
 * second scan (`/api/user/feishu/authorize`); OAuth links from scope group `docs`.
 */
export interface FeishuUserAuthStatus {
  status: 'none' | 'authorized' | 'needs_auth';
  /** Why a new scan is needed (`refresh_rejected`, `refresh_expired`, `key_unavailable`, …). */
  reason: string | null;
  scopes: string[];
  /** Requirement-document scopes not granted (empty when complete). */
  missingScopes: string[];
  authorizedAt: string | null;
}

export function pickFeishuUserAuthStatus(raw: unknown): FeishuUserAuthStatus {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []);
  return {
    status: r.status === 'authorized' || r.status === 'needs_auth' ? r.status : 'none',
    reason: typeof r.reason === 'string' && r.reason ? r.reason : null,
    scopes: strings(r.scopes),
    missingScopes: strings(r.missingScopes),
    authorizedAt: typeof r.authorizedAt === 'string' && r.authorizedAt ? r.authorizedAt : null,
  };
}

/** `POST /api/user/feishu/link` body. */
export interface FeishuLinkStartRequest {
  scopeGroups?: string[];
  /** Project selection to restore in Settings after the same browser session completes OAuth. */
  returnProjectId?: string;
}

export interface FeishuLinkStartResponse {
  /** Open in a browser signed in to this web app as the same user. */
  authorizeUrl: string;
  expiresAt: string;
}

/** `storing`: Feishu approved and the server is saving the link (no longer cancellable; keep polling). */
export type FeishuOnboardStatus = 'pending' | 'storing' | 'completed' | 'expired' | 'failed' | 'cancelled';
export type FeishuOnboardFailure = 'linked_elsewhere' | 'denied' | 'no_open_id' | 'feishu_error';

/** A QR linking session. The device code and the app secret never appear here. */
export interface FeishuOnboardSession {
  id: string;
  status: FeishuOnboardStatus;
  /** While pending: the content of the QR code to scan with Feishu. */
  qrUrl: string | null;
  expiresAt: string;
  /** How often the server polls Feishu; a client may poll the session at the same pace. */
  intervalSec: number;
  error: FeishuOnboardFailure | null;
}

/** QR content must be an https Feishu/Lark scan page, nothing else. */
export const FEISHU_SCAN_HOSTS: readonly string[] = ['open.feishu.cn', 'open.larksuite.com'];

export function isFeishuScanUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && FEISHU_SCAN_HOSTS.includes(url.hostname);
  } catch {
    return false;
  }
}

/** `POST /api/user/feishu/onboard` body: `relink` replaces an existing link (otherwise 409 FEISHU_ALREADY_LINKED). */
export interface FeishuOnboardStartRequest {
  relink?: boolean;
}

export function pickFeishuOnboardSession(raw: unknown): FeishuOnboardSession | null {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  if (!r || typeof r.id !== 'string') return null;
  const statuses: readonly FeishuOnboardStatus[] = ['pending', 'storing', 'completed', 'expired', 'failed', 'cancelled'];
  const errors: readonly FeishuOnboardFailure[] = ['linked_elsewhere', 'denied', 'no_open_id', 'feishu_error'];
  if (!statuses.includes(r.status as FeishuOnboardStatus)) return null;
  return {
    id: r.id,
    status: r.status as FeishuOnboardStatus,
    qrUrl: isFeishuScanUrl(r.qrUrl) ? r.qrUrl : null,
    expiresAt: typeof r.expiresAt === 'string' ? r.expiresAt : '',
    intervalSec: typeof r.intervalSec === 'number' && r.intervalSec > 0 ? r.intervalSec : 5,
    error: errors.includes(r.error as FeishuOnboardFailure) ? (r.error as FeishuOnboardFailure) : null,
  };
}

/** Results the callback reports back through `?feishu=`. */
export type FeishuReturnResult =
  | 'linked'
  | 'state_invalid'
  | 'denied'
  | 'linked_elsewhere'
  | 'exchange_failed'
  | 'unavailable'
  | 'not_configured'
  | 'sign_in_required'
  | 'failed';

export const FEISHU_RETURN_RESULTS: readonly FeishuReturnResult[] = [
  'linked',
  'state_invalid',
  'denied',
  'linked_elsewhere',
  'exchange_failed',
  'unavailable',
  'not_configured',
  'sign_in_required',
  'failed',
];

export function isFeishuReturnResult(value: unknown): value is FeishuReturnResult {
  return typeof value === 'string' && (FEISHU_RETURN_RESULTS as readonly string[]).includes(value);
}

/** Hub `error` → daemon API error code + the `?feishu=` result. */
export const FEISHU_LINK_ERROR_CODES = {
  feishu_not_configured: { status: 404, code: 'FEISHU_NOT_CONFIGURED', result: 'not_configured' },
  feishu_state_invalid: { status: 400, code: 'FEISHU_STATE_INVALID', result: 'state_invalid' },
  feishu_denied: { status: 400, code: 'FEISHU_DENIED', result: 'denied' },
  feishu_account_linked_elsewhere: { status: 409, code: 'FEISHU_ACCOUNT_LINKED_ELSEWHERE', result: 'linked_elsewhere' },
  feishu_exchange_failed: { status: 502, code: 'FEISHU_EXCHANGE_FAILED', result: 'exchange_failed' },
  feishu_unavailable: { status: 503, code: 'FEISHU_UNAVAILABLE', result: 'unavailable' },
  feishu_onboard_not_found: { status: 404, code: 'FEISHU_ONBOARD_NOT_FOUND', result: 'failed' },
  feishu_already_linked: { status: 409, code: 'FEISHU_ALREADY_LINKED', result: 'failed' },
} as const satisfies Record<string, { status: number; code: ApiErrorCode; result: FeishuReturnResult }>;

export type FeishuHubErrorCode = keyof typeof FEISHU_LINK_ERROR_CODES;

/** Defensive pick of a hub status body; unknown fields are dropped. */
export function pickFeishuLinkStatus(raw: unknown): FeishuLinkStatus {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const str = (v: unknown) => (typeof v === 'string' && v.length > 0 ? v : null);
  const status = r.status === 'linked' || r.status === 'needs_reauth' ? r.status : null;
  const reasons: readonly FeishuReauthReason[] = ['refresh_rejected', 'refresh_expired', 'key_unavailable', 'app_changed', 'app_secret_rejected'];
  const methods = Array.isArray(r.methods) ? r.methods.filter((m): m is FeishuLinkMethodOption => m === 'qr' || m === 'oauth') : [];
  return {
    configured: r.configured === true,
    methods,
    method: r.method === 'qr_app' || r.method === 'oauth' ? r.method : null,
    tenantBrand: r.tenantBrand === 'feishu' || r.tenantBrand === 'lark' ? r.tenantBrand : null,
    appId: str(r.appId),
    canConfigure: r.canConfigure === true,
    setupIssue: r.setupIssue === 'egress_credential_missing' ? 'egress_credential_missing' : null,
    linked: r.linked === true,
    status,
    name: str(r.name),
    avatarUrl: str(r.avatarUrl),
    email: str(r.email),
    gitlabEmail: str(r.gitlabEmail),
    emailMismatch: r.emailMismatch === true,
    scopes: Array.isArray(r.scopes) ? r.scopes.filter((s): s is string => typeof s === 'string') : [],
    linkedAt: str(r.linkedAt),
    reauthReason: reasons.includes(r.reauthReason as FeishuReauthReason) ? (r.reauthReason as FeishuReauthReason) : null,
    userAuth: pickFeishuUserAuthStatus(r.userAuth),
  };
}
