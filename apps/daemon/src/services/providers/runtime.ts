/**
 * `createProviderRuntime(deps)` — the P2 side of the P1 ⇄ P2 seam
 * (`ProviderRuntime` in `@open-design/contracts`).
 *
 * P1 (run-credentials) calls `prepare` when a run's credential resolves to
 * `copilot` or `custom`, merges `handle.env` into the agent child env (still
 * through `stripCredentialEnv`'s guard), materializes `handle.files` with
 * `materializeProviderHandle`, and calls `handle.release()` when the run
 * ends. `verify` backs the credential row's "verify" action.
 *
 * Per agent:
 * - Claude Code: env only. Copilot → `ANTHROPIC_BASE_URL` = proxy,
 *   `ANTHROPIC_AUTH_TOKEN` = one-time token. Custom (anthropic-messages) →
 *   the gateway base (without `/v1`: the Anthropic SDK appends
 *   `/v1/messages`) and `ANTHROPIC_API_KEY`. Plus the four model slots.
 * - Codex: current Codex has no env for a base URL and has removed
 *   `wire_api = "chat"`, so a provider CODEX_HOME carries a `config.toml`
 *   naming a Responses-API provider whose key comes from
 *   `OD_PROVIDER_API_KEY`. The home is keyed by credential (not by run) so
 *   `codex exec resume` keeps working across turns on the same credential.
 */
import { createHash } from 'node:crypto';
import { chmod, mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  CUSTOM_PROVIDER_RUNNERS,
  PROVIDER_AGENT_HOME_PLACEHOLDER,
  type CustomProviderInput,
  type ProviderAgent,
  type ProviderKind,
  type ProviderModelCatalog,
  type ProviderRuntime,
  type ProviderRuntimeHandle,
} from '@open-design/contracts';

import type { CopilotSessions } from './copilot/sessions.js';
import { discoverCustomModels, parseCustomSecret, serializeCustomSecret, type HostLookup } from './custom.js';
import { ProviderError, isProviderError } from './errors.js';
import { assertMappingInCatalog, effectiveMapping } from './model-mapping.js';
import type { ProxyTokenRegistry } from './proxy.js';
import type { SecretStore } from './secret-store.js';

export const PROVIDER_API_KEY_ENV = 'OD_PROVIDER_API_KEY';
/** Under the agent home, so every isolation mode's existing mount carries it. */
export const PROVIDER_CODEX_HOME_DIR = 'od-providers';

export interface ProviderCredentialRef {
  id: string;
  kind: ProviderKind;
  secretRef: string;
}

export interface ProviderRuntimeDeps {
  secrets: SecretStore;
  sessions: CopilotSessions;
  tokens: ProxyTokenRegistry;
  /**
   * Base URL an agent child uses to reach the proxy, or null when the proxy
   * is not running. Process: the loopback listener. Kubernetes:
   * `<OD_ISOLATION_DAEMON_URL>/provider-proxy/copilot`.
   */
  proxyBaseUrl: () => string | null;
  fetch?: typeof fetch | undefined;
  lookup?: HostLookup | undefined;
}

export interface ProviderRuntimeService extends ProviderRuntime {
  /** Catalog for a stored credential (Copilot: account catalog; custom: gateway catalog). */
  catalog(credential: ProviderCredentialRef, options?: { forceRefresh?: boolean }): Promise<ProviderModelCatalog>;
  /** Throws `PROVIDER_MODEL_UNAVAILABLE` when a slot is not usable. */
  checkMapping(credential: ProviderCredentialRef, runner: ProviderAgent, mapping: Record<string, string> | undefined): Promise<Record<string, string>>;
  testCustom(input: CustomProviderInput): Promise<ProviderModelCatalog>;
  /** Tests, then stores; returns the new `secretRef` P1 puts on the credential. */
  saveCustom(owner: string | null, input: CustomProviderInput): Promise<{ secretRef: string; catalog: ProviderModelCatalog }>;
}

function tomlString(value: string): string {
  // JSON string escapes are valid TOML basic-string escapes; ids and URLs are
  // validated upstream, this only guarantees nothing breaks out of the quotes.
  return JSON.stringify(value);
}

export function codexProviderConfig(input: { providerId: string; name: string; baseUrl: string; model: string }): string {
  return [
    '# Written by Design Loom for one provider credential. Regenerated on every run.',
    `model_provider = ${tomlString(input.providerId)}`,
    `model = ${tomlString(input.model)}`,
    '',
    `[model_providers.${input.providerId}]`,
    `name = ${tomlString(input.name)}`,
    `base_url = ${tomlString(input.baseUrl)}`,
    `env_key = ${tomlString(PROVIDER_API_KEY_ENV)}`,
    'wire_api = "responses"',
    '',
  ].join('\n');
}

const credentialHomeKey = (credentialId: string): string =>
  createHash('sha256').update(credentialId, 'utf8').digest('hex').slice(0, 16);

function codexHandle(credentialId: string, providerId: string, name: string, baseUrl: string, apiKey: string, model: string): Pick<ProviderRuntimeHandle, 'env' | 'files'> {
  const dir = `${PROVIDER_CODEX_HOME_DIR}/${credentialHomeKey(credentialId)}`;
  return {
    env: {
      CODEX_HOME: `${PROVIDER_AGENT_HOME_PLACEHOLDER}/${dir}`,
      [PROVIDER_API_KEY_ENV]: apiKey,
    },
    files: [{ path: `${dir}/config.toml`, content: codexProviderConfig({ providerId, name, baseUrl, model }), mode: 0o600 }],
  };
}

function claudeEnv(mapping: Record<string, string>): Record<string, string> {
  return {
    ANTHROPIC_MODEL: mapping.ANTHROPIC_MODEL!,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: mapping.ANTHROPIC_DEFAULT_HAIKU_MODEL!,
    ANTHROPIC_DEFAULT_SONNET_MODEL: mapping.ANTHROPIC_DEFAULT_SONNET_MODEL!,
    ANTHROPIC_DEFAULT_OPUS_MODEL: mapping.ANTHROPIC_DEFAULT_OPUS_MODEL!,
    // Telemetry/update checks would otherwise try the real Anthropic hosts.
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
}

const noopRelease = async () => undefined;

export function createProviderRuntime(deps: ProviderRuntimeDeps): ProviderRuntimeService {
  const customSecret = async (credential: ProviderCredentialRef): Promise<CustomProviderInput> => {
    const stored = await deps.secrets.get(credential.secretRef).catch(() => null);
    if (!stored || stored.kind !== 'custom-provider') {
      throw new ProviderError('PROVIDER_CREDENTIAL_UNUSABLE', 'No custom provider is stored for this credential; re-create it.');
    }
    return parseCustomSecret(stored.value);
  };

  const catalog: ProviderRuntimeService['catalog'] = async (credential, options = {}) => {
    if (credential.kind === 'copilot') return deps.sessions.catalog(credential.secretRef, options);
    if (credential.kind === 'custom') return discoverCustomModels(await customSecret(credential), { fetch: deps.fetch, lookup: deps.lookup });
    throw new ProviderError('PROVIDER_UNSUPPORTED', 'Native credentials have no provider catalog.');
  };

  const checkMapping: ProviderRuntimeService['checkMapping'] = async (credential, runner, mapping) => {
    if (credential.kind === 'custom') {
      const secret = await customSecret(credential);
      if (!CUSTOM_PROVIDER_RUNNERS[secret.method].includes(runner)) {
        throw new ProviderError('PROVIDER_UNSUPPORTED', `A ${secret.method} provider cannot drive ${runner}.`);
      }
    }
    const effective = effectiveMapping(runner, credential.kind, mapping);
    assertMappingInCatalog(runner, effective, await catalog(credential));
    return effective;
  };

  const prepareCopilot = async (runId: string, agent: ProviderAgent, credential: ProviderCredentialRef, modelMapping?: Record<string, string>): Promise<ProviderRuntimeHandle> => {
    const mapping = effectiveMapping(agent, 'copilot', modelMapping);
    // The bearer exchange doubles as the launch auth preflight.
    await deps.sessions.bearer(credential.secretRef);
    try {
      assertMappingInCatalog(agent, mapping, await deps.sessions.catalog(credential.secretRef));
    } catch (error) {
      // An unreadable catalog keeps the compatible launch (ci-agent parity);
      // a catalog that answered and lacks a model does not.
      if (!(isProviderError(error) && error.code === 'PROVIDER_UNREACHABLE')) throw error;
    }
    const base = deps.proxyBaseUrl();
    if (!base) throw new ProviderError('PROVIDER_UNREACHABLE', 'The Copilot proxy is not running on this daemon.');
    const token = deps.tokens.issue({ runId, credentialId: credential.id, secretRef: credential.secretRef });
    let released = false;
    const release = async () => {
      if (released) return;
      released = true;
      deps.tokens.revoke(token);
    };
    if (agent === 'claude') {
      return { env: { ANTHROPIC_BASE_URL: base, ANTHROPIC_AUTH_TOKEN: token, ...claudeEnv(mapping) }, release };
    }
    return { ...codexHandle(credential.id, 'od_copilot', 'GitHub Copilot (Design Loom proxy)', base, token, mapping.model!), release };
  };

  const prepareCustom = async (agent: ProviderAgent, credential: ProviderCredentialRef, modelMapping?: Record<string, string>): Promise<ProviderRuntimeHandle> => {
    const secret = await customSecret(credential);
    if (!CUSTOM_PROVIDER_RUNNERS[secret.method].includes(agent)) {
      throw new ProviderError('PROVIDER_UNSUPPORTED', secret.method === 'openai-chat'
        ? 'Codex no longer supports Chat Completions providers; use an OpenAI Responses endpoint.'
        : `A ${secret.method} provider cannot drive ${agent}.`);
    }
    const mapping = effectiveMapping(agent, 'custom', modelMapping);
    if (agent === 'claude') {
      return {
        env: { ANTHROPIC_BASE_URL: secret.endpoint.replace(/\/v1$/u, ''), ANTHROPIC_API_KEY: secret.apiKey, ...claudeEnv(mapping) },
        release: noopRelease,
      };
    }
    return { ...codexHandle(credential.id, 'od_custom', 'Custom Provider', secret.endpoint, secret.apiKey, mapping.model!), release: noopRelease };
  };

  return {
    async prepare({ runId, agent, credential, modelMapping }) {
      if (agent !== 'codex' && agent !== 'claude') throw new ProviderError('PROVIDER_UNSUPPORTED', 'Only Codex and Claude Code can use a provider credential.');
      if (!runId) throw new ProviderError('BAD_REQUEST', 'runId is required');
      if (credential.kind === 'copilot') return prepareCopilot(runId, agent, credential, modelMapping);
      if (credential.kind === 'custom') return prepareCustom(agent, credential, modelMapping);
      throw new ProviderError('PROVIDER_UNSUPPORTED', 'Native credentials do not go through the provider runtime.');
    },

    async verify(credential) {
      try {
        if (credential.kind === 'copilot') await deps.sessions.bearer(credential.secretRef, { forceRefresh: true });
        const result = await catalog(credential, { forceRefresh: true });
        if (result.models.length === 0) return { ok: false, models: [], error: 'The account catalog lists no chat models.' };
        return { ok: true, models: result.models.map((model) => model.id) };
      } catch (error) {
        return { ok: false, error: isProviderError(error) ? error.message : 'Verification failed.' };
      }
    },

    catalog,
    checkMapping,

    async testCustom(input) {
      return discoverCustomModels(input, { fetch: deps.fetch, lookup: deps.lookup });
    },

    async saveCustom(owner, input) {
      const value = serializeCustomSecret(input);
      const result = await discoverCustomModels(parseCustomSecret(value), { fetch: deps.fetch, lookup: deps.lookup });
      return { secretRef: await deps.secrets.put({ kind: 'custom-provider', owner, value }), catalog: result };
    },
  };
}

/**
 * P1's one call after `prepare`: writes `handle.files` under the run's agent
 * home (`CODEX_HOME` / `CLAUDE_CONFIG_DIR` HOST path, which every isolation
 * mode's `mapEnv` already translates) and returns `handle.env` with
 * `PROVIDER_AGENT_HOME_PLACEHOLDER` replaced by that host path. `ownFile`
 * is an optional post-write hook (no isolation kind provides one since the
 * uid mode was retired).
 */
export async function materializeProviderHandle(
  handle: Pick<ProviderRuntimeHandle, 'env' | 'files'>,
  options: { agentHome: string; ownFile?: (absolutePath: string) => Promise<void> },
): Promise<Record<string, string>> {
  const root = path.resolve(options.agentHome);
  for (const file of handle.files ?? []) {
    if (path.isAbsolute(file.path) || file.path.split('/').some((segment) => segment === '..' || segment === '')) {
      throw new ProviderError('BAD_REQUEST', 'provider file paths must be relative');
    }
    const target = path.join(root, ...file.path.split('/'));
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, file.content, { mode: file.mode ?? 0o600 });
    await chmod(tmp, file.mode ?? 0o600);
    await rename(tmp, target);
    if (options.ownFile) {
      await options.ownFile(path.dirname(target));
      await options.ownFile(target);
    }
  }
  return Object.fromEntries(Object.entries(handle.env).map(([key, value]) => [key, value.split(PROVIDER_AGENT_HOME_PLACEHOLDER).join(root)]));
}
