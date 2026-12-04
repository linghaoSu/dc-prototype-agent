import { mediaFailureNextStep } from '@open-design/contracts';

import { redactSecrets } from '../redact.js';
import { RunCredentialError } from '../services/run-credentials-error.js';
import type { MediaTaskError } from './tasks.js';

/** F13a §4.2: HTTP status a `RunCredentialError` code maps to on a media task. */
function statusForCredentialCode(code: RunCredentialError['code']): number {
  switch (code) {
    case 'HUB_UNAVAILABLE':
      return 503;
    case 'SECRET_MISSING':
      return 424;
    default:
      return 403;
  }
}

/**
 * Build the persisted failure record for a media task.
 *
 * A media failure is the only thing the client has left to explain itself
 * with, so anything the producer proved must survive into the snapshot: the
 * stable `code` triage keys on, the optional `subject` naming what a safety
 * policy objected to, and `retryable` so the UI can stop inviting a retry that
 * cannot succeed. Absent fields stay absent rather than being defaulted —
 * `retryable: false` invented here would tell a user a transient outage is
 * permanent.
 *
 * `nextStep` is the one field this function derives rather than copies, and it
 * is the field a reader is meant to act on. Everything else describes the
 * failure; only `nextStep` answers "so what now?". It is computed from the RAW
 * failure, before `status` is defaulted to 400, so a missing upstream status
 * stays missing instead of being read as a bad request.
 *
 * Lives outside `routes/media.ts` because it is a pure function about media
 * failures, not about HTTP, and callers (tests included) should not have to
 * load the whole route module — and its Express/SQLite/blob-store dependency
 * graph — to classify one error.
 */
export function mediaTaskErrorFromFailure(
  err: any,
  context: { model?: string | undefined } = {},
): MediaTaskError {
  // F13a: a credential seam failure is classified by its own code + secret
  // name (`SECRET_MISSING` + `MEDIA_API_KEY:<id>` → `add-account-key`); the
  // message carries names only.
  if (err instanceof RunCredentialError) {
    const name = err.names[0];
    const providerId = name && name.startsWith('MEDIA_API_KEY:') ? name.slice('MEDIA_API_KEY:'.length) : undefined;
    const details = { ...(name ? { name } : {}), ...(providerId ? { providerId } : {}) };
    const status = statusForCredentialCode(err.code);
    return {
      message: err.message,
      status,
      code: err.code,
      retryable: err.retryable,
      details,
      nextStep: mediaFailureNextStep({ code: err.code, status, message: err.message, retryable: err.retryable, model: context.model, details }),
    };
  }
  const subject = err?.subject;
  const retryable = err?.retryable;
  const code = typeof err?.code === 'string' && err.code.trim()
    ? err.code.trim()
    : undefined;
  // F13a M5: a provider that echoes the bearer back in its error body must
  // not put the key on the task row, the SSE frame or the CLI's stderr.
  const message = redactSecrets(String(err && err.message ? err.message : err));
  return {
    message,
    status: typeof err?.status === 'number' ? err.status : 400,
    ...(code ? { code } : {}),
    ...(subject === 'prompt' || subject === 'input_image' || subject === 'output_image'
      ? { subject }
      : {}),
    ...(typeof retryable === 'boolean' ? { retryable } : {}),
    nextStep: mediaFailureNextStep({
      code,
      status: typeof err?.status === 'number' ? err.status : undefined,
      message,
      retryable: typeof retryable === 'boolean' ? retryable : undefined,
      model: context.model,
    }),
  };
}
