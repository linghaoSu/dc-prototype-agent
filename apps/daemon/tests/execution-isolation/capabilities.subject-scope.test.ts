// F13c §4 — capabilities/detection key by execution-isolation subject, and the
// detection probe transport delegates to the isolation implementation when set.
import { afterEach, describe, expect, it, vi } from 'vitest';

import { capabilityCacheKey, rememberAgentCapabilities, agentCapabilitiesFor, forgetAgentCapabilities } from '../../src/runtimes/capabilities.js';
import { setRuntimeProbeTransport, __probeTransportForTests } from '../../src/runtimes/detection.js';
import { execAgentFile } from '../../src/runtimes/invocation.js';

describe('capabilityCacheKey subject scope', () => {
  afterEach(() => forgetAgentCapabilities('claude'));

  it('differs across subject scopes and equals the F11c key when scope is empty', () => {
    const env = { CLAUDE_CONFIG_DIR: '/u/a/claude' };
    expect(capabilityCacheKey('claude', env)).toBe(capabilityCacheKey('claude', env, ''));
    expect(capabilityCacheKey('claude', env, 'container:sha256:a')).not.toBe(capabilityCacheKey('claude', env));
    expect(capabilityCacheKey('claude', env, 'container:sha256:a')).not.toBe(capabilityCacheKey('claude', env, 'container:sha256:b'));
    // the OD_ISOLATION_SUBJECT env entry alone also separates keys (run-seam merge)
    expect(capabilityCacheKey('claude', { ...env, OD_ISOLATION_SUBJECT: 'sha256:a' })).not.toBe(capabilityCacheKey('claude', env));
  });

  it('rememberAgentCapabilities / agentCapabilitiesFor honour the scope', () => {
    rememberAgentCapabilities('claude', { addDir: true } as any, {}, 'container:x');
    expect(agentCapabilitiesFor('claude', {}, 'container:x')).toEqual({ addDir: true });
    // exact lookup for another scope misses; falls back to latest (documented F11c behaviour)
    rememberAgentCapabilities('claude', { addDir: false } as any, {}, 'container:y');
    expect(agentCapabilitiesFor('claude', {}, 'container:x')).toEqual({ addDir: true });
    expect(agentCapabilitiesFor('claude', {}, 'container:y')).toEqual({ addDir: false });
  });
});

describe('runtime probe transport', () => {
  afterEach(() => setRuntimeProbeTransport(null));

  it('execAgentFile uses the injected executor when set and the transport is what detection reads', async () => {
    const executor = vi.fn(async () => ({ stdout: 'v1', stderr: '' }));
    const result = await execAgentFile('claude', ['--version'], { executor } as any);
    expect(result.stdout).toBe('v1');
    expect(executor).toHaveBeenCalledWith('claude', ['--version'], expect.objectContaining({}));
    const transport = { resolveLaunch: vi.fn(), exec: vi.fn(async () => ({ stdout: '', stderr: '' })) };
    setRuntimeProbeTransport(transport as any);
    expect(__probeTransportForTests()).toBe(transport);
    setRuntimeProbeTransport(null);
    expect(__probeTransportForTests()).toBeNull();
  });
});
