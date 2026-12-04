import { describe, expect, it } from 'vitest';

import { assertTokenEncKeyPolicy, parseHubConfig } from '../src/server/config.js';

/** F11a §5: TOKEN_ENC_KEYS_PREVIOUS / HUB_REQUIRE_TOKEN_ENC_KEY parsing and the startup policy. */
const k1 = Buffer.alloc(32, 1).toString('base64');
const k2 = Buffer.alloc(32, 2).toString('base64');
const short = Buffer.alloc(16, 3).toString('base64');

describe('parseHubConfig: GitLab Workspace groups', () => {
  it('includes visible nested groups by default while preserving explicit filtering modes', () => {
    expect(parseHubConfig({}).workspaceGroupMode).toBe('include-subgroups');
    expect(parseHubConfig({ GITLAB_WORKSPACE_GROUP_MODE: 'top-level' }).workspaceGroupMode).toBe('top-level');
    expect(parseHubConfig({ GITLAB_WORKSPACE_GROUP_MODE: 'in-use-subgroups' }).workspaceGroupMode).toBe('in-use-subgroups');
  });
});

describe('parseHubConfig: TOKEN_ENC_KEYS_PREVIOUS', () => {
  it('parses a comma-separated list into 32-byte Buffers (trim, drop empties)', () => {
    const config = parseHubConfig({ TOKEN_ENC_KEY: k1, TOKEN_ENC_KEYS_PREVIOUS: ` ${k2} , ${k1},, ` });
    expect(config.tokenEncKeysPrevious).toHaveLength(2);
    expect(config.tokenEncKeysPrevious[0]!.equals(Buffer.alloc(32, 2))).toBe(true);
    // A duplicate of the current key is kept here; the cipher dedupes.
    expect(config.tokenEncKeysPrevious[1]!.equals(Buffer.alloc(32, 1))).toBe(true);
  });

  it('defaults to an empty list', () => {
    expect(parseHubConfig({ TOKEN_ENC_KEY: k1 }).tokenEncKeysPrevious).toEqual([]);
    expect(parseHubConfig({}).tokenEncKeysPrevious).toEqual([]);
  });

  it('names the failing entry by index, never by value', () => {
    let message = '';
    try {
      parseHubConfig({ TOKEN_ENC_KEY: k1, TOKEN_ENC_KEYS_PREVIOUS: `${k2},${short}` });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('TOKEN_ENC_KEYS_PREVIOUS');
    expect(message).toContain('entry 2');
    expect(message).not.toContain(short);
    expect(message).not.toContain(k2);
  });

  it('requires TOKEN_ENC_KEY when previous keys are given', () => {
    expect(() => parseHubConfig({ TOKEN_ENC_KEYS_PREVIOUS: k2 })).toThrow(/TOKEN_ENC_KEYS_PREVIOUS requires TOKEN_ENC_KEY/);
  });

  it('still rejects a malformed TOKEN_ENC_KEY', () => {
    expect(() => parseHubConfig({ TOKEN_ENC_KEY: short })).toThrow(/TOKEN_ENC_KEY must decode to exactly 32 bytes/);
  });
});

describe('parseHubConfig: HUB_REQUIRE_TOKEN_ENC_KEY', () => {
  it.each([['1', true], ['true', true], ['yes', true], ['TRUE', true], ['Yes', true], ['0', false], ['false', false], ['no', false], ['No', false]])(
    'parses %s -> %s', (raw, expected) => {
      expect(parseHubConfig({ HUB_REQUIRE_TOKEN_ENC_KEY: raw }).requireTokenEncKey).toBe(expected);
    },
  );

  it('rejects anything else', () => {
    expect(() => parseHubConfig({ HUB_REQUIRE_TOKEN_ENC_KEY: 'maybe' })).toThrow(/HUB_REQUIRE_TOKEN_ENC_KEY must be 1\/true\/yes or 0\/false\/no/);
  });

  it('defaults to true under NODE_ENV=production and false otherwise', () => {
    expect(parseHubConfig({ NODE_ENV: 'production' }).requireTokenEncKey).toBe(true);
    expect(parseHubConfig({ NODE_ENV: 'development' }).requireTokenEncKey).toBe(false);
    expect(parseHubConfig({}).requireTokenEncKey).toBe(false);
    // Explicit value wins over NODE_ENV.
    expect(parseHubConfig({ NODE_ENV: 'production', HUB_REQUIRE_TOKEN_ENC_KEY: '0' }).requireTokenEncKey).toBe(false);
  });
});

describe('assertTokenEncKeyPolicy', () => {
  it('parseHubConfig({}) does not throw on a missing key (http.ts default config path)', () => {
    expect(() => parseHubConfig({})).not.toThrow();
    expect(() => parseHubConfig({ NODE_ENV: 'production' })).not.toThrow();
  });

  it('throws iff requireTokenEncKey && !tokenEncKey, and tells the operator how to generate one', () => {
    expect(() => assertTokenEncKeyPolicy(parseHubConfig({}))).not.toThrow();
    expect(() => assertTokenEncKeyPolicy(parseHubConfig({ NODE_ENV: 'production', TOKEN_ENC_KEY: k1 }))).not.toThrow();
    expect(() => assertTokenEncKeyPolicy(parseHubConfig({ HUB_REQUIRE_TOKEN_ENC_KEY: '1', TOKEN_ENC_KEY: k1 }))).not.toThrow();
    let message = '';
    try {
      assertTokenEncKeyPolicy(parseHubConfig({ NODE_ENV: 'production' }));
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('TOKEN_ENC_KEY is required');
    expect(message).toContain('openssl rand -base64 32');
    expect(() => assertTokenEncKeyPolicy(parseHubConfig({ HUB_REQUIRE_TOKEN_ENC_KEY: 'yes' }))).toThrow(/TOKEN_ENC_KEY is required/);
  });
});

describe('parseHubConfig: HUB_CREDENTIAL_OWNER_SWEEP_MS', () => {
  it('defaults to one day, 0 turns it off, anything else must be a whole number >= 60000', () => {
    expect(parseHubConfig({}).credentialOwnerSweepMs).toBe(24 * 60 * 60 * 1000);
    expect(parseHubConfig({ HUB_CREDENTIAL_OWNER_SWEEP_MS: '0' }).credentialOwnerSweepMs).toBe(0);
    expect(parseHubConfig({ HUB_CREDENTIAL_OWNER_SWEEP_MS: '3600000' }).credentialOwnerSweepMs).toBe(3_600_000);
    expect(() => parseHubConfig({ HUB_CREDENTIAL_OWNER_SWEEP_MS: '1000' })).toThrow(/at least 60000/);
    expect(() => parseHubConfig({ HUB_CREDENTIAL_OWNER_SWEEP_MS: 'daily' })).toThrow(/whole number/);
  });
});
