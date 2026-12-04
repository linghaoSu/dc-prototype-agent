// Regression: under Kubernetes isolation the connection test (and every other
// `resolveAgentLaunch` caller outside detection) must resolve an agent from the
// image manifest, not from the daemon host's PATH. Observed on a real
// multi-user deployment: the daemon image ships no agent CLIs, so the
// onboarding "Test" button for OpenCode / Copilot returned
// `agent_not_installed` although `/od/image-manifest.json` listed both.
import { afterEach, describe, expect, it, vi } from 'vitest';

import { resolveAgentLaunch, resolveHostAgentLaunch } from '../../src/runtimes/launch.js';
import { setRuntimeProbeTransport } from '../../src/runtimes/detection.js';
import { getAgentDef } from '../../src/runtimes/registry.js';
import { testAgentConnection } from '../../src/connectionTest.js';
import type { RuntimeAgentDef } from '../../src/runtimes/types.js';

const IMAGE_MANIFEST = {
  schema: 1,
  agents: {
    opencode: { bin: 'opencode', version: '1.2.15' },
    copilot: { bin: 'copilot', version: '1.0.83' },
  },
} as const;

/** Mirrors `kubernetes.ts#resolveAgentLaunch`: the manifest is the only source. */
function manifestTransport() {
  return {
    resolveLaunch: vi.fn((def: RuntimeAgentDef) => {
      const entry = IMAGE_MANIFEST.agents[def.id as keyof typeof IMAGE_MANIFEST.agents];
      const bin = entry?.bin ?? null;
      return {
        configuredOverridePath: null,
        pathResolvedPath: bin,
        selectedPath: bin,
        launchPath: bin,
        launchKind: 'selected' as const,
        childPathPrepend: [],
        diagnostic: bin ? null : `${def.id} is not present in the agent image manifest`,
      };
    }),
    exec: vi.fn(async () => ({ stdout: '', stderr: '' })),
    hideAgentImageUnsupported: true,
  };
}

describe('resolveAgentLaunch under an installed probe transport', () => {
  afterEach(() => setRuntimeProbeTransport(null));

  it('an agent absent from the manifest still resolves to null through the transport', () => {
    setRuntimeProbeTransport(manifestTransport());
    const launch = resolveAgentLaunch(getAgentDef('codex')!, {});
    expect(launch.launchPath).toBeNull();
    expect(launch.diagnostic).toContain('not present in the agent image manifest');
  });
});
