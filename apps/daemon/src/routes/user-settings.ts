/**
 * `/api/user/*` — per-user hub settings, secrets and keys passthrough (F12a).
 *
 *   GET    /api/user/settings          hub GET  /me/settings (verbatim)
 *   PUT    /api/user/settings          hub PUT  /me/settings (revision CAS)
 *   GET    /api/user/secrets           names + tails + catalog (never a value)
 *   PUT    /api/user/secrets/:name     hub PUT  /me/secrets/:name {value}
 *   DELETE /api/user/secrets/:name     hub DELETE
 *   GET    /api/user/keys              hub GET  /me/keys
 *   DELETE /api/user/keys/:id          hub DELETE /me/keys/:id
 *
 * Invariants (spec §1): one hub caller (`HubClient`, key as argument); no
 * response, log line, or journal entry ever carries a value or a key (explicit
 * field picks, never a body spread); the hub owns name grammar and schema;
 * every hub failure maps through `mapHubFailure`; `hubTargetFor` is the one
 * two-mode rule; 2xx writes call `invalidateCredentials(hubUserId)` once; a
 * hub 401 kills the credential that produced it; every response `no-store`.
 */
import express, { type Express, type Request, type Response } from 'express';
import type { ApiErrorCode, HubErrorDetails, UserKeySummary } from '@open-design/contracts';
import { isAgentLoginAgent, isUserSecretValue, LOGIN_FILE_MAX_BYTES, lookupHubCredentialFile, USER_AGENT_LOGINS_PATH } from '@open-design/contracts';

import { sendApiError } from '../http/api-errors.js';
import { isHubUnavailable, type HubHttpResult } from '../auth/hub-client.js';
import type { HubTarget, HubTargetOutcome } from '../auth/hub-target.js';
import { AgentLoginError, type AgentLoginService } from '../services/agent-login.js';

export type { HubTarget, HubTargetOutcome, HubTargetPrincipal } from '../auth/hub-target.js';

export type RegisterUserSettingsRoutesDeps = {
  multiUser: boolean;
  /** `server.ts` owns the rule (spec §3.3). */
  hubTargetFor: (req: Request) => HubTargetOutcome;
  /** `RunCredentialSource.forgetUser`. */
  /** `agent` is set when one agent's login file changed (clears its `login_expired` verdict). */
  invalidateCredentials: (hubUserId: string, agent?: string) => void;
  /** Local-mode mutation gate (same rule as `PUT /api/app-config`). */
  isLocalSameOrigin: (req: Request) => boolean;
  /** For DELETE keys when the revoked key is the caller's own (multi-user cookie only). */
  clearSessionCookie: (res: Response) => void;
  /** Interactive agent login (multi-user + container isolation); absent → the routes answer 404. */
  agentLogin?: AgentLoginService | null;
  /** The strict runtime gate; false refuses interactive login before spawn. */
  loginFilesEnabled?: boolean;
};

export const USER_SETTINGS_ROUTE = '/api/user/settings';
export const USER_SECRETS_ROUTE = '/api/user/secrets';
export const USER_KEYS_ROUTE = '/api/user/keys';
/** F15: `PUT|DELETE /api/user/credential-files/:agent/:fileKey` (odc_ passthrough). */
export const USER_CREDENTIAL_FILES_ROUTE = '/api/user/credential-files';

const SECRET_BODY_LIMIT = '16kb';
/** F15 G6: 64 KiB plaintext + JSON envelope. */
const LOGIN_FILE_BODY_LIMIT = '96kb';
const LOGIN_FILE_BODY_LIMIT_BYTES = 96 * 1024;

type HubMode = 'multi-user' | 'local';

export type MappedHubFailure = { status: number; code: ApiErrorCode; message: string; details: HubErrorDetails };

const HUB_VALIDATION_CODES = new Set([
  'invalid_revision',
  'invalid_settings',
  'settings_contains_secret',
  'invalid_secret_name',
  'invalid_secret_value',
  'invalid_json',
  // F14b B13: `GITLAB_ACCESS_TOKEN` is a lease pseudo-name, never a stored secret.
  'reserved_secret_name',
]);

function hubBody(result: HubHttpResult): Record<string, unknown> | null {
  if (result.status === 0) return null;
  const body = (result as { body: unknown }).body;
  return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
}

/** Spec §2.4, complete. Pure. `hubError` is the hub's own code; the body is never echoed. */
export function mapHubFailure(result: HubHttpResult, mode: HubMode): MappedHubFailure {
  const body = hubBody(result);
  const hubError = typeof body?.error === 'string' ? body.error : undefined;
  const base: HubErrorDetails = { hubStatus: result.status, ...(hubError ? { hubError } : {}) };
  if (isHubUnavailable(result)) {
    return { status: 503, code: 'HUB_UNAVAILABLE', message: 'hub unavailable', details: { ...base, retryable: true } };
  }
  if (result.status === 401) {
    return mode === 'multi-user'
      ? { status: 401, code: 'PRINCIPAL_REQUIRED', message: 'the hub rejected this credential; sign in again', details: base }
      : { status: 401, code: 'HUB_LOGIN_REQUIRED', message: 'the hub rejected this native credential; run od auth login', details: base };
  }
  if (result.status === 403) {
    return { status: 403, code: 'FORBIDDEN', message: 'the hub refused this key for account management', details: base };
  }
  if (result.status === 400 && hubError && HUB_VALIDATION_CODES.has(hubError)) {
    const path = typeof body?.path === 'string' ? body.path : undefined;
    return { status: 400, code: 'VALIDATION_FAILED', message: `hub rejected the request: ${hubError}`, details: { ...base, ...(path !== undefined ? { path } : {}) } };
  }
  if (result.status === 409) {
    const revision = typeof body?.revision === 'number' && Number.isSafeInteger(body.revision) ? body.revision : undefined;
    return { status: 409, code: 'CONFLICT', message: 'settings changed concurrently; re-read and retry', details: { ...base, ...(revision !== undefined ? { revision } : {}) } };
  }
  if (result.status === 404) {
    return { status: 404, code: 'NOT_FOUND', message: 'not found at the hub', details: base };
  }
  if (result.status === 413) {
    return { status: 413, code: 'PAYLOAD_TOO_LARGE', message: 'the hub refused the payload size', details: base };
  }
  if (result.status === 429) {
    // F15 G6 budgets (M11): a quota denial is not an outage; carry Retry-After through.
    const retryAfterSec = typeof body?.retryAfterSec === 'number' && Number.isFinite(body.retryAfterSec) && body.retryAfterSec > 0 ? Math.ceil(body.retryAfterSec) : undefined;
    return { status: 429, code: 'RATE_LIMITED', message: 'the hub rate-limited this request; retry later', details: { ...base, retryable: true, ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) } };
  }
  return { status: 503, code: 'HUB_UNAVAILABLE', message: `unexpected hub answer (${result.status})`, details: { ...base, retryable: false } };
}

function noStore(res: Response): void {
  res.setHeader('Cache-Control', 'no-store');
}

function is2xx(result: HubHttpResult): boolean {
  return result.status >= 200 && result.status < 300;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function pickKey(raw: unknown): UserKeySummary | null {
  if (!isPlainObject(raw) || typeof raw.id !== 'string') return null;
  return {
    id: raw.id,
    kind: raw.kind === 'runtime' ? 'runtime' : 'control',
    deviceLabel: typeof raw.deviceLabel === 'string' ? raw.deviceLabel : null,
    createdAt: str(raw.createdAt),
    lastSeenAt: typeof raw.lastSeenAt === 'string' ? raw.lastSeenAt : null,
    expiresAt: typeof raw.expiresAt === 'string' ? raw.expiresAt : null,
    current: raw.current === true,
  };
}

function pickKeys(body: Record<string, unknown> | null): UserKeySummary[] {
  const raw = Array.isArray(body?.keys) ? body.keys : [];
  return raw.map(pickKey).filter((k): k is UserKeySummary => k !== null);
}

export function registerUserSettingsRoutes(app: Express, deps: RegisterUserSettingsRoutesDeps): void {
  const mode: HubMode = deps.multiUser ? 'multi-user' : 'local';

  const fail = (res: Response, mapped: MappedHubFailure) =>
    sendApiError(res, mapped.status, mapped.code, mapped.message, { details: { ...mapped.details }, ...(mapped.details.retryable ? { retryable: true } : {}) });

  /**
   * Runs `fn(target)` against the request's hub target and forwards its
   * result: local-mode mutations need same-origin; `hubTargetFor` decides the
   * key; a hub 401 kills the credential (I7) before the mapped error goes out.
   * Returns the 2xx result for the route to pick from, or null when a
   * response has already been sent.
   */
  async function withHubTarget(
    req: Request,
    res: Response,
    fn: (target: HubTarget) => Promise<HubHttpResult>,
  ): Promise<{ result: HubHttpResult; target: HubTarget; principal: HubTargetOutcome & { ok: true } } | null> {
    noStore(res);
    if (!deps.multiUser && req.method !== 'GET' && !deps.isLocalSameOrigin(req)) {
      res.status(403).json({ error: 'cross-origin request rejected' });
      return null;
    }
    const outcome = deps.hubTargetFor(req);
    if (!outcome.ok) {
      sendApiError(res, outcome.status, outcome.code, outcome.message);
      return null;
    }
    const result = await fn(outcome.target);
    if (result.status === 401) {
      outcome.target.onUnauthorized();
      // The hub no longer honours this session's key: the row was just revoked
      // by onUnauthorized, so the browser must not keep presenting the cookie.
      if (outcome.principal.via === 'cookie') deps.clearSessionCookie(res);
      fail(res, mapHubFailure(result, mode));
      return null;
    }
    if (isHubUnavailable(result) || !is2xx(result)) {
      fail(res, mapHubFailure(result, mode));
      return null;
    }
    return { result, target: outcome.target, principal: outcome };
  }

  app.get(USER_SETTINGS_ROUTE, async (req, res) => {
    const ok = await withHubTarget(req, res, (t) => t.hub.settings(t.controlKey, 5_000));
    if (!ok) return;
    res.json(hubBody(ok.result) ?? {});
  });

  app.put(USER_SETTINGS_ROUTE, async (req, res) => {
    noStore(res);
    const body: unknown = req.body;
    if (!isPlainObject(body) || !isPlainObject(body.settings) || !isNonNegativeSafeInteger(body.revision)) {
      return sendApiError(res, 400, 'VALIDATION_FAILED', 'body must be {settings: object, revision: non-negative integer}');
    }
    const settings = body.settings;
    const revision = body.revision;
    const ok = await withHubTarget(req, res, (t) => t.hub.settingsPut(t.controlKey, { settings, revision }));
    if (!ok) return;
    const hub = hubBody(ok.result);
    deps.invalidateCredentials(ok.target.hubUserId);
    res.json({ revision: typeof hub?.revision === 'number' ? hub.revision : revision + 1, updatedAt: str(hub?.updatedAt) });
  });

  app.get(USER_SECRETS_ROUTE, async (req, res) => {
    const ok = await withHubTarget(req, res, (t) => t.hub.settings(t.controlKey, 5_000));
    if (!ok) return;
    const hub = hubBody(ok.result);
    res.json({ secrets: Array.isArray(hub?.secrets) ? hub.secrets : [], catalog: isPlainObject(hub?.catalog) ? hub.catalog : { fixed: [], prefixes: [], idPattern: '' } });
  });

  // Route-level limit: a secret value is at most 4096 UTF-16 units, so 16 KiB
  // is generous. The body-parser 413 becomes PAYLOAD_TOO_LARGE below. The
  // global parser has already run; re-running it on a parsed body is a no-op,
  // so the limit applies only to bodies the route reads itself. Our own size
  // check on the raw content-length covers the already-parsed case.
  const secretJson = express.json({ limit: SECRET_BODY_LIMIT });
  const secretBodyGate = (req: Request, res: Response, next: () => void) => {
    noStore(res);
    const declared = Number(req.headers['content-length'] ?? 0);
    if (Number.isFinite(declared) && declared > 16 * 1024) {
      return sendApiError(res, 413, 'PAYLOAD_TOO_LARGE', `secret body exceeds ${SECRET_BODY_LIMIT}`);
    }
    secretJson(req, res, (err?: unknown) => {
      if (err) {
        const status = (err as { status?: number }).status ?? 400;
        if (status === 413) return sendApiError(res, 413, 'PAYLOAD_TOO_LARGE', `secret body exceeds ${SECRET_BODY_LIMIT}`);
        return sendApiError(res, 400, 'VALIDATION_FAILED', 'body must be JSON {value: string}');
      }
      next();
    });
  };

  app.put(`${USER_SECRETS_ROUTE}/:name`, secretBodyGate, async (req, res) => {
    const body: unknown = req.body;
    const value = isPlainObject(body) ? body.value : undefined;
    if (!isUserSecretValue(value)) {
      return sendApiError(res, 400, 'VALIDATION_FAILED', 'value must be a string of 1–4096 characters without control characters', {
        details: { hubError: 'invalid_secret_value' },
      });
    }
    const name = String(req.params.name);
    const ok = await withHubTarget(req, res, (t) => t.hub.secretPut(t.controlKey, name, value));
    if (!ok) return;
    const hub = hubBody(ok.result);
    deps.invalidateCredentials(ok.target.hubUserId);
    res.json({
      name: typeof hub?.name === 'string' ? hub.name : name,
      tail: str(hub?.tail),
      createdAt: str(hub?.createdAt),
      updatedAt: str(hub?.updatedAt),
      created: hub?.created === true,
    });
  });

  app.delete(`${USER_SECRETS_ROUTE}/:name`, async (req, res) => {
    const name = String(req.params.name);
    const ok = await withHubTarget(req, res, (t) => t.hub.secretDelete(t.controlKey, name));
    if (!ok) return;
    deps.invalidateCredentials(ok.target.hubUserId);
    res.status(204).end();
  });

  // ---- F15 user login files ----------------------------------------------------------------
  // L4: the pair must be in the fixed table BEFORE any hub hop; the daemon
  // pre-checks size + JSON-ness (I3-style value grammar) and forwards the user's
  // own odc_ key verbatim. Bytes are forwarded and never retained or logged.
  const loginFileJson = express.json({ limit: LOGIN_FILE_BODY_LIMIT });
  const loginFileBodyGate = (req: Request, res: Response, next: () => void) => {
    noStore(res);
    const declared = Number(req.headers['content-length'] ?? 0);
    if (Number.isFinite(declared) && declared > LOGIN_FILE_BODY_LIMIT_BYTES) {
      return sendApiError(res, 413, 'PAYLOAD_TOO_LARGE', `login file body exceeds ${LOGIN_FILE_BODY_LIMIT}`);
    }
    loginFileJson(req, res, (err?: unknown) => {
      if (err) {
        const status = (err as { status?: number }).status ?? 400;
        if (status === 413) return sendApiError(res, 413, 'PAYLOAD_TOO_LARGE', `login file body exceeds ${LOGIN_FILE_BODY_LIMIT}`);
        return sendApiError(res, 400, 'VALIDATION_FAILED', 'body must be JSON {value: string}');
      }
      next();
    });
  };

  app.put(`${USER_CREDENTIAL_FILES_ROUTE}/:agent/:fileKey`, loginFileBodyGate, async (req, res) => {
    const spec = lookupHubCredentialFile(String(req.params.agent), String(req.params.fileKey));
    if (!spec) {
      return sendApiError(res, 400, 'VALIDATION_FAILED', 'unknown agent login file', { details: { hubError: 'unknown_login_file' } });
    }
    const body: unknown = req.body;
    const value = isPlainObject(body) ? body.value : undefined;
    if (typeof value !== 'string' || value.length === 0) {
      return sendApiError(res, 400, 'VALIDATION_FAILED', 'value must be the JSON text of the login file', { details: { hubError: 'invalid_credential_file_value' } });
    }
    if (Buffer.byteLength(value, 'utf8') > LOGIN_FILE_MAX_BYTES) {
      return sendApiError(res, 400, 'VALIDATION_FAILED', `login file exceeds ${LOGIN_FILE_MAX_BYTES} bytes`, { details: { hubError: 'login_file_too_large' } });
    }
    try {
      JSON.parse(value);
    } catch {
      return sendApiError(res, 400, 'VALIDATION_FAILED', 'login file is not valid JSON', { details: { hubError: 'login_file_not_json' } });
    }
    const method = isPlainObject(body) && typeof body.method === 'string' ? body.method : spec.method;
    if (method !== spec.method) {
      return sendApiError(res, 400, 'VALIDATION_FAILED', 'method does not match the login file', { details: { hubError: 'invalid_credential_file_method' } });
    }
    const ok = await withHubTarget(req, res, (t) => t.hub.credentialFilePut(t.controlKey, spec.agent, spec.fileKey, { value, method }));
    if (!ok) return;
    const hub = hubBody(ok.result);
    deps.invalidateCredentials(ok.target.hubUserId, spec.agent);
    res.json({
      agent: spec.agent,
      fileKey: spec.fileKey,
      method: spec.method,
      bytes: typeof hub?.bytes === 'number' ? hub.bytes : Buffer.byteLength(value, 'utf8'),
      fingerprintTail: str(hub?.fingerprintTail),
      revision: typeof hub?.revision === 'number' ? hub.revision : 0,
      updatedAt: str(hub?.updatedAt),
      updatedBy: hub?.updatedBy === 'run' ? 'run' : 'control',
      disabledReason: typeof hub?.disabledReason === 'string' ? hub.disabledReason : null,
      created: hub?.created === true,
    });
  });

  app.delete(`${USER_CREDENTIAL_FILES_ROUTE}/:agent/:fileKey`, async (req, res) => {
    noStore(res);
    const spec = lookupHubCredentialFile(String(req.params.agent), String(req.params.fileKey));
    if (!spec) {
      return sendApiError(res, 400, 'VALIDATION_FAILED', 'unknown agent login file', { details: { hubError: 'unknown_login_file' } });
    }
    const ok = await withHubTarget(req, res, (t) => t.hub.credentialFileDelete(t.controlKey, spec.agent, spec.fileKey));
    if (!ok) return;
    deps.invalidateCredentials(ok.target.hubUserId, spec.agent);
    res.status(204).end();
  });

  app.get(USER_KEYS_ROUTE, async (req, res) => {
    const ok = await withHubTarget(req, res, (t) => t.hub.keys(t.controlKey));
    if (!ok) return;
    res.json({ keys: pickKeys(hubBody(ok.result)) });
  });

  app.delete(`${USER_KEYS_ROUTE}/:id`, async (req, res) => {
    const id = String(req.params.id);
    let current = false;
    const ok = await withHubTarget(req, res, async (t) => {
      const list = await t.hub.keys(t.controlKey);
      if (!is2xx(list)) return list;
      current = pickKeys(hubBody(list)).find((k) => k.id === id)?.current === true;
      return t.hub.keyDelete(t.controlKey, id);
    });
    if (!ok) return;
    if (current) {
      ok.target.onSelfRevoked();
      if (ok.principal.principal.via === 'cookie') deps.clearSessionCookie(res);
    }
    res.json({ ok: true, id, current });
  });

  // ---- Interactive agent login -------------------------------------------------------------
  // The session acts as the request principal; its login file lands on the hub
  // through that principal's own control key when the CLI exits.
  const loginTarget = (req: Request, res: Response): HubTarget | null => {
    noStore(res);
    if (!deps.multiUser || !deps.agentLogin) {
      sendApiError(res, 404, 'NOT_AVAILABLE_IN_LOCAL_MODE', 'interactive agent login is available on a multi-user daemon only');
      return null;
    }
    const outcome = deps.hubTargetFor(req);
    if (!outcome.ok) {
      sendApiError(res, outcome.status, outcome.code, outcome.message);
      return null;
    }
    if (deps.loginFilesEnabled === false) {
      sendApiError(res, 424, 'LOGIN_DISABLED', 'agent login files are disabled on this daemon');
      return null;
    }
    return outcome.target;
  };
  const loginAgent = (req: Request, res: Response) => {
    const agent = String(req.params.agent);
    if (!isAgentLoginAgent(agent)) {
      sendApiError(res, 400, 'VALIDATION_FAILED', 'interactive login supports codex, claude and cursor-agent');
      return null;
    }
    return agent;
  };

  app.post(`${USER_AGENT_LOGINS_PATH}/:agent`, express.json({ limit: '1kb' }), async (req, res) => {
    const target = loginTarget(req, res);
    if (!target) return;
    const agent = loginAgent(req, res);
    if (!agent) return;
    try {
      res.json(await deps.agentLogin!.start(target, agent, isPlainObject(req.body) ? req.body : null));
    } catch (err) {
      if (err instanceof AgentLoginError) return sendApiError(res, err.status, err.code, err.message);
      return sendApiError(res, 500, 'INTERNAL_ERROR', 'the login could not start');
    }
  });

  app.get(`${USER_AGENT_LOGINS_PATH}/:agent`, (req, res) => {
    const target = loginTarget(req, res);
    if (!target) return;
    const agent = loginAgent(req, res);
    if (!agent) return;
    const view = deps.agentLogin!.get(target.hubUserId, agent);
    if (!view) return sendApiError(res, 404, 'NOT_FOUND', 'no login session');
    res.json(view);
  });

  app.delete(`${USER_AGENT_LOGINS_PATH}/:agent`, async (req, res) => {
    const target = loginTarget(req, res);
    if (!target) return;
    const agent = loginAgent(req, res);
    if (!agent) return;
    const view = await deps.agentLogin!.cancel(target.hubUserId, agent);
    if (!view) return sendApiError(res, 404, 'NOT_FOUND', 'no login session');
    res.json(view);
  });

  app.post(`${USER_AGENT_LOGINS_PATH}/:agent/input`, express.json({ limit: '8kb' }), (req, res) => {
    const target = loginTarget(req, res);
    if (!target) return;
    const agent = loginAgent(req, res);
    if (!agent) return;
    const data = isPlainObject(req.body) ? req.body.data : undefined;
    if (typeof data !== 'string' || data.length === 0 || data.length > 4096) {
      return sendApiError(res, 400, 'VALIDATION_FAILED', 'data must be a non-empty string');
    }
    if (!deps.agentLogin!.input(target.hubUserId, agent, data)) return sendApiError(res, 409, 'CONFLICT', 'the login is not accepting input');
    res.status(204).end();
  });

  app.get(`${USER_AGENT_LOGINS_PATH}/:agent/stream`, (req, res) => {
    const target = loginTarget(req, res);
    if (!target) return;
    const agent = loginAgent(req, res);
    if (!agent) return;
    const afterRaw = Number(req.headers['last-event-id'] ?? req.query.after ?? 0);
    const after = Number.isSafeInteger(afterRaw) && afterRaw > 0 ? afterRaw : 0;
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-store, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    const write = (chunk: string) => { if (!res.destroyed && !res.writableEnded) res.write(chunk); };
    let unsubscribe: (() => void) | null = null;
    const heartbeat = setInterval(() => write(': keepalive\n\n'), 15_000);
    heartbeat.unref?.();
    const close = () => {
      clearInterval(heartbeat);
      unsubscribe?.();
      if (!res.writableEnded) res.end();
    };
    unsubscribe = deps.agentLogin!.subscribe(target.hubUserId, agent, after, (event) => {
      if (event.kind === 'data') write(`id: ${event.id}\nevent: data\ndata: ${JSON.stringify({ data: event.data })}\n\n`);
      else {
        write(`event: status\ndata: ${JSON.stringify(event.view)}\n\n`);
        if (event.view.status !== 'running' && event.view.status !== 'saving') setImmediate(close);
      }
    });
    if (!unsubscribe) {
      write(`event: status\ndata: ${JSON.stringify(null)}\n\n`);
      return close();
    }
    res.on('close', close);
  });
}
