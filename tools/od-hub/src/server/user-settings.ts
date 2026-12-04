import { isSecretName, SECRET_ID_PATTERN } from './secret-names.js';

/**
 * The non-secret per-user settings document (design §3.1; F11a §6.B).
 *
 * S7: no secret ever sits in this document. Validation rejects, with
 * `settings_contains_secret` at the dotted path, every credential-shaped KEY:
 * secret names and `*_API_KEY`/`*_AUTH_TOKEN`/`*_SECRET`/`*_TOKEN` env keys in
 * `agentEnv`, `apikey|api_key|token|secret|password`-suffixed properties (case-
 * insensitive) in `byokProfiles`/`mediaProviders`, and any such key at any depth
 * of the otherwise opaque `agentModels` prefs. URLs must carry no userinfo, no
 * query and no fragment (a base URL never needs them; all three smuggle keys).
 * Free-text VALUES (labels, model ids, defaultAgentId) are NOT scanned — they
 * are stored in the clear, and the docs say so. The validator builds a FRESH
 * allowlisted copy so keys such as `__proto__`/`constructor` never survive into
 * the stored JSON.
 */
export interface ByokProfile {
  id: string;
  label: string;
  protocol: 'anthropic' | 'openai' | 'openai-responses';
  baseUrl: string;
  model: string;
  apiVersion?: string;
  requiresApiKey: boolean;
}

export interface UserSettingsDoc {
  schemaVersion: 1;
  agentEnv: Record<string, Record<string, string>>;
  agentModels: Record<string, Record<string, unknown>>;
  defaultAgentId?: string;
  byokProfiles: ByokProfile[];
  defaultByokProfileId?: string;
  mediaProviders?: Record<string, { baseUrl?: string; model?: string }>;
}

export const DEFAULT_USER_SETTINGS: UserSettingsDoc = { schemaVersion: 1, agentEnv: {}, agentModels: {}, byokProfiles: [] };
export const MAX_SETTINGS_JSON = 32768;

/**
 * Non-secret agent env keys the hub accepts, per agent id. Derived from
 * `apps/daemon/src/app-config.ts:210-252` AGENT_CLI_ENV_KEYS minus the AUTH
 * keys (those are secrets, see FIXED_SECRET_NAMES) minus local-machine keys
 * that make no sense on a hub: `*_BIN`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`,
 * `MMD_MODEL_ROUTES_FILE` and `OPENCODE_TEST_HOME`.
 * Kept strict on purpose (open question 2): `schemaVersion` is the knob.
 */
export const AGENT_ENV_ALLOWLIST: Readonly<Record<string, readonly string[]>> = Object.freeze({
  claude: ['ANTHROPIC_BASE_URL'],
  codex: ['OPENAI_BASE_URL'],
});

export type ValidateUserSettingsResult =
  | { ok: true; doc: UserSettingsDoc; json: string }
  | { ok: false; error: 'invalid_settings' | 'settings_contains_secret'; path: string };

const MAX_ENV_VALUE = 512;
const MAX_URL = 512;
const MAX_LABEL = 64;
const MAX_MODEL = 128;
const MAX_API_VERSION = 32;
const MAX_AGENT_ID = 64;
const MAX_RECORD_ENTRIES = 32;
const MAX_PROFILES = 32;
const MAX_MODEL_PREFS_JSON = 8 * 1024;
const CREDENTIAL_KEY_SUFFIX = /(_API_KEY|_AUTH_TOKEN|_SECRET|_TOKEN)$/;
/** Property names (case-insensitive suffix) that would carry a credential: `apiKey`, `accessToken`, `clientSecret`, `password`, ... */
const CREDENTIAL_PROPERTY = /(apikey|api_key|token|secret|password)$/i;
const PROTOCOLS = new Set(['anthropic', 'openai', 'openai-responses']);
const TOP_LEVEL_KEYS = new Set(['schemaVersion', 'agentEnv', 'agentModels', 'defaultAgentId', 'byokProfiles', 'defaultByokProfileId', 'mediaProviders']);
const PROFILE_KEYS = new Set(['id', 'label', 'protocol', 'baseUrl', 'model', 'apiVersion', 'requiresApiKey']);
const MEDIA_KEYS = new Set(['baseUrl', 'model']);
/** Record keys that would shadow Object.prototype members are refused even when they match the id grammar. */
const RESERVED_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isRecordId(key: string): boolean {
  return SECRET_ID_PATTERN.test(key) && !RESERVED_RECORD_KEYS.has(key);
}

class Reject {
  constructor(readonly error: 'invalid_settings' | 'settings_contains_secret', readonly path: string) {}
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** Own keys of a parsed object, including `__proto__` when JSON.parse produced it as an own property. */
function ownKeys(v: Record<string, unknown>): string[] {
  return Object.getOwnPropertyNames(v);
}

/** http(s), no userinfo, no query, no fragment, <= 512 chars. Userinfo/query/fragment can carry a key; everything else is a shape error. */
function checkUrl(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_URL) throw new Reject('invalid_settings', path);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Reject('invalid_settings', path);
  }
  if (url.username || url.password) throw new Reject('settings_contains_secret', path);
  // A base URL never needs `?key=` or `#token`; both are how a credential leaks past a key-name check.
  if (url.search || url.hash || value.includes('?') || value.includes('#')) throw new Reject('settings_contains_secret', path);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Reject('invalid_settings', path);
  return value;
}

function checkString(value: unknown, max: number, path: string, min = 0): string {
  if (typeof value !== 'string' || value.length < min || value.length > max) throw new Reject('invalid_settings', path);
  return value;
}

function validateAgentEnv(input: unknown): UserSettingsDoc['agentEnv'] {
  if (!isPlainObject(input)) throw new Reject('invalid_settings', 'agentEnv');
  const out: Record<string, Record<string, string>> = {};
  for (const agentId of ownKeys(input)) {
    const allow = Object.prototype.hasOwnProperty.call(AGENT_ENV_ALLOWLIST, agentId) ? AGENT_ENV_ALLOWLIST[agentId]! : null;
    if (!allow) throw new Reject('invalid_settings', `agentEnv.${agentId}`);
    const inner = input[agentId];
    if (!isPlainObject(inner)) throw new Reject('invalid_settings', `agentEnv.${agentId}`);
    const env: Record<string, string> = {};
    for (const key of ownKeys(inner)) {
      const path = `agentEnv.${agentId}.${key}`;
      if (!allow.includes(key)) {
        if (isSecretName(key) || CREDENTIAL_KEY_SUFFIX.test(key)) throw new Reject('settings_contains_secret', path);
        throw new Reject('invalid_settings', path);
      }
      const value = checkString(inner[key], MAX_ENV_VALUE, path);
      if (key.endsWith('_URL')) checkUrl(value, path);
      env[key] = value;
    }
    out[agentId] = env;
  }
  return out;
}

function validateAgentModels(input: unknown): UserSettingsDoc['agentModels'] {
  if (!isPlainObject(input)) throw new Reject('invalid_settings', 'agentModels');
  const keys = ownKeys(input);
  if (keys.length > MAX_RECORD_ENTRIES) throw new Reject('invalid_settings', 'agentModels');
  const out: Record<string, Record<string, unknown>> = {};
  for (const agentId of keys) {
    const path = `agentModels.${agentId}`;
    if (!isRecordId(agentId)) throw new Reject('invalid_settings', path);
    const prefs = input[agentId];
    if (!isPlainObject(prefs)) throw new Reject('invalid_settings', path);
    // Opaque to the hub, but re-serialised through a fresh object so no exotic key survives...
    const json = JSON.stringify(prefs);
    if (json.length > MAX_MODEL_PREFS_JSON) throw new Reject('invalid_settings', path);
    const clean = JSON.parse(json) as Record<string, unknown>;
    // ...and walked so a credential cannot hide under a prefs key at any depth (S7).
    rejectCredentialKeysDeep(clean, path);
    out[agentId] = clean;
  }
  return out;
}

/** Whether a key name is credential-shaped by any of the three rules the validator applies. */
function isCredentialKey(key: string): boolean {
  return isSecretName(key) || CREDENTIAL_KEY_SUFFIX.test(key) || CREDENTIAL_PROPERTY.test(key);
}

/** Rejects any credential-shaped key at any depth of an opaque subtree, reporting the dotted path. */
function rejectCredentialKeysDeep(value: unknown, path: string): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => rejectCredentialKeysDeep(item, `${path}[${index}]`));
    return;
  }
  if (!isPlainObject(value)) return;
  for (const key of ownKeys(value)) {
    const keyPath = `${path}.${key}`;
    if (isCredentialKey(key)) throw new Reject('settings_contains_secret', keyPath);
    rejectCredentialKeysDeep(value[key], keyPath);
  }
}

function validateProfiles(input: unknown): ByokProfile[] {
  if (!Array.isArray(input)) throw new Reject('invalid_settings', 'byokProfiles');
  if (input.length > MAX_PROFILES) throw new Reject('invalid_settings', 'byokProfiles');
  const seen = new Set<string>();
  return input.map((raw, index) => {
    const base = `byokProfiles[${index}]`;
    if (!isPlainObject(raw)) throw new Reject('invalid_settings', base);
    for (const key of ownKeys(raw)) {
      if (PROFILE_KEYS.has(key)) continue;
      // Anything outside the schema that looks like a credential is a leak attempt, not a typo.
      if (CREDENTIAL_PROPERTY.test(key)) throw new Reject('settings_contains_secret', `${base}.${key}`);
      throw new Reject('invalid_settings', `${base}.${key}`);
    }
    const id = checkString(raw.id, MAX_LABEL, `${base}.id`);
    if (!isRecordId(id) || seen.has(id)) throw new Reject('invalid_settings', `${base}.id`);
    seen.add(id);
    const label = checkString(raw.label, MAX_LABEL, `${base}.label`);
    if (typeof raw.protocol !== 'string' || !PROTOCOLS.has(raw.protocol)) throw new Reject('invalid_settings', `${base}.protocol`);
    const baseUrl = checkUrl(raw.baseUrl, `${base}.baseUrl`);
    const model = checkString(raw.model, MAX_MODEL, `${base}.model`);
    if (typeof raw.requiresApiKey !== 'boolean') throw new Reject('invalid_settings', `${base}.requiresApiKey`);
    const profile: ByokProfile = { id, label, protocol: raw.protocol as ByokProfile['protocol'], baseUrl, model, requiresApiKey: raw.requiresApiKey };
    if (raw.apiVersion !== undefined) profile.apiVersion = checkString(raw.apiVersion, MAX_API_VERSION, `${base}.apiVersion`);
    return profile;
  });
}

function validateMediaProviders(input: unknown): NonNullable<UserSettingsDoc['mediaProviders']> {
  if (!isPlainObject(input)) throw new Reject('invalid_settings', 'mediaProviders');
  const keys = ownKeys(input);
  if (keys.length > MAX_RECORD_ENTRIES) throw new Reject('invalid_settings', 'mediaProviders');
  const out: Record<string, { baseUrl?: string; model?: string }> = {};
  for (const providerId of keys) {
    const path = `mediaProviders.${providerId}`;
    if (!isRecordId(providerId)) throw new Reject('invalid_settings', path);
    const raw = input[providerId];
    if (!isPlainObject(raw)) throw new Reject('invalid_settings', path);
    const entry: { baseUrl?: string; model?: string } = {};
    for (const key of ownKeys(raw)) {
      if (MEDIA_KEYS.has(key)) continue;
      if (CREDENTIAL_PROPERTY.test(key)) throw new Reject('settings_contains_secret', `${path}.${key}`);
      throw new Reject('invalid_settings', `${path}.${key}`);
    }
    if (raw.baseUrl !== undefined) entry.baseUrl = checkUrl(raw.baseUrl, `${path}.baseUrl`);
    if (raw.model !== undefined) entry.model = checkString(raw.model, MAX_MODEL, `${path}.model`);
    out[providerId] = entry;
  }
  return out;
}

export function validateUserSettingsDoc(input: unknown): ValidateUserSettingsResult {
  try {
    if (!isPlainObject(input)) throw new Reject('invalid_settings', '$');
    for (const key of ownKeys(input)) {
      if (!TOP_LEVEL_KEYS.has(key)) throw new Reject('invalid_settings', key);
    }
    if (input.schemaVersion !== 1) throw new Reject('invalid_settings', 'schemaVersion');
    const doc: UserSettingsDoc = {
      schemaVersion: 1,
      agentEnv: validateAgentEnv(input.agentEnv ?? {}),
      agentModels: validateAgentModels(input.agentModels ?? {}),
      byokProfiles: validateProfiles(input.byokProfiles ?? []),
    };
    if (input.defaultAgentId !== undefined) doc.defaultAgentId = checkString(input.defaultAgentId, MAX_AGENT_ID, 'defaultAgentId');
    if (input.defaultByokProfileId !== undefined) {
      const id = checkString(input.defaultByokProfileId, MAX_LABEL, 'defaultByokProfileId');
      if (!doc.byokProfiles.some((p) => p.id === id)) throw new Reject('invalid_settings', 'defaultByokProfileId');
      doc.defaultByokProfileId = id;
    }
    if (input.mediaProviders !== undefined) doc.mediaProviders = validateMediaProviders(input.mediaProviders);
    const json = JSON.stringify(doc);
    if (json.length > MAX_SETTINGS_JSON) throw new Reject('invalid_settings', '$');
    return { ok: true, doc, json };
  } catch (error) {
    if (error instanceof Reject) return { ok: false, error: error.error, path: error.path };
    throw error;
  }
}

/** Keys-only projection for the `settings_put` audit row (`agentEnvKeys` as `agent.KEY`). */
export function settingsAuditDetails(doc: UserSettingsDoc, revision: number): { revision: number; byokProfileIds: string[]; agentEnvKeys: string[] } {
  const agentEnvKeys: string[] = [];
  for (const [agentId, env] of Object.entries(doc.agentEnv)) {
    for (const key of Object.keys(env)) agentEnvKeys.push(`${agentId}.${key}`);
  }
  return { revision, byokProfileIds: doc.byokProfiles.map((p) => p.id), agentEnvKeys };
}

