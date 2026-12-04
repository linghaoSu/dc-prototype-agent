import { afterEach, describe, expect, it } from 'vitest';

import {
  clearNativeHubAuthorizationState,
  markNativeHubAuthorizationExpired,
  readNativeHubControlApiContext,
  readNativeHubPublicApiContext,
} from '../../src/integrations/native-hub-context.js';

afterEach(() => clearNativeHubAuthorizationState());

describe('native Hub context', () => {

  it('requires an origin-only HTTP(S) URL and exposes public context without a key', () => {
    expect(readNativeHubControlApiContext({
      OD_HUB_URL: 'https://hub.test/path',
      OD_HUB_CONTROL_KEY: 'native-key',
    }, {})).toBeNull();
    expect(readNativeHubPublicApiContext({ OD_HUB_URL: 'https://hub.test' }, {}))
      .toEqual({ apiUrl: 'https://hub.test' });
  });

  it('expires only the rejected native key revision', () => {
    const first = { OD_HUB_URL: 'http://hub.test', OD_HUB_CONTROL_KEY: 'first-key' };
    markNativeHubAuthorizationExpired(first, {});
    expect(readNativeHubControlApiContext(first, {})).toBeNull();
    expect(readNativeHubControlApiContext({ ...first, OD_HUB_CONTROL_KEY: 'rotated-key' }, {}))
      .not.toBeNull();
  });
});
