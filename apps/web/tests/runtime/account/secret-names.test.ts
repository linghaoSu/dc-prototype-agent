import { describe, expect, it } from 'vitest';
import type { HubSettingsCatalog, HubUserSettingsDoc } from '@open-design/contracts';

import {
  credentialSetForAgent,
  expectedSecretNames,
  isValidProfileId,
  normalizeCatalogPrefixes,
  parseSecretName,
  secretDisplayLabel,
} from '../../../src/runtime/account/secret-names';
import { en } from '../../../src/i18n/locales/en';

const t = (key: keyof typeof en, vars?: Record<string, string | number>) =>
  en[key].replace(/\{(\w+)\}/g, (_, n: string) => String(vars?.[n] ?? `{${n}}`));

const catalog: HubSettingsCatalog = {
  fixed: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CODEX_API_KEY', 'OPENAI_API_KEY'],
  prefixes: ['BYOK_API_KEY:', 'MEDIA_API_KEY:'],
  idPattern: '^[a-z0-9-]{1,32}$',
};

describe('normalizeCatalogPrefixes', () => {
  it('strips the trailing colon the hub sends and tolerates a bare prefix', () => {
    expect(normalizeCatalogPrefixes(catalog)).toEqual(['BYOK_API_KEY', 'MEDIA_API_KEY']);
    expect(normalizeCatalogPrefixes({ ...catalog, prefixes: ['BYOK_API_KEY'] })).toEqual(['BYOK_API_KEY']);
    expect(normalizeCatalogPrefixes(null)).toEqual(['BYOK_API_KEY', 'MEDIA_API_KEY']);
  });
});

describe('parseSecretName', () => {
  it('classifies fixed, byok, media and unknown names', () => {
    expect(parseSecretName('ANTHROPIC_API_KEY', catalog)).toEqual({ kind: 'fixed' });
    expect(parseSecretName('BYOK_API_KEY:acme', catalog)).toEqual({ kind: 'byok', id: 'acme', prefix: 'BYOK_API_KEY' });
    expect(parseSecretName('MEDIA_API_KEY:eleven', catalog)).toEqual({ kind: 'media', id: 'eleven', prefix: 'MEDIA_API_KEY' });
    expect(parseSecretName('SOMETHING_ELSE', catalog)).toEqual({ kind: 'unknown' });
    expect(parseSecretName('OTHER:foo', catalog)).toEqual({ kind: 'unknown' });
  });
});

describe('secretDisplayLabel', () => {
  it('names the fixed credentials', () => {
    expect(secretDisplayLabel('ANTHROPIC_API_KEY', t, catalog)).toBe('Anthropic API key');
    expect(secretDisplayLabel('ANTHROPIC_AUTH_TOKEN', t, catalog)).toBe('Anthropic auth token');
    expect(secretDisplayLabel('CODEX_API_KEY', t, catalog)).toBe('Codex API key');
    expect(secretDisplayLabel('OPENAI_API_KEY', t, catalog)).toBe('OpenAI API key');
  });
  it('interpolates prefixed ids and falls back to the raw name', () => {
    expect(secretDisplayLabel('BYOK_API_KEY:acme', t, catalog)).toBe('BYOK key · acme');
    expect(secretDisplayLabel('MEDIA_API_KEY:eleven', t, catalog)).toBe('Media key · eleven');
    expect(secretDisplayLabel('WHATEVER', t, catalog)).toBe('WHATEVER');
  });
});

describe('credentialSetForAgent', () => {
  it('maps the hub-aware agents and nothing else', () => {
    expect(credentialSetForAgent('claude')).toEqual(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']);
    expect(credentialSetForAgent('codex')).toEqual(['CODEX_API_KEY', 'OPENAI_API_KEY']);
    expect(credentialSetForAgent('opencode')).toEqual([]);
    expect(credentialSetForAgent(null)).toEqual([]);
  });
});

describe('expectedSecretNames', () => {
  it('lists BYOK keys for profiles that require one plus the default agent set', () => {
    const settings: HubUserSettingsDoc = {
      schemaVersion: 1,
      agentEnv: {},
      agentModels: {},
      defaultAgentId: 'codex',
      byokProfiles: [
        { id: 'acme', label: 'Acme', protocol: 'anthropic', baseUrl: 'https://x', model: 'm', requiresApiKey: true },
        { id: 'free', label: 'Free', protocol: 'openai', baseUrl: 'https://y', model: 'm', requiresApiKey: false },
      ],
    };
    expect(expectedSecretNames(settings)).toEqual(['BYOK_API_KEY:acme', 'CODEX_API_KEY', 'OPENAI_API_KEY']);
    expect(expectedSecretNames(null)).toEqual([]);
  });
});

describe('isValidProfileId', () => {
  it('uses the catalog pattern and falls back to the contracts pattern', () => {
    expect(isValidProfileId('acme-1', catalog)).toBe(true);
    expect(isValidProfileId('Acme', catalog)).toBe(false);
    expect(isValidProfileId('acme', { ...catalog, idPattern: '^[a-z]{2}$' })).toBe(false);
    expect(isValidProfileId('ab', { ...catalog, idPattern: '^[a-z]{2}$' })).toBe(true);
    expect(isValidProfileId('acme', { ...catalog, idPattern: '[' })).toBe(true);
    expect(isValidProfileId('a'.repeat(33), null)).toBe(false);
  });
});
