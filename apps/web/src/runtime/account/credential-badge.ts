/**
 * F12b §2.5 — which credential badge an agent card shows (Models & providers).
 *
 * Pure. Order of precedence, first match wins:
 *   0. P1: the credential route a run here takes (`GET /api/credential-route`):
 *      a bound credential → `routed`; a refused route with no personal
 *      fallback → `route-blocked` (its hint); the personal fallback (prefer,
 *      nothing bound) or no route answer → the personal rules below
 *   1. agent has no key names and no supported OAuth file → `null`
 *   2. a run this session already told us where the key came from
 *   3. a name the provider rejected on the last run → `invalid`
 *   4. a name stored in the hub → `hub`
 *   5. a supported OAuth login file is stored in the hub → `hub`
 *   6. the local app-config holds it → `local-fallback` (only meaningful once a
 *      hub is in play; pure local keeps today's badge-less card)
 *   7. the daemon's process env holds it → `process-env`
 *   8. multi-user with none of the above → `missing`; local → `null`
 */
import {
  lookupHubCredentialFile,
  type AgentCliCredentialSourcePrefs,
  type AuthMode,
  type CredentialRouteLayer,
  type CredentialRouteResponse,
  type HubCredentialFileMeta,
  type HubSecretMeta,
} from '@open-design/contracts';

import type { UserAccountStatus } from './use-user-account';
import { credentialSetForAgent } from './secret-names';

export type CredentialBadgeVariant = 'hub' | 'local-fallback' | 'missing' | 'process-env' | 'invalid' | 'routed' | 'route-blocked';

export type SecretHealth = Record<string, 'ok' | 'invalid' | 'missing'>;

export type RunCredentialOrigin = 'hub' | 'local-fallback';

export interface CredentialBadgeInput {
  mode: AuthMode | null | undefined;
  accountStatus: UserAccountStatus;
  secrets: readonly Pick<HubSecretMeta, 'name'>[] | null | undefined;
  credentialFiles: readonly Pick<HubCredentialFileMeta, 'agent' | 'fileKey' | 'method'>[] | null | undefined;
  appConfigCredentialSource: AgentCliCredentialSourcePrefs | null | undefined;
  secretHealth: SecretHealth | null | undefined;
  lastRunOrigin: Record<string, RunCredentialOrigin> | null | undefined;
  /** P1: the route a run would take now; absent / null = not asked (local daemon, non-routed agent). */
  route?: CredentialRouteResponse | null;
}

export interface CredentialBadge {
  variant: CredentialBadgeVariant;
  /** The first credential name the badge speaks about (for `{name}` copy); the bound credential's name for `routed`, the reason for `route-blocked`. */
  name: string;
  /** `routed`: where the binding lives. */
  layer?: CredentialRouteLayer;
  /** `route-blocked`: the daemon's i18n hint key. */
  hintKey?: string;
}

export function credentialBadgeFor(
  agentId: string | null | undefined,
  input: CredentialBadgeInput,
): CredentialBadge | null {
  if (!agentId) return null;
  const answer = input.route?.route;
  if (answer?.ok === true) return { variant: 'routed', name: answer.credential.name, layer: answer.layer };
  if (answer && answer.ok === false && input.route?.fallback !== 'personal') {
    return { variant: 'route-blocked', name: answer.reason, hintKey: answer.hintKey };
  }
  const loginAgentId = agentId;
  const loginFileKey = loginAgentId === 'claude' ? '.credentials.json' : 'auth.json';
  const loginSpec = lookupHubCredentialFile(loginAgentId, loginFileKey);
  const login = loginSpec?.method === 'oauth_file'
    ? input.credentialFiles?.find(
        (file) => file.agent === loginSpec.agent
          && file.fileKey === loginSpec.fileKey
          && file.method === loginSpec.method,
      )
    : undefined;
  const names = credentialSetForAgent(agentId);
  if (names.length === 0 && !login) return null;
  const first = names[0] ?? login?.fileKey ?? '';

  const runOrigin = input.lastRunOrigin?.[agentId];
  if (runOrigin) return { variant: runOrigin, name: first };

  const invalid = names.find((n) => input.secretHealth?.[n] === 'invalid');
  if (invalid) return { variant: 'invalid', name: invalid };

  const stored = new Set((input.secrets ?? []).map((s) => s.name));
  const inHub = names.find((n) => stored.has(n));
  if (inHub) return { variant: 'hub', name: inHub };
  if (login) return { variant: 'hub', name: login.fileKey };

  const multiUser = input.mode === 'multi-user';
  // "Connected to a hub" in local mode == the account read succeeded (or is
  // degraded but was once ready); a plain `hub_login_required` is pure local.
  const hubInPlay =
    multiUser
    || input.accountStatus === 'ready'
    || input.accountStatus === 'hub_unavailable'
    || input.accountStatus === 'hub_login_expired';

  const sources = input.appConfigCredentialSource?.[agentId];
  const fromAppConfig = names.find((n) => sources?.[n] === 'app-config' || sources?.[n] === 'local-fallback');
  if (fromAppConfig) return hubInPlay ? { variant: 'local-fallback', name: fromAppConfig } : null;
  const fromProcessEnv = names.find((n) => sources?.[n] === 'process-env');
  if (fromProcessEnv) return { variant: 'process-env', name: fromProcessEnv };

  if (multiUser && names.length > 0) return { variant: 'missing', name: first };
  return null;
}

/**
 * F13a §6.2 — which credential badge a Media provider card shows.
 *
 * Sibling of `credentialBadgeFor` (whose input is agent-shaped); the media
 * card speaks about exactly one hub secret, `MEDIA_API_KEY:<providerId>`, and
 * reads the daemon's names-only `GET /api/media/config` `source` string.
 * Precedence, first match wins:
 *   1. provider needs no key → `null`
 *   2. the provider rejected the hub value on the last call → `invalid`
 *   3. the name is stored in the hub (account read or daemon view) → `hub`
 *   4. a hub is in play and the shared file / an OAuth borrow holds it → `local-fallback`
 *   5. the daemon's process env holds it → `process-env`
 *   6. multi-user with nothing → `missing`; pure local → `null` (card byte-identical)
 */
export interface MediaCredentialBadgeInput {
  mode: AuthMode | null | undefined;
  accountStatus: UserAccountStatus;
  secrets: readonly Pick<HubSecretMeta, 'name'>[] | null | undefined;
  /** `AppConfig.mediaProviders[id].source` — `'hub' | 'env' | 'stored' | 'unset' | <external>`. */
  providerSource: string | undefined;
  /** `MEDIA_PROVIDERS[].credentialsRequired !== false`. */
  credentialsRequired: boolean;
  secretHealth: Readonly<Record<string, 'ok' | 'missing' | 'invalid'>> | null | undefined;
}

export const MEDIA_SECRET_NAME_PREFIX = 'MEDIA_API_KEY:';

export function mediaSecretNameFor(providerId: string): string {
  return `${MEDIA_SECRET_NAME_PREFIX}${providerId}`;
}

export function mediaCredentialBadgeFor(
  providerId: string,
  input: MediaCredentialBadgeInput,
): CredentialBadge | null {
  if (!input.credentialsRequired || !providerId) return null;
  const name = mediaSecretNameFor(providerId);

  if (input.secretHealth?.[name] === 'invalid') return { variant: 'invalid', name };

  const stored = new Set((input.secrets ?? []).map((s) => s.name));
  if (stored.has(name) || input.providerSource === 'hub') return { variant: 'hub', name };

  const multiUser = input.mode === 'multi-user';
  const hubInPlay =
    multiUser
    || input.accountStatus === 'ready'
    || input.accountStatus === 'hub_unavailable'
    || input.accountStatus === 'hub_login_expired';

  const source = input.providerSource?.trim() ?? '';
  if (source === 'env') return { variant: 'process-env', name };
  // `stored` (shared media-config.json) and every external borrow
  // (`codex-auth`, `hermes-auth`, `oauth-xai-*`, …) are machine-wide values.
  if (source && source !== 'unset' && source !== 'none') {
    return hubInPlay ? { variant: 'local-fallback', name } : null;
  }

  if (multiUser) return { variant: 'missing', name };
  return null;
}
