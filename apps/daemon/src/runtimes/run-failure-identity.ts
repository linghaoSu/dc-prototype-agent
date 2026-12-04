// How a chat run names a failure to the client (#24b step 5.0, moved out of
// `server.ts` unchanged): the SSE `error` payload, the one known upstream
// stream error that is reworded, and the runtime identity a failure ships.

import type { ApiError, ApiErrorCode } from '@open-design/contracts';
import { createCompatApiError } from '../http/api-errors.js';

type ApiErrorInit = Omit<ApiError, 'code' | 'message'>;

/**
 * The optional `ApiError` fields, each also allowed to be an explicit
 * `undefined`: the run start builds `details: raw ? {…} : undefined`, and the
 * SSE frame is JSON, where an `undefined` field and an absent one are the same.
 */
export type SseErrorInit = { [K in keyof ApiErrorInit]?: ApiErrorInit[K] | undefined };

export function createSseErrorPayload(code: ApiErrorCode, message: string, init: SseErrorInit = {}) {
  return { message, error: createCompatApiError(code, message, init as ApiErrorInit) };
}

export function rewriteKnownAgentStreamError(_agentId: string | null | undefined, message: unknown, _failureText = ''): string {
  return typeof message === 'string' && message.trim()
    ? message.trim()
    : 'Agent stream error';
}

/**
 * The runtime identity a failure ships as structured data: the runtime's
 * display name, which is the one fact the localized copy interpolates.
 *
 * Read straight off the already-resolved `RuntimeAgentDef` — a pure lookup on
 * a value this run resolved before it spawned, so naming the failure adds no
 * work and no waiting to the failure path.
 *
 * @param def - The resolved `RuntimeAgentDef` for this run.
 * @returns An `AcpAgentIdentity`, with `null` when the runtime is unknown.
 */
export function agentFailureIdentity(def: { name?: string | null } | null | undefined): { agentName: string | null } {
  return { agentName: def?.name ?? null };
}
