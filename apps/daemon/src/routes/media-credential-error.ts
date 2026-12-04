/**
 * F13a §4.2 — the ONE HTTP mapping of a `RunCredentialError` raised by the
 * media credential seam. Shared by `routes/media.ts` (voices, config) and
 * `routes/xai.ts`; the research route wraps the same table into a
 * `ResearchError` envelope. Names only: `details.name` is the hub secret name.
 */
import { requestPrincipal, type Principal } from '../auth/principal.js';
import type { RunCredentialError } from '../services/run-credentials-error.js';

export interface MediaCredentialHttpError {
  status: number;
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

function providerIdFromName(name: string | undefined): string | undefined {
  if (!name || !name.startsWith('MEDIA_API_KEY:')) return undefined;
  return name.slice('MEDIA_API_KEY:'.length) || undefined;
}

/**
 * Pure table. `userPrincipal` refines `RUN_ACTOR_REQUIRED` into
 * `RUNTIME_KEY_REQUIRED` for a bare `odc_` bearer with no runtime key — the
 * same rule as `routes/runs.ts` `deriveRunActor`.
 */
export function mediaCredentialHttpError(err: RunCredentialError, options: { userPrincipal: boolean }): MediaCredentialHttpError {
  const name = err.names[0];
  const providerId = providerIdFromName(name);
  switch (err.code) {
    case 'HUB_UNAVAILABLE':
      return { status: 503, code: 'HUB_UNAVAILABLE', message: err.message, details: { retryable: true } };
    case 'RUNTIME_KEY_REJECTED':
      return { status: 403, code: 'RUNTIME_KEY_REJECTED', message: err.message };
    case 'RUN_ACTOR_REQUIRED':
      return options.userPrincipal
        ? { status: 403, code: 'RUNTIME_KEY_REQUIRED', message: 'this credential cannot use media providers; sign in through the browser to obtain a runtime key' }
        : { status: 403, code: 'RUN_ACTOR_REQUIRED', message: err.message };
    case 'SECRET_MISSING':
      return { status: 424, code: 'SECRET_MISSING', message: err.message, details: { ...(name ? { name } : {}), ...(providerId ? { providerId } : {}) } };
    case 'MEDIA_PROVIDER_UNAVAILABLE_IN_MULTI_USER':
      return { status: 403, code: 'MEDIA_PROVIDER_UNAVAILABLE_IN_MULTI_USER', message: err.message, details: { ...(providerId ? { providerId } : {}) } };
    default:
      return { status: 403, code: err.code, message: err.message };
  }
}

/** Express adapter: answers `{error:{code,message,details?}}` with the mapped status. */
export function sendMediaCredentialError(req: unknown, res: { status(code: number): { json(body: unknown): unknown } }, err: RunCredentialError): void {
  const mapped = mediaCredentialHttpError(err, { userPrincipal: requestPrincipal(req as { principal?: Principal }).kind === 'user' });
  res.status(mapped.status).json({ error: { code: mapped.code, message: mapped.message, ...(mapped.details ? { details: mapped.details } : {}) } });
}
