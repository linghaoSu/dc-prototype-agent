/**
 * F12b §2.4 — pure helpers over hub secret names.
 *
 * Secret names come in three grammars (hub `secret-names.ts`): a fixed
 * provider env name (`ANTHROPIC_API_KEY`), a prefixed BYOK profile key
 * (`BYOK_API_KEY:<id>`), and a prefixed media key (`MEDIA_API_KEY:<id>`). The
 * catalog the hub returns (`fixed[]`, `prefixes[]`, `idPattern`) is the
 * authority; the constants here are only fallbacks for a catalog that has not
 * arrived yet.
 */
import {
  BYOK_PROFILE_ID_PATTERN,
  CREDENTIAL_ENV_NAMES,
  type HubSettingsCatalog,
  type HubUserSettingsDoc,
} from '@open-design/contracts';

import type { Dict } from '../../i18n/types';

type DictKey = keyof Dict;

export type SecretNameKind = 'fixed' | 'byok' | 'media' | 'unknown';

export interface ParsedSecretName {
  kind: SecretNameKind;
  /** The `<id>` after the colon for prefixed names. */
  id?: string;
  /** The prefix (without the colon) for prefixed names. */
  prefix?: string;
}

export const BYOK_SECRET_PREFIX = 'BYOK_API_KEY';
export const MEDIA_SECRET_PREFIX = 'MEDIA_API_KEY';

const FALLBACK_CATALOG: HubSettingsCatalog = {
  fixed: [...CREDENTIAL_ENV_NAMES],
  prefixes: [BYOK_SECRET_PREFIX, MEDIA_SECRET_PREFIX],
  idPattern: BYOK_PROFILE_ID_PATTERN.source,
};

/**
 * The hub catalog carries prefixes WITH the trailing colon (`'BYOK_API_KEY:'`,
 * hub `user-secrets-service.ts`); every comparison and name build here works on
 * the bare prefix. Tolerates a catalog that already sends bare prefixes.
 */
export function normalizeCatalogPrefix(prefix: string): string {
  return prefix.endsWith(':') ? prefix.slice(0, -1) : prefix;
}

export function normalizeCatalogPrefixes(catalog: HubSettingsCatalog | null | undefined): string[] {
  return (catalog ?? FALLBACK_CATALOG).prefixes.map(normalizeCatalogPrefix);
}

export function byokSecretName(profileId: string): string {
  return `${BYOK_SECRET_PREFIX}:${profileId}`;
}

export function parseSecretName(
  name: string,
  catalog: HubSettingsCatalog | null | undefined = FALLBACK_CATALOG,
): ParsedSecretName {
  const cat = catalog ?? FALLBACK_CATALOG;
  const idx = name.indexOf(':');
  if (idx > 0) {
    const prefix = name.slice(0, idx);
    const id = name.slice(idx + 1);
    if (normalizeCatalogPrefixes(cat).includes(prefix) || prefix === BYOK_SECRET_PREFIX || prefix === MEDIA_SECRET_PREFIX) {
      const kind: SecretNameKind =
        prefix === BYOK_SECRET_PREFIX ? 'byok' : prefix === MEDIA_SECRET_PREFIX ? 'media' : 'unknown';
      return { kind, id, prefix };
    }
    return { kind: 'unknown' };
  }
  if (cat.fixed.includes(name) || CREDENTIAL_ENV_NAMES.has(name)) return { kind: 'fixed' };
  return { kind: 'unknown' };
}

type Translate = (key: DictKey, vars?: Record<string, string | number>) => string;

const FIXED_LABEL_KEYS: Record<string, DictKey> = {
  ANTHROPIC_API_KEY: 'settings.secretName.ANTHROPIC_API_KEY',
  ANTHROPIC_AUTH_TOKEN: 'settings.secretName.ANTHROPIC_AUTH_TOKEN',
  CODEX_API_KEY: 'settings.secretName.CODEX_API_KEY',
  CURSOR_API_KEY: 'settings.secretName.CURSOR_API_KEY',
  OPENAI_API_KEY: 'settings.secretName.OPENAI_API_KEY',
};

/** Friendly label for a secret name; falls back to the raw name. */
export function secretDisplayLabel(
  name: string,
  t: Translate,
  catalog?: HubSettingsCatalog | null,
): string {
  const parsed = parseSecretName(name, catalog);
  if (parsed.kind === 'fixed') {
    const key = FIXED_LABEL_KEYS[name];
    return key ? t(key) : name;
  }
  if (parsed.kind === 'byok' && parsed.id) return t('settings.secretName.byok', { id: parsed.id });
  if (parsed.kind === 'media' && parsed.id) return t('settings.secretName.media', { id: parsed.id });
  return name;
}

/**
 * Which secret names an agent consumes when it runs under a hub account.
 * Colocated here so the Models & providers badge (P3) and the run error card
 * (P5) agree on the same set.
 */
const AGENT_CREDENTIAL_SETS: Record<string, readonly string[]> = {
  claude: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
  codex: ['CODEX_API_KEY', 'OPENAI_API_KEY'],
  'cursor-agent': ['CURSOR_API_KEY'],
  antigravity: ['GEMINI_API_KEY'],
};

export function credentialSetForAgent(agentId: string | null | undefined): readonly string[] {
  if (!agentId) return [];
  return AGENT_CREDENTIAL_SETS[agentId] ?? [];
}

/**
 * Secret names the settings document implies should exist: one BYOK key per
 * profile that requires one, plus the credential set of the default agent.
 */
export function expectedSecretNames(settings: HubUserSettingsDoc | Record<string, unknown> | null | undefined): string[] {
  const out: string[] = [];
  const doc = settings as Partial<HubUserSettingsDoc> | null | undefined;
  if (!doc) return out;
  for (const profile of Array.isArray(doc.byokProfiles) ? doc.byokProfiles : []) {
    if (profile && profile.requiresApiKey && typeof profile.id === 'string') out.push(byokSecretName(profile.id));
  }
  for (const name of credentialSetForAgent(doc.defaultAgentId)) {
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

export function isValidProfileId(id: string, catalog?: HubSettingsCatalog | null): boolean {
  let pattern: RegExp = BYOK_PROFILE_ID_PATTERN;
  if (catalog?.idPattern) {
    try {
      pattern = new RegExp(catalog.idPattern);
    } catch {
      pattern = BYOK_PROFILE_ID_PATTERN;
    }
  }
  return pattern.test(id);
}
