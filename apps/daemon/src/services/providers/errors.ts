import type { ApiErrorCode } from '@open-design/contracts';

export type ProviderErrorCode = Extract<ApiErrorCode, `PROVIDER_${string}`> | 'BAD_REQUEST' | 'NOT_FOUND';

/**
 * One error type for the provider runtime. `status` is the HTTP status the
 * route answers with; `retryable` separates an upstream wobble (GitHub 5xx,
 * timeout) from a verdict about the credential. Messages never carry a token,
 * key, or upstream response body that could echo one.
 */
export class ProviderError extends Error {
  readonly code: ProviderErrorCode;
  readonly status: number;
  readonly retryable: boolean;

  constructor(code: ProviderErrorCode, message: string, options: { status?: number; retryable?: boolean } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    this.retryable = options.retryable ?? code === 'PROVIDER_UNREACHABLE';
    this.status = options.status ?? defaultStatus(code);
  }
}

function defaultStatus(code: ProviderErrorCode): number {
  switch (code) {
    case 'BAD_REQUEST':
    case 'PROVIDER_ENDPOINT_REJECTED':
      return 400;
    case 'NOT_FOUND':
      return 404;
    case 'PROVIDER_MODEL_UNAVAILABLE':
    case 'PROVIDER_UNSUPPORTED':
      return 422;
    case 'PROVIDER_UNREACHABLE':
      return 503;
    default:
      return 502;
  }
}

export function isProviderError(value: unknown): value is ProviderError {
  return value instanceof ProviderError;
}

/** Bounded wait for a non-streaming upstream call. */
export const PROVIDER_HTTP_TIMEOUT_MS = 15_000;

export async function readJsonObject(response: Response, context: string): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new ProviderError('PROVIDER_UNREACHABLE', `${context}: invalid response (HTTP ${response.status})`);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ProviderError('PROVIDER_UNREACHABLE', `${context}: unexpected response shape`);
  }
  return body as Record<string, unknown>;
}

export function stringField(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key];
  return typeof value === 'string' && value ? value : undefined;
}

export function numberField(body: Record<string, unknown>, key: string): number | undefined {
  const value = body[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function booleanField(body: Record<string, unknown>, key: string): boolean | null {
  const value = body[key];
  return typeof value === 'boolean' ? value : null;
}

/** A fetch rejection is an outage unless it is our own timeout, which is too. */
export function unreachable(context: string, error: unknown): ProviderError {
  const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
  return new ProviderError('PROVIDER_UNREACHABLE', timedOut ? `${context} timed out` : `${context} failed to connect`);
}
