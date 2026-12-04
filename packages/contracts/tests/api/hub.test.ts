import { describe, expect, it } from 'vitest';
import { parseNativeHubCapabilities } from '../../src/api/hub.js';

const discovery = () => ({ schemaVersion: 1, protocol: 'design-loom-hub', capabilities: ['gitlab-authority-v1'], workspaceHeader: 'x-design-loom-workspace-id', invocationSourceHeader: 'x-design-loom-invocation-source', authentication: { gitlab: true, controlKeys: true } });

describe('native Hub capability discovery', () => {
  it('accepts native transport and ignores future capability names safely', () => {
    const value = { ...discovery(), capabilities: ['gitlab-authority-v1', 'future-v2'] };
    expect(parseNativeHubCapabilities(value)).toEqual(value);
  });
  it.each([null, [], {}, { ...discovery(), schemaVersion: 2 }, { ...discovery(), protocol: 'unsupported' }, { ...discovery(), workspaceHeader: 'x-unsupported-workspace-id' }, { ...discovery(), invocationSourceHeader: 'x-unsupported-invocation-source' }, { ...discovery(), capabilities: ['gitlab-authority-v1', 'gitlab-authority-v1'] }, { ...discovery(), capabilities: ['bad cap'] }, { ...discovery(), authentication: { gitlab: 'true', controlKeys: true } }, { ...discovery(), authentication: { gitlab: true, controlKeys: false } }])('rejects malformed or incompatible discovery %#', (value) => {
    expect(parseNativeHubCapabilities(value)).toBeNull();
  });
  it('keeps returned data independent from the untrusted input', () => {
    const value = discovery();
    const parsed = parseNativeHubCapabilities(value)!;
    value.capabilities.push('future-v2');
    value.authentication.gitlab = false;
    expect(parsed.capabilities).toEqual(['gitlab-authority-v1']);
    expect(parsed.authentication.gitlab).toBe(true);
  });
});
