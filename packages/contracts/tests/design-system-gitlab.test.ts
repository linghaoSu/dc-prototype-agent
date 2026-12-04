// F14h step 1 — contracts: the `gitlab` locked-dependency source, the version
// grammar helpers, and the error codes / SSE names the slice adds.

import { describe, expect, it } from 'vitest';

import {
  API_ERROR_CODES,
  DESIGN_SYSTEM_VERSION_RE,
  DESIGN_SYSTEM_VERSION_TAG_RE,
  DesignSystemLockedDependencySchema,
  DesignSystemPublishRequestSchema,
  DesignSystemUpgradesRequestSchema,
  GITLAB_SCAFFOLD_STEPS,
  WORKSPACE_INVALIDATION_EVENTS,
  compareDesignSystemVersions,
  designSystemVersionTag,
} from '../src/index.js';

const digest = `sha256:${'a'.repeat(64)}`;
const sha = 'b'.repeat(40);

describe('F14h contracts', () => {
  it('parses bundle and gitlab locked-dependency sources; refuses anything else', () => {
    expect(DesignSystemLockedDependencySchema.safeParse({ designSystemId: 'acme', version: '1.0.0', digest, source: { type: 'bundle', digest } }).success).toBe(true);
    const gitlab = DesignSystemLockedDependencySchema.safeParse({ designSystemId: 'acme', version: '1.1.0', digest, source: { type: 'gitlab', gitlabProjectId: 7, tag: 'v1.1.0', commit: sha, digest } });
    expect(gitlab.success).toBe(true);
    expect(DesignSystemLockedDependencySchema.safeParse({ designSystemId: 'acme', version: '1.1.0', digest, source: { type: 'gitlab', gitlabProjectId: 7, tag: '1.1.0', commit: sha, digest } }).success).toBe(false);
    expect(DesignSystemLockedDependencySchema.safeParse({ designSystemId: 'acme', version: '1.1.0', digest, source: { type: 'gitlab', gitlabProjectId: 7, tag: 'v1.1.0', commit: 'abc', digest } }).success).toBe(false);
    expect(DesignSystemLockedDependencySchema.safeParse({ designSystemId: 'acme', version: '1.1.0', digest, source: { type: 'zip', digest } }).success).toBe(false);
  });

  it('version grammar: no prerelease, no leading v in the body, tag adds v', () => {
    for (const ok of ['0.0.1', '1.0.0', '10.2.33']) expect(DESIGN_SYSTEM_VERSION_RE.test(ok), ok).toBe(true);
    for (const bad of ['v1.0.0', '1.0', '01.0.0', '1.0.0-rc1', '1.0.0+build', '']) expect(DESIGN_SYSTEM_VERSION_RE.test(bad), bad).toBe(false);
    expect(designSystemVersionTag('1.5.0')).toBe('v1.5.0');
    expect(DESIGN_SYSTEM_VERSION_TAG_RE.test('v1.5.0')).toBe(true);
    expect(DESIGN_SYSTEM_VERSION_TAG_RE.test('v1.5')).toBe(false);
    expect(() => designSystemVersionTag('1.5')).toThrow();
    expect(compareDesignSystemVersions('1.4.2', '1.5.0')).toBe(-1);
    expect(compareDesignSystemVersions('1.10.0', '1.9.9')).toBe(1);
    expect(compareDesignSystemVersions('2.0.0', '2.0.0')).toBe(0);
  });

  it('request bodies are strict', () => {
    expect(DesignSystemPublishRequestSchema.safeParse({ version: '1.5.0', notes: 'Warmer neutrals' }).success).toBe(true);
    expect(DesignSystemPublishRequestSchema.safeParse({ version: '1.5.0', gitlab: {} }).success).toBe(false);
    expect(DesignSystemUpgradesRequestSchema.safeParse({ targets: 'all', mode: 'review' }).success).toBe(true);
    expect(DesignSystemUpgradesRequestSchema.safeParse({ targets: ['p1'], mode: 'apply', version: '1.1.0' }).success).toBe(true);
    expect(DesignSystemUpgradesRequestSchema.safeParse({ targets: [], mode: 'apply' }).success).toBe(false);
  });

  it('declares the eight DS_* codes, the hub event and the protect_tags step', () => {
    for (const code of ['DS_VERSION_INVALID', 'DS_VERSION_NOT_INCREASING', 'DS_VERSION_PROPOSAL_EXISTS', 'DS_VERSION_HEAD_MISMATCH', 'DS_VERSION_TAG_EXISTS', 'DS_PACKAGE_INVALID', 'DS_UPGRADE_NEEDS_REGENERATION', 'DS_NOT_GITLAB']) {
      expect(API_ERROR_CODES as readonly string[]).toContain(code);
    }
    expect(WORKSPACE_INVALIDATION_EVENTS as readonly string[]).toContain('design-system-version-published');
    expect(GITLAB_SCAFFOLD_STEPS as readonly string[]).toContain('protect_tags');
  });
});
