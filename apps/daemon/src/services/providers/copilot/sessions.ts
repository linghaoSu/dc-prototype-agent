/**
 * Copilot bearer exchange and model catalog, per stored GitHub token.
 *
 * The GitHub OAuth token (in the `SecretStore`) is exchanged at
 * `copilot_internal/v2/token` for a short-lived (~30 min) Copilot bearer. The
 * bearer is cached per `secretRef` and refreshed `COPILOT_BEARER_REFRESH_BUFFER_MS`
 * before its reported expiry; concurrent callers share one in-flight exchange.
 * Nothing here hands the bearer to an agent: only the proxy reads it, per
 * request, which is what lets a run outlive the bearer.
 *
 * Status split (same as ci-agent): 401/403 on the exchange means the GitHub
 * token was revoked or has no Copilot seat (`PROVIDER_AUTH_FAILED`); 429/5xx,
 * timeouts and connection errors are an outage (`PROVIDER_UNREACHABLE`,
 * retryable) and never a verdict on the credential.
 */
import type { CopilotAccountInfo, ProviderCatalogModel, ProviderModelCatalog } from '@open-design/contracts';

import { ProviderError, PROVIDER_HTTP_TIMEOUT_MS, booleanField, numberField, readJsonObject, stringField, unreachable } from '../errors.js';
import type { SecretStore } from '../secret-store.js';
import {
  COPILOT_BEARER_REFRESH_BUFFER_MS,
  COPILOT_EDITOR_VERSION,
  COPILOT_USER_AGENT,
  DEFAULT_COPILOT_ENDPOINTS,
  copilotApiBaseFrom,
  copilotRequestHeaders,
  type CopilotEndpoints,
} from './constants.js';

export interface CopilotBearer {
  token: string;
  expiresAtMs: number;
  account: CopilotAccountInfo;
}

const CATALOG_TTL_MS = 10 * 60_000;
const CATALOG_FAILURE_TTL_MS = 60_000;

export interface CopilotSessionsDeps {
  secrets: SecretStore;
  fetch?: typeof fetch | undefined;
  now?: () => number;
  endpoints?: CopilotEndpoints;
}

export interface CopilotSessions {
  bearer(secretRef: string, options?: { forceRefresh?: boolean }): Promise<CopilotBearer>;
  catalog(secretRef: string, options?: { forceRefresh?: boolean }): Promise<ProviderModelCatalog>;
  /** Drops every cached fact for one secret (credential deleted or replaced). */
  forget(secretRef: string): void;
}

export function createCopilotSessions(deps: CopilotSessionsDeps): CopilotSessions {
  const doFetch = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const endpoints = deps.endpoints ?? DEFAULT_COPILOT_ENDPOINTS;
  const bearers = new Map<string, CopilotBearer>();
  const inFlight = new Map<string, Promise<CopilotBearer>>();
  const logins = new Map<string, string | null>();
  const catalogs = new Map<string, { expiresAtMs: number; catalog?: ProviderModelCatalog; error?: unknown }>();
  /** Bumped by `forget`; an exchange that started before it must not repopulate the cache. */
  const epochs = new Map<string, number>();

  const githubToken = async (secretRef: string): Promise<string> => {
    let stored;
    try {
      stored = await deps.secrets.get(secretRef);
    } catch {
      throw new ProviderError('PROVIDER_CREDENTIAL_UNUSABLE', 'The stored Copilot authorization cannot be read; reconnect GitHub Copilot.');
    }
    if (!stored || stored.kind !== 'copilot-github-token' || !stored.value) {
      throw new ProviderError('PROVIDER_CREDENTIAL_UNUSABLE', 'No GitHub Copilot authorization is stored for this credential; reconnect it.');
    }
    return stored.value;
  };

  const lookupLogin = async (secretRef: string, token: string): Promise<string | null> => {
    if (logins.has(secretRef)) return logins.get(secretRef) ?? null;
    let login: string | null = null;
    try {
      const response = await doFetch(`${endpoints.githubApi}/user`, {
        headers: { authorization: `token ${token}`, accept: 'application/json', 'user-agent': COPILOT_USER_AGENT },
        redirect: 'error',
        signal: AbortSignal.timeout(PROVIDER_HTTP_TIMEOUT_MS),
      });
      if (response.ok) login = stringField(await readJsonObject(response, 'GitHub user lookup'), 'login') ?? null;
    } catch {
      login = null;
    }
    logins.set(secretRef, login);
    return login;
  };

  const exchange = async (secretRef: string): Promise<CopilotBearer> => {
    const epoch = epochs.get(secretRef) ?? 0;
    const token = await githubToken(secretRef);
    let response: Response;
    try {
      response = await doFetch(`${endpoints.githubApi}/copilot_internal/v2/token`, {
        headers: {
          authorization: `token ${token}`,
          accept: 'application/json',
          'editor-version': COPILOT_EDITOR_VERSION,
          'user-agent': COPILOT_USER_AGENT,
        },
        redirect: 'error',
        signal: AbortSignal.timeout(PROVIDER_HTTP_TIMEOUT_MS),
      });
    } catch (error) {
      throw unreachable('Copilot token exchange', error);
    }
    if (response.status === 401 || response.status === 403 || response.status === 404) {
      throw new ProviderError('PROVIDER_AUTH_FAILED', 'GitHub refused the Copilot token exchange: the authorization was revoked or the account has no Copilot seat. Reconnect GitHub Copilot.');
    }
    if (response.status === 429 || response.status >= 500) {
      throw new ProviderError('PROVIDER_UNREACHABLE', `Copilot token exchange unavailable (HTTP ${response.status})`);
    }
    if (!response.ok) throw new ProviderError('PROVIDER_AUTH_FAILED', `Copilot token exchange failed (HTTP ${response.status})`);
    const body = await readJsonObject(response, 'Copilot token exchange');
    const bearer = stringField(body, 'token');
    if (!bearer) throw new ProviderError('PROVIDER_AUTH_FAILED', 'Copilot token response is incomplete');
    const expiresAt = numberField(body, 'expires_at');
    const endpointsField = body.endpoints && typeof body.endpoints === 'object' && !Array.isArray(body.endpoints)
      ? (body.endpoints as Record<string, unknown>)
      : {};
    const account: CopilotAccountInfo = {
      login: await lookupLogin(secretRef, token),
      sku: stringField(body, 'sku') ?? null,
      apiBase: endpoints.copilotApi ?? copilotApiBaseFrom(endpointsField.api),
      tokenBasedBilling: booleanField(body, 'token_based_billing'),
      chatEnabled: booleanField(body, 'chat_enabled'),
    };
    const result: CopilotBearer = {
      token: bearer,
      // `expires_at` is unix seconds; absent → assume 25 minutes.
      expiresAtMs: expiresAt ? expiresAt * 1000 : now() + 25 * 60_000,
      account,
    };
    if ((epochs.get(secretRef) ?? 0) === epoch) bearers.set(secretRef, result);
    return result;
  };

  const bearer: CopilotSessions['bearer'] = async (secretRef, options = {}) => {
    const cached = bearers.get(secretRef);
    if (!options.forceRefresh && cached && cached.expiresAtMs - COPILOT_BEARER_REFRESH_BUFFER_MS > now()) return cached;
    const pending = inFlight.get(secretRef);
    if (pending) return pending;
    const next = exchange(secretRef).finally(() => inFlight.delete(secretRef));
    inFlight.set(secretRef, next);
    return next;
  };

  const fetchCatalog = async (secretRef: string): Promise<ProviderModelCatalog> => {
    const current = await bearer(secretRef);
    let response: Response;
    try {
      response = await doFetch(`${current.account.apiBase}/models`, {
        headers: { ...copilotRequestHeaders(current.token), accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(PROVIDER_HTTP_TIMEOUT_MS),
      });
    } catch (error) {
      throw unreachable('Copilot model catalog', error);
    }
    if (response.status === 401 || response.status === 403) {
      throw new ProviderError('PROVIDER_AUTH_FAILED', `Copilot refused the model catalog request (HTTP ${response.status})`);
    }
    if (response.status === 429 || response.status >= 500 || !response.ok) {
      throw new ProviderError('PROVIDER_UNREACHABLE', `Copilot model catalog unavailable (HTTP ${response.status})`);
    }
    const body = await readJsonObject(response, 'Copilot model catalog');
    return { kind: 'copilot', models: parseCopilotModels(body.data), fetchedAt: new Date(now()).toISOString(), account: current.account };
  };

  return {
    bearer,
    async catalog(secretRef, options = {}) {
      const cached = catalogs.get(secretRef);
      if (!options.forceRefresh && cached && cached.expiresAtMs > now()) {
        if (cached.error) throw cached.error;
        return cached.catalog!;
      }
      const epoch = epochs.get(secretRef) ?? 0;
      try {
        const catalog = await fetchCatalog(secretRef);
        if ((epochs.get(secretRef) ?? 0) === epoch) catalogs.set(secretRef, { expiresAtMs: now() + CATALOG_TTL_MS, catalog });
        return catalog;
      } catch (error) {
        if ((epochs.get(secretRef) ?? 0) === epoch) catalogs.set(secretRef, { expiresAtMs: now() + CATALOG_FAILURE_TTL_MS, error });
        throw error;
      }
    },
    forget(secretRef) {
      epochs.set(secretRef, (epochs.get(secretRef) ?? 0) + 1);
      bearers.delete(secretRef);
      inFlight.delete(secretRef);
      logins.delete(secretRef);
      catalogs.delete(secretRef);
    },
  };
}

/**
 * Chat models only (Copilot also lists embeddings); an absent type is chat.
 * Sorted by id, deduplicated.
 */
export function parseCopilotModels(data: unknown): ProviderCatalogModel[] {
  const models = new Map<string, ProviderCatalogModel>();
  if (!Array.isArray(data)) return [];
  for (const raw of data) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const entry = raw as Record<string, unknown>;
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (!id || id.length > 128 || /[\s"'\\]/u.test(id) || models.has(id)) continue;
    const capabilities = entry.capabilities && typeof entry.capabilities === 'object' ? entry.capabilities as Record<string, unknown> : {};
    if (typeof capabilities.type === 'string' && capabilities.type !== 'chat') continue;
    const billing = entry.billing && typeof entry.billing === 'object' ? entry.billing as Record<string, unknown> : {};
    models.set(id, {
      id,
      name: typeof entry.name === 'string' && entry.name ? entry.name : null,
      vendor: typeof entry.vendor === 'string' && entry.vendor ? entry.vendor : null,
      supportedEndpoints: Array.isArray(entry.supported_endpoints)
        ? entry.supported_endpoints.filter((value): value is string => typeof value === 'string')
        : [],
      preview: entry.preview === true,
      billingMultiplier: typeof billing.multiplier === 'number' && Number.isFinite(billing.multiplier) ? billing.multiplier : null,
    });
  }
  return [...models.values()].sort((a, b) => a.id.localeCompare(b.id));
}
