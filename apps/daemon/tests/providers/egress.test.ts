import { describe, expect, it } from 'vitest';

import { providerFetchFromEnv } from '../../src/services/providers/egress.js';

describe('provider egress fetch', () => {
  it('is the built-in fetch unless OD_PROVIDER_HTTPS_PROXY is set', () => {
    expect(providerFetchFromEnv({})).toBeUndefined();
    expect(typeof providerFetchFromEnv({ OD_PROVIDER_HTTPS_PROXY: 'http://design-loom-egress:3128' })).toBe('function');
  });

  it('refuses a proxy URL that is not a credential-free http CONNECT proxy', () => {
    expect(() => providerFetchFromEnv({ OD_PROVIDER_HTTPS_PROXY: 'http://user:pw@egress:3128' })).toThrow(/credential-free/u);
    expect(() => providerFetchFromEnv({ OD_PROVIDER_HTTPS_PROXY: 'socks5h://egress:1080' })).toThrow(/credential-free/u);
  });
});
