/**
 * Failure of per-run credential resolution (F11c §2.1). Carries names only,
 * never a value. `runErrorCode` is the literal `run.errorCode`:
 * `SECRET_MISSING:<name>` for a missing secret, the bare code otherwise.
 */
export type RunCredentialErrorCode =
  | 'HUB_UNAVAILABLE'
  | 'RUNTIME_KEY_REJECTED'
  | 'SECRET_MISSING'
  | 'RUN_ACTOR_REQUIRED'
  | 'BYOK_PROFILE_UNKNOWN'
  /** F13a: a media provider whose only credential is a daemon-host identity. */
  | 'MEDIA_PROVIDER_UNAVAILABLE_IN_MULTI_USER'
  /** F15 user login files (strict only); `names[0]` is the agent id. */
  | 'LOGIN_MISSING'
  | 'LOGIN_INVALID'
  | 'LOGIN_EXPIRED'
  | 'LOGIN_FILE_INVALID'
  | 'LOGIN_FILE_TAMPERED'
  | 'LOGIN_DISABLED'
  /** P1: the credential route refused; `names[0]` is the reason (`no_binding`, `credential_disabled`, …). */
  | 'BLOCKED_CREDENTIAL_SCOPE'
  /**
   * #89: a rotating native login (codex / claude) is live in another user's
   * home — one live run per shared login. `names[0]` is the agent id; retryable.
   */
  | 'CREDENTIAL_LOGIN_IN_USE'
  /** P1: the route picked a copilot / custom-provider credential and no provider runtime is installed. */
  | 'PROVIDER_RUNTIME_UNAVAILABLE'
  /** P2 provider runtime refusals at prepare (`names[0]` is the credential kind); only UNREACHABLE is retryable. */
  | 'PROVIDER_AUTH_FAILED'
  | 'PROVIDER_UNREACHABLE'
  | 'PROVIDER_CREDENTIAL_UNUSABLE'
  | 'PROVIDER_MODEL_UNAVAILABLE'
  | 'PROVIDER_UNSUPPORTED';

const SUFFIXED_CODES: ReadonlySet<RunCredentialErrorCode> = new Set(['SECRET_MISSING', 'LOGIN_MISSING', 'LOGIN_INVALID', 'LOGIN_EXPIRED', 'LOGIN_FILE_INVALID', 'LOGIN_FILE_TAMPERED', 'LOGIN_DISABLED', 'BLOCKED_CREDENTIAL_SCOPE', 'CREDENTIAL_LOGIN_IN_USE']);

export class RunCredentialError extends Error {
  readonly code: RunCredentialErrorCode;
  readonly names: readonly string[];
  /** Only `HUB_UNAVAILABLE` and `CREDENTIAL_LOGIN_IN_USE` are worth retrying; every other code needs a human. */
  readonly retryable: boolean;

  constructor(code: RunCredentialErrorCode, message: string, names: readonly string[] = [], options: { retryable?: boolean } = {}) {
    super(message);
    this.name = 'RunCredentialError';
    this.code = code;
    this.names = [...names];
    this.retryable = options.retryable ?? (code === 'HUB_UNAVAILABLE' || code === 'CREDENTIAL_LOGIN_IN_USE');
  }

  get runErrorCode(): string {
    if (SUFFIXED_CODES.has(this.code) && this.names.length > 0) return `${this.code}:${this.names[0]}`;
    return this.code;
  }
}

/** Failure details that say the stored login itself is dead (expired, revoked or reused upstream). */
const EXPIRED_LOGIN_DETAILS: ReadonlySet<string> = new Set(['refresh_token_reused', 'stale_profile']);

/**
 * F15 §6 M7: a terminal CLI auth failure on a run that was satisfied by a
 * present login file (no hub secret for the agent) is `LOGIN_INVALID:<agent>`
 * — the login was rejected upstream; the fix is "sign in again", not the hub
 * secret settings. When the CLI said the token was reused, revoked or
 * expired (Codex `refresh_token_reused`) it is `LOGIN_EXPIRED:<agent>`, a
 * state the agent-access view reports as `login_expired`. Pure: names only.
 */
export function loginInvalidRecode(input: {
  failureCategory: string | null | undefined;
  failureDetail?: string | null | undefined;
  currentErrorCode: string | null | undefined;
  primarySecretOrigin: 'hub' | 'local' | undefined;
  loginFiles: ReadonlyArray<{ agent: string; method: 'oauth_file' | 'config'; present: boolean }> | undefined;
}): string | null {
  if (input.failureCategory !== 'auth') return null;
  if (typeof input.currentErrorCode === 'string' && (input.currentErrorCode.startsWith('SECRET_') || input.currentErrorCode.startsWith('LOGIN_'))) return null;
  if (input.primarySecretOrigin === 'hub') return null;
  const login = input.loginFiles?.find((f) => f.method === 'oauth_file' && f.present);
  if (!login) return null;
  return typeof input.failureDetail === 'string' && EXPIRED_LOGIN_DETAILS.has(input.failureDetail)
    ? `LOGIN_EXPIRED:${login.agent}`
    : `LOGIN_INVALID:${login.agent}`;
}
