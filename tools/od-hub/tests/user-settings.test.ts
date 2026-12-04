import { describe, expect, it } from 'vitest';

import { FIXED_SECRET_NAMES } from '../src/server/secret-names.js';
import {
  AGENT_ENV_ALLOWLIST,
  DEFAULT_USER_SETTINGS,
  MAX_SETTINGS_JSON,
  validateUserSettingsDoc,
} from '../src/server/user-settings.js';

/** F11a §6.B: non-secret settings document validation (S7: no secret ever sits in the doc). */
const profile = (id: string, extra: Record<string, unknown> = {}) => ({
  id, label: `Profile ${id}`, protocol: 'anthropic', baseUrl: 'https://api.example.test/v1', model: 'claude-x', requiresApiKey: true, ...extra,
});

function fail(input: unknown): { error: string; path: string } {
  const out = validateUserSettingsDoc(input);
  if (out.ok) throw new Error(`expected rejection, got ${out.json}`);
  return { error: out.error, path: out.path };
}

describe('validateUserSettingsDoc', () => {
  it('validates the default document and round-trips it as canonical JSON', () => {
    const out = validateUserSettingsDoc(DEFAULT_USER_SETTINGS);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.doc).toEqual({ schemaVersion: 1, agentEnv: {}, agentModels: {}, byokProfiles: [] });
    expect(out.json).toBe(JSON.stringify(out.doc));
    expect(MAX_SETTINGS_JSON).toBe(32768);
  });

  it('accepts a full valid document with every optional section', () => {
    const out = validateUserSettingsDoc({
      schemaVersion: 1,
      agentEnv: { claude: { ANTHROPIC_BASE_URL: 'https://proxy.example.test' }, codex: { OPENAI_BASE_URL: 'http://localhost:1234/v1' } },
      agentModels: { claude: { model: 'opus', effort: 'high' } },
      defaultAgentId: 'claude',
      byokProfiles: [profile('acme'), profile('other', { protocol: 'openai-responses', apiVersion: '2024-01', requiresApiKey: false })],
      defaultByokProfileId: 'acme',
      mediaProviders: { fal: { baseUrl: 'https://fal.example.test', model: 'flux' }, empty: {} },
    });
    expect(out.ok).toBe(true);
  });

  it('rejects non-objects, wrong schemaVersion, and unknown top-level keys with a path', () => {
    expect(fail(null)).toEqual({ error: 'invalid_settings', path: '$' });
    expect(fail([])).toEqual({ error: 'invalid_settings', path: '$' });
    expect(fail('x')).toEqual({ error: 'invalid_settings', path: '$' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, schemaVersion: 2 })).toEqual({ error: 'invalid_settings', path: 'schemaVersion' });
    expect(fail({ agentEnv: {}, agentModels: {}, byokProfiles: [] })).toEqual({ error: 'invalid_settings', path: 'schemaVersion' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, bogus: 1 })).toEqual({ error: 'invalid_settings', path: 'bogus' });
  });

  it('flags credential-looking agentEnv keys as settings_contains_secret with the dotted path', () => {
    expect(fail({ ...DEFAULT_USER_SETTINGS, agentEnv: { claude: { ANTHROPIC_API_KEY: 'sk-x' } } }))
      .toEqual({ error: 'settings_contains_secret', path: 'agentEnv.claude.ANTHROPIC_API_KEY' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, agentEnv: { codex: { MY_SECRET: 'x' } } }))
      .toEqual({ error: 'settings_contains_secret', path: 'agentEnv.codex.MY_SECRET' });
    // Non-credential but not allowlisted: a plain shape error.
    expect(fail({ ...DEFAULT_USER_SETTINGS, agentEnv: { claude: { CLAUDE_BIN: '/x' } } }))
      .toEqual({ error: 'invalid_settings', path: 'agentEnv.claude.CLAUDE_BIN' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, agentEnv: { gemini: {} } })).toEqual({ error: 'invalid_settings', path: 'agentEnv.gemini' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, agentEnv: { claude: { ANTHROPIC_BASE_URL: 7 } } })).toEqual({ error: 'invalid_settings', path: 'agentEnv.claude.ANTHROPIC_BASE_URL' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, agentEnv: [] })).toEqual({ error: 'invalid_settings', path: 'agentEnv' });
  });

  it('rejects _URL values that are not http(s) or that carry userinfo', () => {
    expect(fail({ ...DEFAULT_USER_SETTINGS, agentEnv: { claude: { ANTHROPIC_BASE_URL: 'https://u:p@x' } } }))
      .toEqual({ error: 'settings_contains_secret', path: 'agentEnv.claude.ANTHROPIC_BASE_URL' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, agentEnv: { claude: { ANTHROPIC_BASE_URL: 'https://user@x.test' } } }))
      .toEqual({ error: 'settings_contains_secret', path: 'agentEnv.claude.ANTHROPIC_BASE_URL' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, agentEnv: { claude: { ANTHROPIC_BASE_URL: 'ftp://x.test' } } }))
      .toEqual({ error: 'invalid_settings', path: 'agentEnv.claude.ANTHROPIC_BASE_URL' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, agentEnv: { claude: { ANTHROPIC_BASE_URL: 'not a url' } } }))
      .toEqual({ error: 'invalid_settings', path: 'agentEnv.claude.ANTHROPIC_BASE_URL' });
  });

  it('rejects _URL values that carry a query or fragment (a base URL never needs them; both smuggle keys)', () => {
    expect(fail({ ...DEFAULT_USER_SETTINGS, agentEnv: { claude: { ANTHROPIC_BASE_URL: 'https://x/?key=sk-abc' } } }))
      .toEqual({ error: 'settings_contains_secret', path: 'agentEnv.claude.ANTHROPIC_BASE_URL' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, agentEnv: { claude: { ANTHROPIC_BASE_URL: 'https://x/#sk-abc' } } }))
      .toEqual({ error: 'settings_contains_secret', path: 'agentEnv.claude.ANTHROPIC_BASE_URL' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, agentEnv: { claude: { ANTHROPIC_BASE_URL: 'https://x/?' } } }))
      .toEqual({ error: 'settings_contains_secret', path: 'agentEnv.claude.ANTHROPIC_BASE_URL' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, byokProfiles: [profile('acme', { baseUrl: 'https://x.test/v1?api_key=sk' })] }))
      .toEqual({ error: 'settings_contains_secret', path: 'byokProfiles[0].baseUrl' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, mediaProviders: { fal: { baseUrl: 'https://x.test/#tok' } } }))
      .toEqual({ error: 'settings_contains_secret', path: 'mediaProviders.fal.baseUrl' });
    expect(validateUserSettingsDoc({ ...DEFAULT_USER_SETTINGS, agentEnv: { claude: { ANTHROPIC_BASE_URL: 'https://x.test/v1/' } } }).ok).toBe(true);
  });

  it('S7: rejects credential-shaped keys at any depth of agentModels prefs with the dotted path', () => {
    expect(fail({ ...DEFAULT_USER_SETTINGS, agentModels: { claude: { ANTHROPIC_API_KEY: 'sk-abc' } } }))
      .toEqual({ error: 'settings_contains_secret', path: 'agentModels.claude.ANTHROPIC_API_KEY' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, agentModels: { claude: { apiKey: 'sk-abc' } } }))
      .toEqual({ error: 'settings_contains_secret', path: 'agentModels.claude.apiKey' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, agentModels: { claude: { nested: { ANTHROPIC_API_KEY: 'sk-abc' } } } }))
      .toEqual({ error: 'settings_contains_secret', path: 'agentModels.claude.nested.ANTHROPIC_API_KEY' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, agentModels: { claude: { list: [{ accessToken: 'x' }] } } }))
      .toEqual({ error: 'settings_contains_secret', path: 'agentModels.claude.list[0].accessToken' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, agentModels: { codex: { MY_SECRET: 1 } } }))
      .toEqual({ error: 'settings_contains_secret', path: 'agentModels.codex.MY_SECRET' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, agentModels: { codex: { Password: 'x' } } }))
      .toEqual({ error: 'settings_contains_secret', path: 'agentModels.codex.Password' });
    // The daemon's real AgentModelPrefs shape is untouched.
    expect(validateUserSettingsDoc({ ...DEFAULT_USER_SETTINGS, agentModels: { claude: { model: 'claude-x', reasoning: 'high', serviceTier: 'auto' } } }).ok).toBe(true);
  });

  it('validates agentModels as an opaque record keyed by id', () => {
    expect(fail({ ...DEFAULT_USER_SETTINGS, agentModels: { 'Bad Id': {} } })).toEqual({ error: 'invalid_settings', path: 'agentModels.Bad Id' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, agentModels: { claude: 'x' } })).toEqual({ error: 'invalid_settings', path: 'agentModels.claude' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, agentModels: { claude: [] } })).toEqual({ error: 'invalid_settings', path: 'agentModels.claude' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, agentModels: { claude: { big: 'x'.repeat(8 * 1024) } } })).toEqual({ error: 'invalid_settings', path: 'agentModels.claude' });
    const many = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`a${i}`, {}]));
    expect(fail({ ...DEFAULT_USER_SETTINGS, agentModels: many })).toEqual({ error: 'invalid_settings', path: 'agentModels' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, agentModels: [] })).toEqual({ error: 'invalid_settings', path: 'agentModels' });
  });

  it('validates defaultAgentId', () => {
    expect(fail({ ...DEFAULT_USER_SETTINGS, defaultAgentId: 7 })).toEqual({ error: 'invalid_settings', path: 'defaultAgentId' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, defaultAgentId: 'a'.repeat(65) })).toEqual({ error: 'invalid_settings', path: 'defaultAgentId' });
    expect(validateUserSettingsDoc({ ...DEFAULT_USER_SETTINGS, defaultAgentId: 'a'.repeat(64) }).ok).toBe(true);
  });

  it('rejects secret-looking byokProfiles properties, duplicate ids, dangling defaults, and 33 profiles', () => {
    expect(fail({ ...DEFAULT_USER_SETTINGS, byokProfiles: [profile('acme', { apiKey: 'sk' })] }))
      .toEqual({ error: 'settings_contains_secret', path: 'byokProfiles[0].apiKey' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, byokProfiles: [profile('acme'), profile('b', { Token: 'x' })] }))
      .toEqual({ error: 'settings_contains_secret', path: 'byokProfiles[1].Token' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, byokProfiles: [profile('acme', { SECRET: 'x' })] }))
      .toEqual({ error: 'settings_contains_secret', path: 'byokProfiles[0].SECRET' });
    // Suffix match, case-insensitive: accessToken / clientSecret / api_key / password.
    expect(fail({ ...DEFAULT_USER_SETTINGS, byokProfiles: [profile('acme', { accessToken: 'x' })] }))
      .toEqual({ error: 'settings_contains_secret', path: 'byokProfiles[0].accessToken' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, byokProfiles: [profile('acme', { client_secret: 'x' })] }))
      .toEqual({ error: 'settings_contains_secret', path: 'byokProfiles[0].client_secret' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, byokProfiles: [profile('acme', { api_key: 'x' })] }))
      .toEqual({ error: 'settings_contains_secret', path: 'byokProfiles[0].api_key' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, byokProfiles: [profile('acme', { PASSWORD: 'x' })] }))
      .toEqual({ error: 'settings_contains_secret', path: 'byokProfiles[0].PASSWORD' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, mediaProviders: { fal: { authToken: 'x' } } }))
      .toEqual({ error: 'settings_contains_secret', path: 'mediaProviders.fal.authToken' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, byokProfiles: [profile('acme'), profile('acme')] }))
      .toEqual({ error: 'invalid_settings', path: 'byokProfiles[1].id' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, byokProfiles: [profile('acme')], defaultByokProfileId: 'ghost' }))
      .toEqual({ error: 'invalid_settings', path: 'defaultByokProfileId' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, byokProfiles: Array.from({ length: 33 }, (_, i) => profile(`p${i}`)) }))
      .toEqual({ error: 'invalid_settings', path: 'byokProfiles' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, byokProfiles: [profile('acme', { baseUrl: 'https://u:p@x.test' })] }))
      .toEqual({ error: 'settings_contains_secret', path: 'byokProfiles[0].baseUrl' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, byokProfiles: [profile('acme', { protocol: 'grpc' })] }))
      .toEqual({ error: 'invalid_settings', path: 'byokProfiles[0].protocol' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, byokProfiles: [profile('Bad')] })).toEqual({ error: 'invalid_settings', path: 'byokProfiles[0].id' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, byokProfiles: [profile('acme', { requiresApiKey: 'yes' })] })).toEqual({ error: 'invalid_settings', path: 'byokProfiles[0].requiresApiKey' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, byokProfiles: [profile('acme', { unknown: 1 })] })).toEqual({ error: 'invalid_settings', path: 'byokProfiles[0].unknown' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, byokProfiles: [profile('acme', { label: 'l'.repeat(65) })] })).toEqual({ error: 'invalid_settings', path: 'byokProfiles[0].label' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, byokProfiles: [profile('acme', { apiVersion: 'v'.repeat(33) })] })).toEqual({ error: 'invalid_settings', path: 'byokProfiles[0].apiVersion' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, byokProfiles: {} })).toEqual({ error: 'invalid_settings', path: 'byokProfiles' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, byokProfiles: [profile('acme')], defaultByokProfileId: 3 })).toEqual({ error: 'invalid_settings', path: 'defaultByokProfileId' });
  });

  it('validates mediaProviders', () => {
    expect(fail({ ...DEFAULT_USER_SETTINGS, mediaProviders: { 'X': {} } })).toEqual({ error: 'invalid_settings', path: 'mediaProviders.X' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, mediaProviders: { fal: { baseUrl: 'https://u:p@x.test' } } })).toEqual({ error: 'settings_contains_secret', path: 'mediaProviders.fal.baseUrl' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, mediaProviders: { fal: { model: 'm'.repeat(129) } } })).toEqual({ error: 'invalid_settings', path: 'mediaProviders.fal.model' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, mediaProviders: { fal: { apiKey: 'x' } } })).toEqual({ error: 'settings_contains_secret', path: 'mediaProviders.fal.apiKey' });
    expect(fail({ ...DEFAULT_USER_SETTINGS, mediaProviders: { fal: { other: 'x' } } })).toEqual({ error: 'invalid_settings', path: 'mediaProviders.fal.other' });
    const many = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`m${i}`, {}]));
    expect(fail({ ...DEFAULT_USER_SETTINGS, mediaProviders: many })).toEqual({ error: 'invalid_settings', path: 'mediaProviders' });
  });

  it('rejects a document over 32 KiB with path $', () => {
    const models = Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`a${i}`, { blob: 'x'.repeat(2000) }]));
    expect(fail({ ...DEFAULT_USER_SETTINGS, agentModels: models })).toEqual({ error: 'invalid_settings', path: '$' });
  });

  it('never lets __proto__ survive: rejected as an unknown key; a valid doc has a clean prototype', () => {
    const polluted = JSON.parse('{"__proto__":{"polluted":1},"schemaVersion":1,"agentEnv":{},"agentModels":{},"byokProfiles":[]}') as unknown;
    expect(fail(polluted)).toEqual({ error: 'invalid_settings', path: '__proto__' });
    expect('polluted' in {}).toBe(false);
    const out = validateUserSettingsDoc(JSON.parse(JSON.stringify(DEFAULT_USER_SETTINGS)) as unknown);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(Object.getPrototypeOf(out.doc)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(out.doc.agentEnv)).toBe(Object.prototype);
    expect(fail({ ...DEFAULT_USER_SETTINGS, agentModels: JSON.parse('{"constructor":{}}') })).toEqual({ error: 'invalid_settings', path: 'agentModels.constructor' });
  });

  it('keeps the allowlist disjoint from the fixed secret names', () => {
    const fixed = new Set<string>(FIXED_SECRET_NAMES);
    for (const keys of Object.values(AGENT_ENV_ALLOWLIST)) {
      for (const key of keys) expect(fixed.has(key)).toBe(false);
    }
    expect(Object.keys(AGENT_ENV_ALLOWLIST).sort()).toEqual(['claude', 'codex']);
  });
});
