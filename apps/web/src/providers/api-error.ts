// The daemon answers refusals in two envelopes: the shared
// `{ error: { code, message, details? } }` (`sendApiError`) and the older flat
// `{ error: 'CODE', message? }` some workspace authorization gates still send
// (e.g. `WORKSPACE_DESIGN_SYSTEM_PERMISSION_DENIED`). Every GitLab-facing
// provider reads both through this one parser so a refusal surfaces its code
// and the server's own message instead of a bare `HTTP <status>`.

export interface ApiErrorPayload {
  code?: string;
  message?: string;
  details: Record<string, unknown> | null;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Interprets an already-decoded error body. Unknown shapes yield an empty payload. */
export function apiErrorPayloadFromJson(raw: unknown): ApiErrorPayload {
  if (!raw || typeof raw !== 'object') return { details: null };
  const body = raw as { error?: unknown; code?: unknown; message?: unknown };
  const topMessage = nonEmptyString(body.message);
  if (typeof body.error === 'string') {
    const code = nonEmptyString(body.error);
    return { ...(code ? { code } : {}), ...(topMessage ? { message: topMessage } : {}), details: null };
  }
  if (body.error && typeof body.error === 'object') {
    const nested = body.error as { code?: unknown; message?: unknown; details?: unknown };
    const code = nonEmptyString(nested.code);
    const message = nonEmptyString(nested.message) ?? topMessage;
    const details = nested.details && typeof nested.details === 'object' && !Array.isArray(nested.details)
      ? nested.details as Record<string, unknown>
      : null;
    return { ...(code ? { code } : {}), ...(message ? { message } : {}), details };
  }
  const code = nonEmptyString(body.code);
  return { ...(code ? { code } : {}), ...(topMessage ? { message: topMessage } : {}), details: null };
}

/** Reads a failed response's body; a non-JSON body yields an empty payload. */
export async function readApiErrorPayload(resp: Response): Promise<ApiErrorPayload> {
  try {
    return apiErrorPayloadFromJson(await resp.clone().json());
  } catch {
    return { details: null };
  }
}
