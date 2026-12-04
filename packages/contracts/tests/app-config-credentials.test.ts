// F10a — app-config credential masking primitives.
//
// The daemon never returns a stored `agentCliEnv` credential in plaintext
// over HTTP: it substitutes `od:masked:<tail>` and a client that echoes that
// placeholder back is asking the daemon to keep what it already holds. These
// helpers are the shared vocabulary for that round-trip; the daemon, web and
// CLI all consume them, so the contract is pinned here once.

import { describe, expect, it } from 'vitest';

import {
  CREDENTIAL_ENV_NAMES,
  MASKED_CREDENTIAL_PREFIX,
  isCredentialEnvName,
  maskAgentCliEnv,
  maskedCredentialPlaceholder,
  parseMaskedCredentialPlaceholder,
  restoreMaskedCredentials,
  type AgentCliEnvPrefs,
} from '../src/index.js';

describe('CREDENTIAL_ENV_NAMES', () => {
  it('names exactly the credential env keys of the three shipped agents', () => {
    expect([...CREDENTIAL_ENV_NAMES].sort()).toEqual([
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_AUTH_TOKEN',
      'CODEX_API_KEY',
      'CURSOR_API_KEY',
      'OPENAI_API_KEY',
    ]);
    expect(isCredentialEnvName('ANTHROPIC_BASE_URL')).toBe(false);
  });
});

describe('maskedCredentialPlaceholder', () => {
  it('keeps the last four characters only when the value is longer than 8', () => {
    expect(MASKED_CREDENTIAL_PREFIX).toBe('od:masked:');
    expect(maskedCredentialPlaceholder('sk-ant-abcdefk9Qz')).toBe('od:masked:k9Qz');
    expect(maskedCredentialPlaceholder('12345678')).toBe('od:masked:');
    expect(maskedCredentialPlaceholder('short')).toBe('od:masked:');
  });
});

describe('parseMaskedCredentialPlaceholder', () => {
  it('parses a well-formed placeholder into its tail', () => {
    expect(parseMaskedCredentialPlaceholder('od:masked:k9Qz')).toEqual({ tail: 'k9Qz' });
    expect(parseMaskedCredentialPlaceholder('od:masked:')).toEqual({ tail: '' });
  });

  it('is strict: anything that is not exactly a placeholder is a plaintext value', () => {
    for (const value of [
      '',
      'sk-x',
      'od:masked:toolong',
      'od:masked: x',
      // A user typing a new key after a stale placeholder must never be
      // read as "keep": it is a NEW plaintext key (which the daemon stores).
      'od:masked:k9Qzsk-new',
      42,
      undefined,
      null,
      { tail: 'k9Qz' },
    ]) {
      expect(parseMaskedCredentialPlaceholder(value)).toBeNull();
    }
  });
});

describe('maskAgentCliEnv', () => {
  it('masks credential keys and records their source, leaving other keys alone', () => {
    const env: AgentCliEnvPrefs = {
      claude: { ANTHROPIC_BASE_URL: 'u', ANTHROPIC_API_KEY: 'sk-12345678' },
    };
    const { agentCliEnv, credentialSource } = maskAgentCliEnv(env);
    expect(agentCliEnv).toEqual({
      claude: { ANTHROPIC_BASE_URL: 'u', ANTHROPIC_API_KEY: 'od:masked:5678' },
    });
    expect(credentialSource).toEqual({
      claude: { ANTHROPIC_API_KEY: 'app-config' },
    });
    // Never mutates its input.
    expect(env.claude?.ANTHROPIC_API_KEY).toBe('sk-12345678');
  });

  it('returns the same reference and no source map when nothing was masked', () => {
    const env: AgentCliEnvPrefs = { claude: { ANTHROPIC_BASE_URL: 'u' } };
    const result = maskAgentCliEnv(env);
    expect(result.agentCliEnv).toBe(env);
    expect(result.credentialSource).toBeUndefined();
  });

  it('passes undefined through', () => {
    expect(maskAgentCliEnv(undefined)).toEqual({
      agentCliEnv: undefined,
      credentialSource: undefined,
    });
  });

  it('skips prototype-polluting agent ids and non-object agent entries', () => {
    const env = JSON.parse(
      '{"__proto__":{"ANTHROPIC_API_KEY":"sk-12345678"},"constructor":{"OPENAI_API_KEY":"sk-x"},"claude":"nope","codex":{"OPENAI_API_KEY":"sk-12345678"}}',
    ) as AgentCliEnvPrefs;
    const { agentCliEnv, credentialSource } = maskAgentCliEnv(env);
    expect(Object.keys(credentialSource ?? {})).toEqual(['codex']);
    expect(agentCliEnv?.codex?.OPENAI_API_KEY).toBe('od:masked:5678');
    expect(Object.prototype.hasOwnProperty.call(agentCliEnv, '__proto__')).toBe(false);
  });
});

describe('restoreMaskedCredentials', () => {
  const stored: AgentCliEnvPrefs = {
    claude: { ANTHROPIC_BASE_URL: 'https://p1', ANTHROPIC_API_KEY: 'sk-real-1234' },
  };

  it('substitutes the stored value for a placeholder (tail mismatch tolerated)', () => {
    expect(
      restoreMaskedCredentials(
        { claude: { ANTHROPIC_BASE_URL: 'https://p2', ANTHROPIC_API_KEY: 'od:masked:zzzz' } },
        stored,
      ),
    ).toEqual({ claude: { ANTHROPIC_BASE_URL: 'https://p2', ANTHROPIC_API_KEY: 'sk-real-1234' } });
  });

  it('drops a placeholder that has nothing stored behind it, and the agent object if it empties', () => {
    expect(
      restoreMaskedCredentials(
        { codex: { OPENAI_API_KEY: 'od:masked:' }, claude: { ANTHROPIC_BASE_URL: 'u' } },
        stored,
      ),
    ).toEqual({ claude: { ANTHROPIC_BASE_URL: 'u' } });
    expect(restoreMaskedCredentials({ codex: { OPENAI_API_KEY: 'od:masked:' } }, undefined)).toEqual({});
  });

  it('passes plaintext and non-credential keys through, and returns the same reference when nothing changed', () => {
    const incoming = {
      claude: { ANTHROPIC_API_KEY: 'sk-new', ANTHROPIC_BASE_URL: 'od:masked:abcd' },
    };
    expect(restoreMaskedCredentials(incoming, stored)).toBe(incoming);
  });

  it('skips prototype-polluting agent ids and returns non-object input untouched', () => {
    const polluted = JSON.parse('{"__proto__":{"ANTHROPIC_API_KEY":"od:masked:1234"}}');
    expect(restoreMaskedCredentials(polluted, stored)).toBe(polluted);
    expect(({} as Record<string, unknown>).ANTHROPIC_API_KEY).toBeUndefined();
    for (const raw of ['string', 42, null, undefined, ['x']]) {
      expect(restoreMaskedCredentials(raw, stored)).toBe(raw);
    }
  });

  it('ignores a stored map whose agent entry is not an object', () => {
    const weird = JSON.parse('{"claude":"not-an-object"}') as AgentCliEnvPrefs;
    expect(
      restoreMaskedCredentials({ claude: { ANTHROPIC_API_KEY: 'od:masked:1234' } }, weird),
    ).toEqual({});
  });

  it('round-trips: masking then restoring reproduces the stored map', () => {
    const env: AgentCliEnvPrefs = {
      claude: { ANTHROPIC_BASE_URL: 'u', ANTHROPIC_API_KEY: 'sk-12345678', ANTHROPIC_AUTH_TOKEN: 'tok' },
      codex: { OPENAI_API_KEY: 'sk-openai-9999', CODEX_API_KEY: 'sk-codex-8888' },
    };
    expect(restoreMaskedCredentials(maskAgentCliEnv(env).agentCliEnv, env)).toEqual(env);
  });
});
