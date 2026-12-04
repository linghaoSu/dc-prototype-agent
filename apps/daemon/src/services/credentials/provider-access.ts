/**
 * P1-backed credential / binding access for the provider HTTP routes
 * (`routes/providers.ts`). The hub owns both entities and every permission
 * rule; this adapter only speaks the caller's own keys to it:
 *
 *   - `withCredential`: reveal one of the CALLER's copilot / custom-provider
 *     credentials (`odr_`, owner-only on the hub), hold it in the vault for the
 *     duration of `fn`, drop it;
 *   - `create`: a new credential through the caller's `odc_` key;
 *   - bindings: read one binding (visibility = hub rule) and replace its
 *     `modelMapping` in place (creator or admin, enforced by the hub).
 */
import type { Request } from 'express';
import { providerKindOf, type ApiErrorCode, type CredentialSummary } from '@open-design/contracts';

import { isHubUnavailable, type HubCredentialsApi, type HubHttpResult } from '../../auth/hub-client.js';
import type { RunActor } from '../../auth/principal.js';
import type { HubTarget, HubTargetOutcome } from '../../auth/hub-target.js';
import { ProviderAccessError, type ProviderBindingAccess, type ProviderCredentialAccess } from '../../routes/providers.js';
import { parseCredentialSummary } from './router.js';
import type { CredentialSecretVault } from './secret-vault.js';

export interface ProviderAccessDeps {
  hubTargetFor: (req: Request) => HubTargetOutcome;
  actorForRequest: (req: Request) => RunActor | null;
  vault: CredentialSecretVault;
  daemonInstanceId: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function bodyOf(result: HubHttpResult): Record<string, unknown> {
  const raw = result.status === 0 ? null : (result as { body: unknown }).body;
  return isRecord(raw) ? raw : {};
}

function failure(result: HubHttpResult, what: string): ProviderAccessError {
  if (isHubUnavailable(result)) return new ProviderAccessError(503, 'HUB_UNAVAILABLE', `hub unavailable while ${what}`, true);
  const hubError = typeof bodyOf(result).error === 'string' ? String(bodyOf(result).error) : 'refused';
  const map: Record<number, [number, ApiErrorCode]> = { 400: [400, 'VALIDATION_FAILED'], 401: [401, 'PRINCIPAL_REQUIRED'], 403: [403, 'FORBIDDEN'], 404: [404, 'NOT_FOUND'], 409: [409, 'CONFLICT'], 429: [429, 'RATE_LIMITED'] };
  const [status, code] = map[result.status] ?? [503, 'HUB_UNAVAILABLE'];
  return new ProviderAccessError(status, code, `hub refused while ${what}: ${hubError}`);
}

export function createProviderAccess(deps: ProviderAccessDeps): { credentials: ProviderCredentialAccess; bindings: ProviderBindingAccess } {
  const target = (req: Request): { target: HubTarget; api: HubCredentialsApi } => {
    const outcome = deps.hubTargetFor(req);
    if (!outcome.ok) throw new ProviderAccessError(outcome.status, outcome.code, outcome.message);
    const api = outcome.target.hub.credentials;
    if (!api) throw new ProviderAccessError(404, 'NOT_FOUND', 'the hub does not support credential scopes');
    return { target: outcome.target, api };
  };

  const credentials: ProviderCredentialAccess = {
    async withCredential(req, credentialId, fn) {
      const { api } = target(req);
      const actor = deps.actorForRequest(req);
      if (!actor) throw new ProviderAccessError(404, 'NOT_AVAILABLE_IN_LOCAL_MODE', 'reading a provider credential needs a signed-in user on a multi-user daemon');
      const revealed = await api.reveal(actor.runtimeKey, credentialId, { purpose: { kind: 'sync', daemonInstanceId: deps.daemonInstanceId, agentId: 'provider' } }, 10_000);
      if (revealed.status === 404) return null;
      if (revealed.status !== 200) throw failure(revealed, 'reading the credential');
      const body = bodyOf(revealed);
      const credential = parseCredentialSummary(body.credential);
      const secret = isRecord(body.secret) ? body.secret : null;
      if (!credential || (credential.kind !== 'copilot' && credential.kind !== 'custom-provider')) return null;
      if (!secret || typeof secret.value !== 'string') throw new ProviderAccessError(409, 'CONFLICT', 'the credential could not be read');
      const secretRef = deps.vault.put({ credentialId: credential.id, kind: credential.kind, settings: credential.settings, value: secret.value });
      try {
        return await fn({ id: credential.id, kind: providerKindOf(credential.kind), secretRef });
      } finally {
        deps.vault.drop(secretRef);
      }
    },
    async create(req, input): Promise<CredentialSummary> {
      const { target: t, api } = target(req);
      const created = await api.create(t.controlKey, { kind: input.kind, name: input.name, agents: [], settings: input.settings, secret: input.secret });
      if (created.status !== 201 && created.status !== 200) throw failure(created, 'creating the credential');
      const summary = parseCredentialSummary(bodyOf(created));
      if (!summary) throw new ProviderAccessError(503, 'HUB_UNAVAILABLE', 'unexpected hub answer');
      return summary;
    },
  };

  const bindings: ProviderBindingAccess = {
    async get(req, bindingId) {
      const { target: t, api } = target(req);
      const result = await api.binding(t.controlKey, bindingId);
      if (result.status === 404) return null;
      if (result.status !== 200) throw failure(result, 'reading the binding');
      const body = bodyOf(result);
      const runner = body.runner;
      if (runner !== 'codex' && runner !== 'claude') return null;
      const credential = isRecord(body.credential) ? body.credential : null;
      const kind = credential && (credential.kind === 'copilot' || credential.kind === 'custom-provider') ? providerKindOf(credential.kind) : 'native';
      const mapping = isRecord(body.modelMapping)
        ? Object.fromEntries(Object.entries(body.modelMapping).filter((e): e is [string, string] => typeof e[1] === 'string'))
        : null;
      return { runner, credentialId: String(body.credentialId ?? ''), kind, modelMapping: mapping, canEdit: body.canEdit === true };
    },
    async setMapping(req, bindingId, mapping) {
      const { target: t, api } = target(req);
      const result = await api.setModelMapping(t.controlKey, bindingId, { modelMapping: mapping });
      if (result.status !== 200) throw failure(result, 'saving the model mapping');
    },
  };

  return { credentials, bindings };
}
