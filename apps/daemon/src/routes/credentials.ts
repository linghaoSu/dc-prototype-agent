/**
 * `/api/credentials*`, `/api/credential-bindings*`, `/api/credential-route` —
 * P1 credential scopes over the hub (`specs/current/credential-scopes.md`).
 *
 *   GET    /api/credentials                 hub GET  /me/credentials (metadata only)
 *   POST   /api/credentials                 hub POST /me/credentials {…, secret}
 *   PATCH  /api/credentials/:id             hub PATCH (name / status / agents / settings / secret)
 *   DELETE /api/credentials/:id             hub DELETE (bindings go with it)
 *   POST   /api/credentials/:id/verify      native: connection probe; copilot/custom: ProviderRuntime.verify
 *   GET    /api/credentials/:id/audit       hub audit rows of one credential
 *   GET    /api/credential-bindings?scope=  bindings at one scope (+ canBind)
 *   PUT    /api/credential-bindings         bind one of the caller's credentials
 *   DELETE /api/credential-bindings/:id     unbind (creator, Maintainer+ or admin)
 *   GET    /api/credential-route?projectId=&agent=   the route a run would take now
 *
 * Same principal rule as `/api/user/credential-files` (`hubTargetFor`): the
 * caller's own odc_ key; local-mode mutations need same-origin. A secret is
 * forwarded once on create / rotate and never retained, logged or echoed —
 * every response is an explicit field pick through `parseCredentialSummary`.
 * The hub is the authority for ownership, roles and routing; this layer adds
 * the daemon-only facts (project → workspace, GitLab project access,
 * `OD_ADMIN_USERS`, runner ⇄ env-name fit) before forwarding.
 */
import express, { type Express, type Request, type Response } from 'express';
import {
  AUTH_CAPABILITIES_PATH,
  CREDENTIAL_BINDINGS_PATH,
  CREDENTIAL_OWNER_SWEEP_PATH,
  CREDENTIAL_ROUTE_PATH,
  CREDENTIALS_PATH,
  formatCredentialScope,
  isCredentialKind,
  isCredentialRunner,
  parseCredentialScope,
  type AuthCapabilitiesResponse,
  type CredentialAuditEntry,
  type CredentialBindingView,
  type CredentialOwnerSweepResponse,
  type CredentialRouteResponse,
  type CredentialScopesMode,
  type CredentialSummary,
  type ParsedCredentialScope,
  type ProviderRuntime,
  providerKindOf,
} from '@open-design/contracts';

import { sendApiError } from '../http/api-errors.js';
import { isHubUnavailable, type HubCredentialsApi, type HubHttpResult } from '../auth/hub-client.js';
import type { RunActor } from '../auth/principal.js';
import type { HubTarget, HubTargetOutcome } from '../auth/hub-target.js';
import { credentialFitsRunner, envNameForRunner, kindFitsRunner } from '../services/credentials/agents.js';
import { effectiveMapping } from '../services/providers/model-mapping.js';
import { ProviderRuntimeUnavailableError } from '../services/credentials/provider-runtime.js';
import { parseCredentialOwner, parseCredentialSummary, parseRouteBody } from '../services/credentials/router.js';
import type { CredentialSecretVault } from '../services/credentials/secret-vault.js';
import { mapHubFailure } from './user-settings.js';

export type CredentialProjectScope =
  | { ok: true; workspaceId: string; gitlabAccessLevel: number | null }
  | { ok: false; status: number; code: 'NOT_FOUND' | 'VALIDATION_FAILED' | 'FORBIDDEN' | 'HUB_UNAVAILABLE'; message: string };

export interface RegisterCredentialRoutesDeps {
  multiUser: boolean;
  hubTargetFor: (req: Request) => HubTargetOutcome;
  isLocalSameOrigin: (req: Request) => boolean;
  clearSessionCookie: (res: Response) => void;
  mode: CredentialScopesMode;
  /** The run actor of the request (odr_ key holder); null outside multi-user. */
  actorForRequest: (req: Request) => RunActor | null;
  /** `OD_ADMIN_USERS`. */
  isAdminUser: (hubUserId: string) => boolean;
  /**
   * Project → governing workspace, plus the requester's GitLab access level
   * on a GitLab-backed project (null for a project that has no repository).
   */
  projectScope: (req: Request, hubUserId: string, projectId: string) => Promise<CredentialProjectScope>;
  /** Native credential probe: resolve the explicit credential and run the agent connection test. */
  verifyNative: (actor: RunActor, credential: CredentialSummary, agent: string) => Promise<{ ok: boolean; error?: string }>;
  providerRuntime: () => ProviderRuntime;
  vault: CredentialSecretVault;
  daemonInstanceId: string;
  /**
   * A credential was disabled or deleted, or a binding removed: re-check the
   * live runs routed through it (the hub decides; revoked runs are stopped).
   * Called only after the hub accepted the change; never awaited.
   */
  onCredentialRevoked?: (match: { credentialId: string } | { bindingId: string }) => void;
}

const BODY_LIMIT = '96kb';
const DEVELOPER = 30;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function body(result: HubHttpResult): Record<string, unknown> | null {
  if (result.status === 0) return null;
  const raw = (result as { body: unknown }).body;
  return isRecord(raw) ? raw : null;
}

function pickBinding(raw: unknown): CredentialBindingView | null {
  if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.credentialId !== 'string' || typeof raw.scope !== 'string' || typeof raw.runner !== 'string') return null;
  const credential = isRecord(raw.credential) ? parseCredentialSummary({ ...raw.credential, verification: {}, settings: {} }) : null;
  const mapping = isRecord(raw.modelMapping) ? Object.fromEntries(Object.entries(raw.modelMapping).filter((e): e is [string, string] => typeof e[1] === 'string')) : null;
  return {
    id: raw.id,
    scope: raw.scope,
    workspaceId: typeof raw.workspaceId === 'string' ? raw.workspaceId : null,
    runner: raw.runner,
    credentialId: raw.credentialId,
    order: typeof raw.order === 'number' ? raw.order : 0,
    createdBy: typeof raw.createdBy === 'string' ? raw.createdBy : '',
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : '',
    modelMapping: mapping,
    credential: credential
      ? { id: credential.id, name: credential.name, kind: credential.kind, ownerHubUserId: credential.ownerHubUserId, status: credential.status, origin: credential.origin, tail: credential.tail }
      : null,
    owner: parseCredentialOwner(raw.owner),
    canUnbind: raw.canUnbind === true,
  };
}

function pickAudit(raw: unknown, credentialId: string): CredentialAuditEntry | null {
  if (!isRecord(raw) || typeof raw.id !== 'number' || typeof raw.action !== 'string') return null;
  const details = isRecord(raw.details) ? raw.details : {};
  const str = (value: unknown): string | null => (typeof value === 'string' ? value : null);
  return {
    id: raw.id,
    at: str(raw.at) ?? '',
    action: raw.action,
    credentialId,
    actorHubUserId: str(raw.actorUserId),
    ownerHubUserId: str(details.ownerUserId),
    bindingId: str(details.bindingId),
    scope: str(details.scope),
    runner: str(details.runner),
    runId: str(details.runId),
    reason: str(details.reason),
  };
}

/**
 * The mapping a provider-routed run injects, computed exactly as the provider
 * runtime does at launch (`effectiveMapping`); null for native routes and for
 * a mapping the launch would refuse.
 */
function effectiveRouteMapping(route: CredentialRouteResponse['route'], agent: string): Record<string, string> | null {
  if (!route.ok || (agent !== 'codex' && agent !== 'claude')) return null;
  const kind = providerKindOf(route.credential.kind);
  if (kind === 'native') return null;
  try {
    return effectiveMapping(agent, kind, route.modelMapping ?? undefined);
  } catch {
    return null;
  }
}

export function registerCredentialRoutes(app: Express, deps: RegisterCredentialRoutesDeps): void {
  const mode = deps.multiUser ? 'multi-user' : 'local';
  const json = express.json({ limit: BODY_LIMIT });

  const noStore = (res: Response) => res.setHeader('Cache-Control', 'no-store');

  /** Principal + hub target (same rule as `/api/user/*`); null when a response went out. */
  function target(req: Request, res: Response): { target: HubTarget; api: HubCredentialsApi; via: HubTargetOutcome & { ok: true } } | null {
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
    if (!outcome.target.hub.credentials) {
      sendApiError(res, 404, 'NOT_FOUND', 'the hub does not support credential scopes');
      return null;
    }
    return { target: outcome.target, api: outcome.target.hub.credentials, via: outcome };
  }

  /** Forward a hub failure (401 also kills the credential that produced it). Returns true when `result` is 2xx. */
  function okOrFail(res: Response, t: { target: HubTarget; via: HubTargetOutcome & { ok: true } }, result: HubHttpResult): boolean {
    if (result.status >= 200 && result.status < 300) return true;
    if (result.status === 401) {
      t.target.onUnauthorized();
      if (t.via.principal.via === 'cookie') deps.clearSessionCookie(res);
    }
    const mapped = mapHubFailure(result, mode);
    const hubError = typeof body(result)?.error === 'string' ? (body(result)!.error as string) : undefined;
    // Hub validation codes beyond the user-settings set still carry their code.
    if (result.status === 400 && mapped.code === 'HUB_UNAVAILABLE') {
      sendApiError(res, 400, 'VALIDATION_FAILED', `hub rejected the request: ${hubError ?? 'invalid'}`, { details: { hubStatus: 400, ...(hubError ? { hubError } : {}) } });
      return false;
    }
    if (result.status === 409 && hubError) {
      sendApiError(res, 409, 'CONFLICT', `hub refused: ${hubError}`, { details: { hubStatus: 409, hubError } });
      return false;
    }
    sendApiError(res, mapped.status, mapped.code, mapped.status === 403 && hubError ? `hub refused: ${hubError}` : mapped.message, {
      details: { ...mapped.details },
      ...(mapped.details.retryable ? { retryable: true } : {}),
    });
    return false;
  }

  async function ownCredential(api: HubCredentialsApi, key: string, id: string): Promise<CredentialSummary | null | 'unavailable'> {
    const listed = await api.list(key, 5_000);
    if (listed.status !== 200) return 'unavailable';
    const raw = Array.isArray(body(listed)?.credentials) ? (body(listed)!.credentials as unknown[]) : [];
    for (const entry of raw) {
      const summary = parseCredentialSummary(entry);
      if (summary?.id === id) return summary;
    }
    return null;
  }

  /** Resolve the governing workspace of a scope; writes the error itself. */
  async function scopeContext(req: Request, res: Response, hubUserId: string, scope: ParsedCredentialScope, forBind: boolean): Promise<{ workspaceId: string | null } | null> {
    if (scope.kind === 'system') {
      if (forBind && !deps.isAdminUser(hubUserId)) {
        sendApiError(res, 403, 'FORBIDDEN', 'system bindings need an OD_ADMIN_USERS administrator');
        return null;
      }
      return { workspaceId: null };
    }
    if (scope.kind === 'workspace') return { workspaceId: scope.ref };
    const project = await deps.projectScope(req, hubUserId, scope.ref);
    if (!project.ok) {
      sendApiError(res, project.status, project.code, project.message);
      return null;
    }
    if (forBind && project.gitlabAccessLevel !== null && project.gitlabAccessLevel < DEVELOPER) {
      sendApiError(res, 403, 'FORBIDDEN', 'binding a credential to this project needs GitLab Developer access or higher');
      return null;
    }
    return { workspaceId: project.workspaceId };
  }

  // ---- credentials ---------------------------------------------------------------------------

  app.get(CREDENTIALS_PATH, async (req, res) => {
    const t = target(req, res);
    if (!t) return;
    const result = await t.api.list(t.target.controlKey, 5_000);
    if (!okOrFail(res, t, result)) return;
    const raw = Array.isArray(body(result)?.credentials) ? (body(result)!.credentials as unknown[]) : [];
    res.json({ credentials: raw.map(parseCredentialSummary).filter((c): c is CredentialSummary => c !== null) });
  });

  app.post(CREDENTIALS_PATH, json, async (req, res) => {
    const t = target(req, res);
    if (!t) return;
    const input = isRecord(req.body) ? req.body : {};
    if (!isCredentialKind(input.kind)) return sendApiError(res, 400, 'VALIDATION_FAILED', 'kind must be native-api-key, native-login-json, copilot or custom-provider');
    if (typeof input.secret !== 'string' || input.secret.length === 0) return sendApiError(res, 400, 'VALIDATION_FAILED', 'secret is required');
    const agents = Array.isArray(input.agents) ? input.agents.filter((a): a is string => typeof a === 'string') : [];
    if (input.kind === 'native-api-key' || input.kind === 'native-login-json') {
      if (agents.length === 0) return sendApiError(res, 400, 'VALIDATION_FAILED', 'agents is required for a native credential');
      const bad = agents.find((agent) => !isCredentialRunner(agent) || !kindFitsRunner(input.kind as never, agent));
      if (bad) return sendApiError(res, 400, 'VALIDATION_FAILED', `${String(input.kind)} cannot drive ${bad}`);
    }
    let envName: string | null = null;
    if (input.kind === 'native-api-key') {
      const requested = typeof input.envName === 'string' && input.envName ? input.envName : null;
      envName = requested ?? envNameForRunner(agents[0]!, null);
      const misfit = agents.find((agent) => envNameForRunner(agent, envName) === null);
      if (!envName || misfit) return sendApiError(res, 400, 'VALIDATION_FAILED', `env name ${envName ?? '-'} is not a credential of ${misfit ?? agents[0]}`);
    }
    const forwarded: Record<string, unknown> = {
      name: input.name,
      kind: input.kind,
      agents: input.kind === 'copilot' || input.kind === 'custom-provider' ? [] : agents,
      ...(envName ? { envName } : {}),
      ...(isRecord(input.settings) ? { settings: input.settings } : {}),
      secret: input.secret,
    };
    const result = await t.api.create(t.target.controlKey, forwarded);
    if (!okOrFail(res, t, result)) return;
    const summary = parseCredentialSummary(body(result));
    res.status(201).json(summary);
  });

  app.patch(`${CREDENTIALS_PATH}/:id`, json, async (req, res) => {
    const t = target(req, res);
    if (!t) return;
    const input = isRecord(req.body) ? req.body : {};
    const forwarded: Record<string, unknown> = {};
    for (const key of ['name', 'status', 'agents', 'settings', 'secret'] as const) if (input[key] !== undefined) forwarded[key] = input[key];
    if (Object.keys(forwarded).length === 0) return sendApiError(res, 400, 'VALIDATION_FAILED', 'nothing to update');
    const result = await t.api.update(t.target.controlKey, String(req.params.id), forwarded);
    if (!okOrFail(res, t, result)) return;
    if (forwarded.status === 'disabled') deps.onCredentialRevoked?.({ credentialId: String(req.params.id) });
    res.json(parseCredentialSummary(body(result)));
  });

  app.delete(`${CREDENTIALS_PATH}/:id`, async (req, res) => {
    const t = target(req, res);
    if (!t) return;
    const result = await t.api.remove(t.target.controlKey, String(req.params.id));
    if (!okOrFail(res, t, result)) return;
    deps.onCredentialRevoked?.({ credentialId: String(req.params.id) });
    res.status(204).end();
  });

  app.post(`${CREDENTIALS_PATH}/:id/verify`, json, async (req, res) => {
    const t = target(req, res);
    if (!t) return;
    const actor = deps.actorForRequest(req);
    if (!actor) return sendApiError(res, 404, 'NOT_AVAILABLE_IN_LOCAL_MODE', 'credential verification needs a signed-in user on a multi-user daemon');
    const id = String(req.params.id);
    const credential = await ownCredential(t.api, t.target.controlKey, id);
    if (credential === 'unavailable') return sendApiError(res, 503, 'HUB_UNAVAILABLE', 'hub unavailable', { retryable: true });
    if (!credential) return sendApiError(res, 404, 'NOT_FOUND', 'credential not found');
    let outcome: { ok: boolean; error?: string; models?: string[] };
    if (credential.kind === 'native-api-key' || credential.kind === 'native-login-json') {
      const requested = isRecord(req.body) && typeof req.body.agent === 'string' ? req.body.agent : null;
      const agent = requested ?? credential.agents[0] ?? null;
      if (!agent || !credentialFitsRunner(credential, agent)) return sendApiError(res, 400, 'VALIDATION_FAILED', 'pick an agent this credential can drive');
      outcome = await deps.verifyNative(actor, credential, agent);
    } else {
      const revealed = await t.api.reveal(actor.runtimeKey, id, { purpose: { kind: 'sync', daemonInstanceId: deps.daemonInstanceId, agentId: credential.kind } }, 5_000);
      if (!okOrFail(res, t, revealed)) return;
      const secret = isRecord(body(revealed)?.secret) ? (body(revealed)!.secret as Record<string, unknown>) : null;
      if (!secret || typeof secret.value !== 'string') return sendApiError(res, 409, 'CONFLICT', 'the credential could not be read');
      const secretRef = deps.vault.put({ credentialId: id, kind: credential.kind, settings: credential.settings, value: secret.value });
      try {
        const verdict = await deps.providerRuntime().verify({ id, kind: providerKindOf(credential.kind), secretRef });
        outcome = { ok: verdict.ok, ...(verdict.error ? { error: verdict.error } : {}), ...(verdict.models ? { models: verdict.models } : {}) };
      } catch (error) {
        if (error instanceof ProviderRuntimeUnavailableError) return sendApiError(res, 424, 'PROVIDER_RUNTIME_UNAVAILABLE', error.message);
        outcome = { ok: false, error: error instanceof Error ? error.message : 'verification failed' };
      } finally {
        deps.vault.drop(secretRef);
      }
    }
    const stored = await t.api.putVerification(t.target.controlKey, id, { ok: outcome.ok, error: outcome.error ?? null, ...(outcome.models ? { models: outcome.models } : {}) });
    if (!okOrFail(res, t, stored)) return;
    const verificationRaw = isRecord(body(stored)?.verification) ? (body(stored)!.verification as Record<string, unknown>) : {};
    res.json({
      credentialId: id,
      verification: parseCredentialSummary({ ...credential, verification: verificationRaw })!.verification,
      persisted: body(stored)?.persisted === true,
    });
  });

  app.get(`${CREDENTIALS_PATH}/:id/audit`, async (req, res) => {
    const t = target(req, res);
    if (!t) return;
    const id = String(req.params.id);
    const limit = Number(req.query.limit ?? 100);
    const result = await t.api.audit(t.target.controlKey, id, Number.isFinite(limit) ? Math.max(1, Math.min(200, limit)) : 100);
    if (!okOrFail(res, t, result)) return;
    const raw = Array.isArray(body(result)?.entries) ? (body(result)!.entries as unknown[]) : [];
    res.json({ credentialId: id, entries: raw.map((entry) => pickAudit(entry, id)).filter((e): e is CredentialAuditEntry => e !== null) });
  });

  // ---- bindings ------------------------------------------------------------------------------

  app.get(CREDENTIAL_BINDINGS_PATH, async (req, res) => {
    const t = target(req, res);
    if (!t) return;
    const scope = parseCredentialScope(req.query.scope);
    if (!scope) return sendApiError(res, 400, 'VALIDATION_FAILED', 'scope must be project:<id>, workspace:<id> or system');
    const ctx = await scopeContext(req, res, t.target.hubUserId, scope, false);
    if (!ctx) return;
    const result = await t.api.bindings(t.target.controlKey, formatCredentialScope(scope), scope.kind === 'project' ? ctx.workspaceId : null);
    if (!okOrFail(res, t, result)) return;
    const raw = Array.isArray(body(result)?.bindings) ? (body(result)!.bindings as unknown[]) : [];
    const hubCanBind = body(result)?.canBind === true;
    const canBind = hubCanBind && (scope.kind !== 'system' || deps.isAdminUser(t.target.hubUserId));
    res.json({ scope: formatCredentialScope(scope), bindings: raw.map(pickBinding).filter((b): b is CredentialBindingView => b !== null), canBind });
  });

  app.put(CREDENTIAL_BINDINGS_PATH, json, async (req, res) => {
    const t = target(req, res);
    if (!t) return;
    const input = isRecord(req.body) ? req.body : {};
    const scope = parseCredentialScope(input.scope);
    if (!scope) return sendApiError(res, 400, 'VALIDATION_FAILED', 'scope must be project:<id>, workspace:<id> or system');
    if (!isCredentialRunner(input.runner)) return sendApiError(res, 400, 'VALIDATION_FAILED', 'runner must be codex, claude or cursor-agent');
    if (typeof input.credentialId !== 'string' || !input.credentialId) return sendApiError(res, 400, 'VALIDATION_FAILED', 'credentialId is required');
    const ctx = await scopeContext(req, res, t.target.hubUserId, scope, true);
    if (!ctx) return;
    const credential = await ownCredential(t.api, t.target.controlKey, input.credentialId);
    if (credential === 'unavailable') return sendApiError(res, 503, 'HUB_UNAVAILABLE', 'hub unavailable', { retryable: true });
    if (!credential) return sendApiError(res, 404, 'NOT_FOUND', 'only your own credentials can be bound');
    if (!credentialFitsRunner(credential, input.runner)) return sendApiError(res, 400, 'VALIDATION_FAILED', `this credential cannot drive ${input.runner}`);
    const result = await t.api.bind(t.target.controlKey, {
      scope: formatCredentialScope(scope),
      workspaceId: ctx.workspaceId,
      runner: input.runner,
      credentialId: input.credentialId,
      ...(input.modelMapping !== undefined ? { modelMapping: input.modelMapping } : {}),
    });
    if (!okOrFail(res, t, result)) return;
    const binding = pickBinding(body(result)?.binding);
    // #89: every binding scope is above personal; a shared rotating login admits one live run at a time.
    const sharedLogin = credential.kind === 'native-login-json' && (input.runner === 'codex' || input.runner === 'claude');
    res.status(body(result)?.created === true ? 201 : 200).json({ binding, created: body(result)?.created === true, ...(sharedLogin ? { warning: 'shared_login_serialized' } : {}) });
  });

  app.delete(`${CREDENTIAL_BINDINGS_PATH}/:id`, async (req, res) => {
    const t = target(req, res);
    if (!t) return;
    const result = await t.api.unbind(t.target.controlKey, String(req.params.id));
    if (!okOrFail(res, t, result)) return;
    deps.onCredentialRevoked?.({ bindingId: String(req.params.id) });
    res.status(204).end();
  });

  // ---- owner sweep (administrators) -----------------------------------------------------------

  app.post(CREDENTIAL_OWNER_SWEEP_PATH, async (req, res) => {
    const t = target(req, res);
    if (!t) return;
    if (!deps.isAdminUser(t.target.hubUserId)) return sendApiError(res, 403, 'FORBIDDEN', 'the credential owner sweep needs an OD_ADMIN_USERS administrator');
    if (!t.api.ownerSweep) return sendApiError(res, 404, 'NOT_FOUND', 'the hub does not support the credential owner sweep');
    const result = await t.api.ownerSweep(t.target.controlKey);
    if (!okOrFail(res, t, result)) return;
    const raw = body(result) ?? {};
    const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
    const payload: CredentialOwnerSweepResponse = {
      ownersQueried: count(raw.ownersQueried),
      disabledBlocked: count(raw.disabledBlocked),
      disabledDeleted: count(raw.disabledDeleted),
      skippedOwners: count(raw.skippedOwners),
      disabledCredentialIds: Array.isArray(raw.disabledCredentialIds) ? raw.disabledCredentialIds.filter((id): id is string => typeof id === 'string') : [],
      durationMs: count(raw.durationMs),
    };
    // Disabled credentials stop their live runs here and now (the periodic re-check would get there later).
    for (const credentialId of payload.disabledCredentialIds) deps.onCredentialRevoked?.({ credentialId });
    res.json(payload);
  });

  // ---- administrator capabilities -------------------------------------------------------------

  /** `isSystemAdmin` = `OD_ADMIN_USERS` here AND the hub's own `HUB_ADMIN_USERS` answer about the caller. */
  app.get(AUTH_CAPABILITIES_PATH, async (req, res) => {
    noStore(res);
    const outcome = deps.hubTargetFor(req);
    if (!outcome.ok) return sendApiError(res, outcome.status, outcome.code, outcome.message);
    const { hub, controlKey, hubUserId } = outcome.target;
    const daemonAdmin = deps.isAdminUser(hubUserId);
    const me = await hub.me(controlKey);
    let hubAdmin: boolean | null = null;
    const answer = me.status === 200 ? body(me) : null;
    // Only an answer about the caller counts; anything else leaves the hub's verdict unknown.
    if (answer && isRecord(answer.user) && answer.user.id === hubUserId) hubAdmin = answer.admin === true;
    else if (me.status === 401) outcome.target.onUnauthorized();
    const payload: AuthCapabilitiesResponse = { isSystemAdmin: daemonAdmin && hubAdmin === true, daemonAdmin, hubAdmin };
    res.json(payload);
  });

  // ---- effective route -----------------------------------------------------------------------

  app.get(CREDENTIAL_ROUTE_PATH, async (req, res) => {
    const t = target(req, res);
    if (!t) return;
    const agent = typeof req.query.agent === 'string' ? req.query.agent : '';
    if (!isCredentialRunner(agent)) return sendApiError(res, 400, 'VALIDATION_FAILED', 'agent must be codex, claude or cursor-agent');
    const projectId = typeof req.query.projectId === 'string' && req.query.projectId ? req.query.projectId : null;
    let workspaceId = typeof req.query.workspaceId === 'string' && req.query.workspaceId ? req.query.workspaceId : null;
    if (projectId) {
      const project = await deps.projectScope(req, t.target.hubUserId, projectId);
      if (!project.ok) return sendApiError(res, project.status, project.code, project.message);
      workspaceId = project.workspaceId;
    }
    const explicit = typeof req.query.credentialId === 'string' && req.query.credentialId ? req.query.credentialId : null;
    const result = await t.api.route(t.target.controlKey, { projectId, workspaceId, runner: agent, ...(explicit ? { explicitCredentialId: explicit } : {}) }, 5_000);
    if (isHubUnavailable(result)) return sendApiError(res, 503, 'HUB_UNAVAILABLE', 'the credential route could not be confirmed; retry', { retryable: true });
    if (!okOrFail(res, t, result)) return;
    const route = parseRouteBody(body(result), agent).route;
    const response: CredentialRouteResponse = {
      effectiveModelMapping: effectiveRouteMapping(route, agent),
      projectId,
      workspaceId,
      agent,
      mode: deps.mode,
      route,
      fallback: deps.mode === 'off' || (!route.ok && route.reason === 'no_binding' && deps.mode === 'prefer') ? 'personal' : null,
    };
    res.json(response);
  });
}
