// Thin POST-and-decode wrappers around the daemon's /api/test/connection route.
// The daemon always answers with HTTP 200 and a `ConnectionTestResponse`
// body even on upstream-caused failures, so the only paths that throw here
// are network-level errors and abort signals.

import type {
  AgentTestRequest,
  ConnectionTestCredentialErrorCode,
  ConnectionTestRequest,
  ConnectionTestResponse,
  ProviderTestRequest,
} from '../types';

const CREDENTIAL_ERROR_CODES = new Set<ConnectionTestCredentialErrorCode>([
  'SECRET_MISSING',
  'LOGIN_MISSING',
  'LOGIN_INVALID',
  'LOGIN_FILE_INVALID',
  'LOGIN_FILE_TAMPERED',
  'LOGIN_DISABLED',
]);

function credentialErrorCode(value: unknown): ConnectionTestCredentialErrorCode | null {
  return typeof value === 'string' && CREDENTIAL_ERROR_CODES.has(value as ConnectionTestCredentialErrorCode)
    ? value as ConnectionTestCredentialErrorCode
    : null;
}

function requestModel(body: ConnectionTestRequest): string | undefined {
  const model = (body as { model?: unknown }).model;
  if (typeof model === 'string' && model.trim()) return model.trim();
  return body.mode === 'agent' ? 'default' : undefined;
}

async function postTest(
  body: ConnectionTestRequest,
  signal?: AbortSignal,
): Promise<ConnectionTestResponse> {
  const start = Date.now();
  try {
    const response = await fetch('/api/test/connection', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    if (!response.ok) {
      let detail: string | undefined;
      let credentialError: ConnectionTestResponse['credentialError'];
      try {
        const payload = (await response.json()) as
          | { error?: { code?: unknown; message?: string; names?: unknown; details?: { names?: unknown } }; message?: string }
          | null;
        detail = payload?.error?.message ?? payload?.message;
        const code = response.status === 424
          ? credentialErrorCode(payload?.error?.code)
          : null;
        if (code) {
          const names = payload?.error?.names ?? payload?.error?.details?.names;
          credentialError = {
            code,
            names: Array.isArray(names)
              ? names.filter((name): name is string => typeof name === 'string')
              : [],
          };
        }
      } catch {
        // body was not JSON — keep detail undefined.
      }
      return {
        ok: false,
        kind: credentialError ? 'agent_credential_required' : 'unknown',
        latencyMs: Date.now() - start,
        model: requestModel(body),
        detail: detail ?? `Daemon responded with ${response.status}`,
        ...(credentialError ? { credentialError } : {}),
      };
    }
    return (await response.json()) as ConnectionTestResponse;
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw err;
    }
    return {
      ok: false,
      kind: 'unknown',
      latencyMs: Date.now() - start,
      model: requestModel(body),
      detail: err instanceof Error ? err.message : 'Network request failed',
    };
  }
}

export function testApiProvider(
  input: ProviderTestRequest,
  signal?: AbortSignal,
): Promise<ConnectionTestResponse> {
  return postTest({ mode: 'provider', ...input }, signal);
}

export function testAgent(
  input: AgentTestRequest,
  signal?: AbortSignal,
): Promise<ConnectionTestResponse> {
  return postTest({ mode: 'agent', ...input }, signal);
}
