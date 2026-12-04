/**
 * Provider runtime HTTP surface (P2, wired to P1 credential scopes). The
 * `od provider …` CLI calls the same routes.
 *
 *   POST /api/providers/copilot/device/start           → device code for UI/CLI display
 *   POST /api/providers/copilot/device/poll  {flowId, name?}
 *        → pending | expired | denied | authorized: creates the caller's `kind:'copilot'` credential
 *   GET  /api/providers/:credentialId/models           → catalog of one of the caller's credentials
 *   GET  /api/providers/bindings/:bindingId/model-mapping
 *   PUT  /api/providers/bindings/:bindingId/model-mapping  {mapping, runner?}
 *        → the mapping stored on the P1 binding (`modelMapping`); creator or admin edits
 *   POST /api/providers/custom/test   {method, endpoint, apiKey} → catalog, nothing stored
 *   POST /api/providers/custom        {method, endpoint, apiKey, name?}
 *        → test + create the caller's `kind:'custom-provider'` credential
 *
 * Credential and binding access are injected (`server.ts` backs them with the
 * hub's credential scopes): long-lived provider secrets live only in the hub,
 * and the runtime reads them through short-lived vault refs.
 */
import type { Express, Request, Response } from 'express';
import {
  COPILOT_DEVICE_POLL_PATH,
  COPILOT_DEVICE_START_PATH,
  CopilotDevicePollRequestSchema,
  CUSTOM_PROVIDER_SAVE_PATH,
  CUSTOM_PROVIDER_TEST_PATH,
  CustomProviderInputSchema,
  CustomProviderSaveRequestSchema,
  type ApiErrorCode,
  type CopilotDevicePollResponse,
  type CredentialSummary,
  type CustomProviderSaveResponse,
  type CustomProviderTestResponse,
  type ProviderAgent,
  type ProviderKind,
} from '@open-design/contracts';

import { requestPrincipal } from '../auth/principal.js';
import type { CopilotDeviceFlows } from '../services/providers/copilot/device-flow.js';
import { normalizeCustomEndpoint } from '../services/providers/custom.js';
import { isProviderError, ProviderError } from '../services/providers/errors.js';
import { mappingResponse, parseMapping } from '../services/providers/model-mapping.js';
import type { ProviderCredentialRef, ProviderRuntimeService } from '../services/providers/runtime.js';
import type { SecretStore } from '../services/providers/secret-store.js';

/** Owner key: hubUserId, or null for the single-user machine owner. */
export type ProviderOwner = string | null;

/** A failure of the injected credential / binding access (hub refusal, hub down, …). */
export class ProviderAccessError extends Error {
  constructor(readonly status: number, readonly code: ApiErrorCode, message: string, readonly retryable = false) {
    super(message);
    this.name = 'ProviderAccessError';
  }
}

export interface ProviderCredentialAccess {
  /**
   * Lease one of the CALLER's provider credentials for `fn` (hub reveal → vault
   * ref → `fn` → drop). null = unknown, foreign, or not copilot/custom.
   */
  withCredential<T>(req: Request, credentialId: string, fn: (ref: ProviderCredentialRef) => Promise<T>): Promise<T | null>;
  /** Create a P1 credential owned by the caller. */
  create(req: Request, input: { kind: 'copilot' | 'custom-provider'; name: string; secret: string; settings: Record<string, unknown> }): Promise<CredentialSummary>;
}

export interface ProviderBindingView {
  runner: ProviderAgent;
  credentialId: string;
  kind: ProviderKind;
  modelMapping: Record<string, string> | null;
  canEdit: boolean;
}

export interface ProviderBindingAccess {
  /** null = unknown or not visible to the caller. */
  get(req: Request, bindingId: string): Promise<ProviderBindingView | null>;
  setMapping(req: Request, bindingId: string, mapping: Record<string, string>): Promise<void>;
}

export interface ProviderRouteDeps {
  providers: ProviderRuntimeService;
  deviceFlows: CopilotDeviceFlows;
  /** Where the device flow and custom save leave a fresh secret until it becomes a credential. */
  staging: SecretStore;
  credentials: ProviderCredentialAccess;
  bindings: ProviderBindingAccess;
  multiUser: boolean;
  sendApiError: (res: Response, status: number, code: ApiErrorCode, message: string, init?: { retryable?: boolean }) => unknown;
}

const BINDING_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/u;

export function registerProviderRoutes(app: Express, deps: ProviderRouteDeps): void {
  const owner = (req: Request, res: Response): ProviderOwner | undefined => {
    const principal = requestPrincipal(req);
    if (principal.kind === 'user') return principal.hubUserId;
    if (!deps.multiUser && principal.kind === 'local-implicit') return null;
    deps.sendApiError(res, 403, 'PRINCIPAL_REQUIRED', 'Sign in to manage provider credentials.');
    return undefined;
  };
  const fail = (res: Response, error: unknown) => {
    if (isProviderError(error)) {
      deps.sendApiError(res, error.status, error.code, error.message, { retryable: error.retryable });
      return;
    }
    if (error instanceof ProviderAccessError) {
      deps.sendApiError(res, error.status, error.code, error.message, { retryable: error.retryable });
      return;
    }
    deps.sendApiError(res, 500, 'INTERNAL_ERROR', 'Provider request failed.');
  };
  const route = (handler: (req: Request, res: Response, who: ProviderOwner) => Promise<void>) => async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const who = owner(req, res);
    if (who === undefined) return;
    try {
      await handler(req, res, who);
    } catch (error) {
      fail(res, error);
    }
  };

  /** Turn a staged secret into the caller's credential; the staged copy is deleted either way. */
  const adopt = async (req: Request, secretRef: string, input: { kind: 'copilot' | 'custom-provider'; name: string; settings: Record<string, unknown>; secret: (value: string) => string }) => {
    try {
      const staged = await deps.staging.get(secretRef);
      if (!staged) throw new ProviderError('PROVIDER_CREDENTIAL_UNUSABLE', 'The authorization was lost; start again.');
      return await deps.credentials.create(req, { kind: input.kind, name: input.name, settings: input.settings, secret: input.secret(staged.value) });
    } finally {
      await deps.staging.delete(secretRef).catch(() => undefined);
    }
  };

  app.post(COPILOT_DEVICE_START_PATH, route(async (_req, res, who) => {
    res.json(await deps.deviceFlows.start(who));
  }));

  app.post(COPILOT_DEVICE_POLL_PATH, route(async (req, res, who) => {
    const input = CopilotDevicePollRequestSchema.safeParse(req.body);
    if (!input.success) throw new ProviderError('BAD_REQUEST', 'Provide the flowId returned by device/start.');
    const outcome = await deps.deviceFlows.poll(who, input.data.flowId);
    if (outcome.status !== 'authorized') {
      res.json(outcome);
      return;
    }
    const credential = await adopt(req, outcome.secretRef, {
      kind: 'copilot',
      name: input.data.name ?? `GitHub Copilot${outcome.login ? ` (${outcome.login})` : ''}`,
      settings: outcome.login ? { login: outcome.login } : {},
      secret: (value) => value,
    });
    const body: CopilotDevicePollResponse = { status: 'authorized', credentialId: credential.id, credential, login: outcome.login, fingerprint: outcome.fingerprint };
    res.json(body);
  }));

  const customInput = (req: Request) => {
    const input = CustomProviderInputSchema.safeParse(req.body);
    if (!input.success) throw new ProviderError('BAD_REQUEST', `Invalid custom provider: ${input.error.issues[0]?.message ?? 'bad request'}`);
    return { ...input.data, endpoint: normalizeCustomEndpoint(input.data.endpoint) };
  };

  app.post(CUSTOM_PROVIDER_TEST_PATH, route(async (req, res) => {
    const input = customInput(req);
    try {
      const catalog = await deps.providers.testCustom(input);
      const body: CustomProviderTestResponse = { ok: true, endpoint: input.endpoint, method: input.method, models: catalog.models, error: null };
      res.json(body);
    } catch (error) {
      if (!isProviderError(error) || error.code === 'BAD_REQUEST') throw error;
      const body: CustomProviderTestResponse = { ok: false, endpoint: input.endpoint, method: input.method, models: [], error: error.message };
      res.json(body);
    }
  }));

  app.post(CUSTOM_PROVIDER_SAVE_PATH, route(async (req, res, who) => {
    const parsed = CustomProviderSaveRequestSchema.safeParse(req.body);
    if (!parsed.success) throw new ProviderError('BAD_REQUEST', `Invalid custom provider: ${parsed.error.issues[0]?.message ?? 'bad request'}`);
    const { name, ...rest } = parsed.data;
    const input = { ...rest, endpoint: normalizeCustomEndpoint(rest.endpoint) };
    const saved = await deps.providers.saveCustom(who, input);
    // The hub row keeps the key as its secret; method and endpoint are non-secret settings.
    const credential = await adopt(req, saved.secretRef, {
      kind: 'custom-provider',
      name: name ?? `${input.method} · ${new URL(input.endpoint).host}`,
      settings: { method: input.method, endpoint: input.endpoint },
      secret: () => input.apiKey,
    });
    const body: CustomProviderSaveResponse = { ok: true, endpoint: input.endpoint, method: input.method, models: saved.catalog.models, error: null, credentialId: credential.id, credential };
    res.status(201).json(body);
  }));

  app.get('/api/providers/:credentialId/models', route(async (req, res) => {
    const result = await deps.credentials.withCredential(req, String(req.params.credentialId), (credential) =>
      deps.providers.catalog(credential, { forceRefresh: req.query.refresh === '1' }));
    if (!result) throw new ProviderError('NOT_FOUND', 'Provider credential not found.');
    res.json(result);
  }));

  const mappingPath = '/api/providers/bindings/:bindingId/model-mapping';
  const binding = async (req: Request) => {
    const bindingId = String(req.params.bindingId);
    if (!BINDING_ID_PATTERN.test(bindingId)) throw new ProviderError('BAD_REQUEST', 'Invalid binding id.');
    const found = await deps.bindings.get(req, bindingId);
    if (!found) throw new ProviderError('NOT_FOUND', 'Runner binding not found.');
    if (found.kind === 'native') throw new ProviderError('PROVIDER_UNSUPPORTED', 'A native credential has no model mapping.');
    return { bindingId, ...found };
  };
  const respond = (found: Awaited<ReturnType<typeof binding>>, mapping: Record<string, string> | null) => ({
    ...mappingResponse(found.bindingId, found.runner, found.kind, mapping ? { bindingId: found.bindingId, runner: found.runner, mapping, updatedAt: 0, updatedBy: null } : null),
    updatedAt: null,
    credentialId: found.credentialId,
    canEdit: found.canEdit,
  });

  app.get(mappingPath, route(async (req, res) => {
    const found = await binding(req);
    res.json(respond(found, found.modelMapping));
  }));

  app.put(mappingPath, route(async (req, res) => {
    const found = await binding(req);
    const raw = (req.body ?? {}) as { mapping?: unknown; runner?: unknown };
    if (raw.runner !== undefined && raw.runner !== found.runner) throw new ProviderError('BAD_REQUEST', `This binding is for ${found.runner}.`);
    if (!raw.mapping || typeof raw.mapping !== 'object' || Array.isArray(raw.mapping)) throw new ProviderError('BAD_REQUEST', 'Provide a mapping object.');
    if (!found.canEdit) throw new ProviderAccessError(403, 'FORBIDDEN', 'Only the person who bound this credential, a Maintainer of its workspace or an administrator can change its model mapping.');
    const mapping = parseMapping(found.runner, raw.mapping as Record<string, string>, { requireMain: found.kind === 'custom' });
    let warning: string | null = null;
    // The catalog check reads the credential, which only its owner can reveal
    // (P1 binds only one's own credentials). A Maintainer editing someone
    // else's binding saves without the check and gets the warning below.
    const checked = await deps.credentials.withCredential(req, found.credentialId, async (credential) => {
      try {
        await deps.providers.checkMapping(credential, found.runner, mapping);
      } catch (error) {
        // An unreadable catalog allows a manual entry (ci-agent parity); a
        // catalog that answered and lacks the model does not.
        if (!(isProviderError(error) && error.code === 'PROVIDER_UNREACHABLE')) throw error;
        warning = 'The model catalog could not be read; the mapping was saved without a catalog check.';
      }
      return true;
    });
    if (!checked) warning = 'The model catalog could not be checked; the mapping was saved without a catalog check.';
    await deps.bindings.setMapping(req, found.bindingId, mapping);
    res.json({ ...respond(found, mapping), warning });
  }));
}

