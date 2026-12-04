import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  OD_NEXT_RUNTIME_CAPABILITY_EVIDENCE_V1_SCHEMA,
  RuntimeCapabilityFixtureManifestV1Schema,
  type RuntimeCapabilityFixtureManifestV1,
  type RuntimeCapabilityRegistryEntryV1,
} from '@open-design/contracts';
import {
  CODEX_0_147_0_BEST_EFFORT_MANIFEST,
  CLAUDE_2_1_233_BEST_EFFORT_MANIFEST,
  OD_NEXT_RUNTIME_CAPABILITY_REGISTRY,
  OD_NEXT_RUNTIME_CAPABILITY_FIXTURE_MANIFESTS,
  OD_NEXT_RUNTIME_PATH_DESCRIPTORS,
  evaluateOdNextExecutionEligibility,
  hashRuntimeCapabilityFixtureManifestV1,
  resolveBundledOdNextRuntimeCapability,
  resolveOdNextRuntimeCapability,
} from '../../src/runtimes/od-next-capability-gate.js';
import { getAgentDef } from '../../src/runtimes/registry.js';

const fixtureDir = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'fixtures',
  'od-next-runtime-capabilities',
);

function readFixture(name: typeof fixtureFiles[number]): RuntimeCapabilityFixtureManifestV1 {
  return RuntimeCapabilityFixtureManifestV1Schema.parse(
    JSON.parse(readFileSync(join(fixtureDir, name), 'utf8')),
  );
}

function collectObjectKeys(value: unknown, keys: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) collectObjectKeys(item, keys);
  } else if (value && typeof value === 'object') {
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      keys.push(key);
      collectObjectKeys(nested, keys);
    }
  }
  return keys;
}

function resolutionInput(manifest: RuntimeCapabilityFixtureManifestV1) {
  return {
    agentId: manifest.agentId,
    agentCliVersion: 'test-cli/1.2.3',
    fixtureVersion: manifest.fixtureVersion,
    fixtureManifest: manifest,
    capturedAt: 1,
    ...(manifest.runtimeCompanionName
      ? {
          runtimeCompanionName: manifest.runtimeCompanionName,
          runtimeCompanionVersion: 'test-companion/4.5.6',
        }
      : {}),
  };
}

function syntheticManifest(
  manifest: RuntimeCapabilityFixtureManifestV1,
): RuntimeCapabilityFixtureManifestV1 {
  return RuntimeCapabilityFixtureManifestV1Schema.parse({
    ...manifest,
    agentCliVersion: 'test-cli/1.2.3',
    ...(manifest.runtimeCompanionName
      ? { runtimeCompanionVersion: 'test-companion/4.5.6' }
      : {}),
    provenance: {
      kind: 'test_synthetic',
      reason: 'deterministic exact tuple gate test',
    },
  });
}

function syntheticEntry(
  manifest: RuntimeCapabilityFixtureManifestV1,
): RuntimeCapabilityRegistryEntryV1 {
  return {
    runtimePath: manifest.runtimePath,
    agentId: manifest.agentId,
    recordedAgentCliVersion: manifest.agentCliVersion ?? 'test-cli/1.2.3',
    runtimeAdapterVersion: manifest.runtimeAdapterVersion,
    ...(manifest.runtimeCompanionName
      ? {
          recordedRuntimeCompanionName: manifest.runtimeCompanionName,
          recordedRuntimeCompanionVersion: manifest.runtimeCompanionVersion,
        }
      : {}),
    fixtureVersion: manifest.fixtureVersion,
    fixtureHash: hashRuntimeCapabilityFixtureManifestV1(manifest),
    evidence: {
      schema: OD_NEXT_RUNTIME_CAPABILITY_EVIDENCE_V1_SCHEMA,
      source: 'test_synthetic',
      nativeSessionContinuation: { support: 'advertised', evidenceLevel: 'L0' },
      nativeSubagents: { support: 'advertised', evidenceLevel: 'L1' },
      caseResults: manifest.cases.map(({ id }) => ({ id, outcome: 'passed' })),
    },
  };
}

const fixtureFiles = [
  'codex.contract.json',
  'claude-code.contract.json',
  'native-opencode.contract.json',
] as const;

describe('OD Next runtime capability gate', () => {
  it('binds initial path descriptors to existing runtime definitions without changing detection', () => {
    for (const descriptor of OD_NEXT_RUNTIME_PATH_DESCRIPTORS) {
      expect(getAgentDef(descriptor.agentId)?.id).toBe(descriptor.agentId);
    }
  });

  it('uses the Claude 2.1.233 replay as provenance without pinning admission to that version', () => {
    const seed = JSON.parse(readFileSync(
      join(fixtureDir, 'claude-2.1.233.sanitized-real-seed.json'),
      'utf8',
    )) as {
      recordingDigest: string;
      cases: Array<{ caseId: string; outcome: string }>;
    };
    const digest = `sha256:${createHash('sha256')
      .update(JSON.stringify(seed.cases), 'utf8')
      .digest('hex')}`;
    expect(seed.recordingDigest).toBe(digest);
    expect(seed.cases.map(({ caseId }) => caseId)).toEqual(
      CLAUDE_2_1_233_BEST_EFFORT_MANIFEST.cases.map(({ id }) => id),
    );
    expect(seed.cases.every(({ outcome }) => outcome === 'passed')).toBe(true);
    expect(CLAUDE_2_1_233_BEST_EFFORT_MANIFEST.provenance).toMatchObject({
      kind: 'sanitized_real',
      evidenceReview: 'open_design_best_effort',
      recordingDigest: digest,
    });

    const exact = resolveOdNextRuntimeCapability({
      agentId: 'claude',
      agentCliVersion: '2.1.233 (Claude Code)',
      fixtureVersion: CLAUDE_2_1_233_BEST_EFFORT_MANIFEST.fixtureVersion,
      fixtureManifest: CLAUDE_2_1_233_BEST_EFFORT_MANIFEST,
      capturedAt: 1,
    });
    expect(exact).toMatchObject({
      tupleMatched: true,
      reason: 'capability_resolved',
      snapshot: {
        agentCliVersion: '2.1.233 (Claude Code)',
        recordedAgentCliVersion: '2.1.233 (Claude Code)',
        nativeSessionContinuation: { support: 'verified' },
        nativeSubagents: { support: 'verified', evidenceLevel: 'L2' },
      },
    });
    expect(resolveOdNextRuntimeCapability({
      agentId: 'claude',
      agentCliVersion: '2.2.0-alpha.1 (Claude Code)',
      fixtureVersion: CLAUDE_2_1_233_BEST_EFFORT_MANIFEST.fixtureVersion,
      fixtureManifest: CLAUDE_2_1_233_BEST_EFFORT_MANIFEST,
      capturedAt: 1,
    })).toMatchObject({
      reason: 'capability_resolved',
      snapshot: {
        agentCliVersion: '2.2.0-alpha.1 (Claude Code)',
        recordedAgentCliVersion: '2.1.233 (Claude Code)',
      },
    });
  });

  it('admits prerelease and unknown Codex versions through the reviewed adapter contract', () => {
    const seed = JSON.parse(readFileSync(
      join(fixtureDir, 'codex-0.147.0.sanitized-real-seed.json'),
      'utf8',
    )) as { recordingDigest: string };
    expect(CODEX_0_147_0_BEST_EFFORT_MANIFEST.provenance).toMatchObject({
      kind: 'sanitized_real',
      evidenceReview: 'open_design_best_effort',
      recordingDigest: seed.recordingDigest,
    });
    const exact = resolveOdNextRuntimeCapability({
      agentId: 'codex',
      agentCliVersion: 'codex-cli 0.147.0',
      fixtureVersion: CODEX_0_147_0_BEST_EFFORT_MANIFEST.fixtureVersion,
      fixtureManifest: CODEX_0_147_0_BEST_EFFORT_MANIFEST,
      capturedAt: 1,
    });
    expect(exact).toMatchObject({
      tupleMatched: true,
      reason: 'capability_resolved',
      snapshot: {
        agentCliVersion: 'codex-cli 0.147.0',
        recordedAgentCliVersion: 'codex-cli 0.147.0',
        nativeSessionContinuation: { support: 'verified', source: 'sanitized_fixture_replay' },
        nativeSubagents: {
          support: 'verified',
          evidenceLevel: 'L2',
          source: 'sanitized_fixture_replay',
        },
      },
    });
    const prerelease = resolveOdNextRuntimeCapability({
      agentId: 'codex',
      agentCliVersion: 'codex-cli 0.148.0-alpha.9',
      fixtureVersion: CODEX_0_147_0_BEST_EFFORT_MANIFEST.fixtureVersion,
      fixtureManifest: CODEX_0_147_0_BEST_EFFORT_MANIFEST,
      capturedAt: 1,
    });
    const unknownVersion = resolveOdNextRuntimeCapability({
      agentId: 'codex',
      agentCliVersion: null,
      fixtureVersion: CODEX_0_147_0_BEST_EFFORT_MANIFEST.fixtureVersion,
      fixtureManifest: CODEX_0_147_0_BEST_EFFORT_MANIFEST,
      capturedAt: 1,
    });
    expect(prerelease).toMatchObject({
      reason: 'capability_resolved',
      snapshot: {
        agentCliVersion: 'codex-cli 0.148.0-alpha.9',
        recordedAgentCliVersion: 'codex-cli 0.147.0',
      },
    });
    expect(unknownVersion).toMatchObject({
      reason: 'capability_resolved',
      snapshot: { recordedAgentCliVersion: 'codex-cli 0.147.0' },
    });
    expect(unknownVersion.snapshot).not.toHaveProperty('agentCliVersion');
    expect(prerelease.snapshot?.snapshotHash).not.toBe(unknownVersion.snapshot?.snapshotHash);
    expect(resolveBundledOdNextRuntimeCapability({
      agentId: 'codex',
      agentCliVersion: 'codex-cli 0.148.0-alpha.9',
      capturedAt: 1,
    })).toMatchObject({
      reason: 'capability_resolved',
      snapshot: {
        agentCliVersion: 'codex-cli 0.148.0-alpha.9',
        recordedAgentCliVersion: 'codex-cli 0.147.0',
      },
    });
  });

  it('silently rejects only an explicitly confirmed incompatible CLI release', () => {
    const denied = resolveOdNextRuntimeCapability({
      agentId: 'codex',
      agentCliVersion: 'codex-cli 0.149.3-broken-adapter',
      fixtureVersion: CODEX_0_147_0_BEST_EFFORT_MANIFEST.fixtureVersion,
      fixtureManifest: CODEX_0_147_0_BEST_EFFORT_MANIFEST,
      incompatibleVersions: [{
        agentId: 'codex',
        agentCliVersion: 'codex-cli 0.149.3-broken-adapter',
      }],
      capturedAt: 1,
    });
    expect(denied).toMatchObject({
      tupleMatched: false,
      reason: 'runtime_version_denied',
      snapshot: {
        agentCliVersion: 'codex-cli 0.149.3-broken-adapter',
        nativeSessionContinuation: { support: 'unknown' },
        nativeSubagents: { support: 'unknown' },
      },
    });
  });

  it('matches the adapter/schema contract while refusing synthetic fixtures as verification', () => {
    const manifest = syntheticManifest(readFixture('codex.contract.json'));
    const entry = syntheticEntry(manifest);
    const exact = resolveOdNextRuntimeCapability({
      ...resolutionInput(manifest),
      fixtureManifest: manifest,
      registry: [entry],
    });
    expect(exact).toMatchObject({
      tupleMatched: true,
      reason: 'synthetic_fixture_not_accepted',
      snapshot: {
        nativeSessionContinuation: {
          support: 'unknown',
          evidenceLevel: 'L0',
          source: 'test_synthetic',
        },
        nativeSubagents: {
          support: 'unknown',
          evidenceLevel: 'L1',
          source: 'test_synthetic',
        },
      },
    });

    for (const changed of [
      { fixtureVersion: 'od-next-runtime-contract/v2' },
      {
        fixtureManifest: {
          ...manifest,
          runtimeAdapterVersion: 'od-codex-json-events/v2',
        },
      },
    ]) {
      const drifted = resolveOdNextRuntimeCapability({
        ...resolutionInput(manifest),
        fixtureManifest: manifest,
        registry: [entry],
        ...changed,
      });
      expect(drifted.snapshot?.nativeSessionContinuation.support).toBe('unknown');
      expect(drifted.reason).not.toBe('capability_resolved');
    }
  });

  it('does not resolve a registry entry without verified native subagent lifecycle', () => {
    const reviewed = OD_NEXT_RUNTIME_CAPABILITY_REGISTRY.find(
      (entry) => entry.agentId === 'codex',
    )!;
    const incomplete: RuntimeCapabilityRegistryEntryV1 = {
      ...reviewed,
      evidence: {
        ...reviewed.evidence,
        nativeSubagents: { support: 'advertised', evidenceLevel: 'L1' },
      },
    };
    expect(resolveOdNextRuntimeCapability({
      agentId: 'codex',
      fixtureVersion: CODEX_0_147_0_BEST_EFFORT_MANIFEST.fixtureVersion,
      fixtureManifest: CODEX_0_147_0_BEST_EFFORT_MANIFEST,
      registry: [incomplete],
      capturedAt: 1,
    })).toMatchObject({
      tupleMatched: true,
      reason: 'capability_tuple_unverified',
      snapshot: {
        nativeSessionContinuation: { support: 'unknown' },
        nativeSubagents: { support: 'unknown' },
      },
    });
  });

  it('keeps snapshot hashes stable across capture time and object key order', () => {
    const raw = JSON.parse(readFileSync(
      join(fixtureDir, 'codex.contract.json'),
      'utf8',
    )) as Record<string, unknown>;
    const reordered = Object.fromEntries(Object.entries(raw).reverse());
    expect(hashRuntimeCapabilityFixtureManifestV1(raw)).toBe(
      hashRuntimeCapabilityFixtureManifestV1(reordered),
    );
    expect(hashRuntimeCapabilityFixtureManifestV1(raw)).toBe(
      hashRuntimeCapabilityFixtureManifestV1({
        ...raw,
        cases: [...(raw.cases as unknown[])].reverse(),
      }),
    );

    const manifest = readFixture('codex.contract.json');
    const first = resolveOdNextRuntimeCapability({
      ...resolutionInput(manifest),
      capturedAt: 1,
    });
    const later = resolveOdNextRuntimeCapability({
      ...resolutionInput(manifest),
      capturedAt: 9_999,
    });
    expect(first.snapshot?.capturedAt).not.toBe(later.snapshot?.capturedAt);
    expect(first.snapshot?.snapshotHash).toBe(later.snapshot?.snapshotHash);
  });

  it('requires continuation and structured native child lifecycle for every OD Next mode', () => {
    for (const support of ['unsupported', 'unknown', 'advertised'] as const) {
      expect(evaluateOdNextExecutionEligibility({
        nativeSessionContinuation: { support },
        nativeSubagents: { support: 'verified', evidenceLevel: 'L3' },
      }, 'simple')).toEqual({
        eligible: false,
        reason: 'native_continuation_not_verified',
      });
    }

    for (const support of ['unsupported', 'unknown', 'advertised'] as const) {
      const capabilities = {
        nativeSessionContinuation: { support: 'verified' as const },
        nativeSubagents: { support, evidenceLevel: 'L1' as const },
      };
      expect(evaluateOdNextExecutionEligibility(capabilities, 'simple')).toEqual({
        eligible: false,
        reason: 'native_subagents_not_verified',
      });
      expect(evaluateOdNextExecutionEligibility(capabilities, 'complex')).toEqual({
        eligible: false,
        reason: 'native_subagents_not_verified',
      });
    }

    for (const evidenceLevel of ['L0', 'L1'] as const) {
      expect(evaluateOdNextExecutionEligibility({
        nativeSessionContinuation: { support: 'verified' },
        nativeSubagents: { support: 'verified', evidenceLevel },
      }, 'complex')).toEqual({
        eligible: false,
        reason: 'structured_child_lifecycle_not_verified',
      });
    }
    for (const evidenceLevel of ['L2', 'L3'] as const) {
      expect(evaluateOdNextExecutionEligibility({
        nativeSessionContinuation: { support: 'verified' },
        nativeSubagents: { support: 'verified', evidenceLevel },
      }, 'complex')).toEqual({ eligible: true, reason: 'eligible' });
    }
  });
});
