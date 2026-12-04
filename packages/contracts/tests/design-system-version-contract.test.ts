// F16 version contract — `v<n>` and `v<semver>` tags share one total order
// (`v<n>` ranks as `<n>.0.0`), the gitlab lock accepts both tag forms, and a
// version carries a state (`current` | `retracted` | `invalid`).

import { describe, expect, it } from 'vitest';

import {
  API_ERROR_CODES,
  DESIGN_SYSTEM_VERSION_TAG_RE,
  DesignSystemLockedDependencySchema,
  DesignSystemPublishRequestSchema,
  canonicalDesignSystemVersion,
  compareDesignSystemVersions,
  designSystemVersionLabel,
  designSystemVersionTag,
  parseDesignSystemVersionTag,
  type DesignSystemVersionEntry,
} from '../src/index.js';

const digest = `sha256:${'a'.repeat(64)}`;
const sha = 'b'.repeat(40);

describe('F16 design-system version contract', () => {
  it('parses v<n> and v<semver> tags into one canonical semver; refuses everything else', () => {
    expect(parseDesignSystemVersionTag('v2')).toEqual({ version: '2.0.0', scheme: 'integer' });
    expect(parseDesignSystemVersionTag('v10')).toEqual({ version: '10.0.0', scheme: 'integer' });
    expect(parseDesignSystemVersionTag('v2.0.0')).toEqual({ version: '2.0.0', scheme: 'semver' });
    expect(parseDesignSystemVersionTag('v1.4.2')).toEqual({ version: '1.4.2', scheme: 'semver' });
    for (const bad of ['v0', 'v01', 'v1.0', 'v1.0.0-rc1', '2', 'vNext', 'v', 'v-1']) expect(parseDesignSystemVersionTag(bad), bad).toBeNull();
    for (const ok of ['v1', 'v23', 'v1.0.0']) expect(DESIGN_SYSTEM_VERSION_TAG_RE.test(ok), ok).toBe(true);
    expect(DESIGN_SYSTEM_VERSION_TAG_RE.test('v0')).toBe(false);
  });

  it('one total order: v<n> ranks as <n>.0.0', () => {
    const tags = ['v2', 'v1.5.0', 'v3', 'v2.1.0', 'v1'];
    const sorted = [...tags].sort((a, b) => compareDesignSystemVersions(parseDesignSystemVersionTag(a)!.version, parseDesignSystemVersionTag(b)!.version));
    expect(sorted).toEqual(['v1', 'v1.5.0', 'v2', 'v2.1.0', 'v3']);
    expect(compareDesignSystemVersions('2', '2.0.0')).toBe(0);
    expect(canonicalDesignSystemVersion('3')).toBe('3.0.0');
    expect(canonicalDesignSystemVersion('1.2.3')).toBe('1.2.3');
    expect(canonicalDesignSystemVersion('1.2')).toBeNull();
    expect(designSystemVersionTag('3.0.0', 'integer')).toBe('v3');
    expect(designSystemVersionTag('3.0.0')).toBe('v3.0.0');
    expect(() => designSystemVersionTag('3.1.0', 'integer')).toThrow();
    expect(designSystemVersionLabel('v3')).toBe('3');
    expect(designSystemVersionLabel('v1.2.0')).toBe('1.2.0');
  });

  it('the gitlab lock names either tag form; publish accepts an integer version', () => {
    expect(DesignSystemLockedDependencySchema.safeParse({ designSystemId: 'acme', version: '2.0.0', digest, source: { type: 'gitlab', gitlabProjectId: 7, tag: 'v2', commit: sha, digest } }).success).toBe(true);
    expect(DesignSystemLockedDependencySchema.safeParse({ designSystemId: 'acme', version: '2.0.0', digest, source: { type: 'gitlab', gitlabProjectId: 7, tag: 'v02', commit: sha, digest } }).success).toBe(false);
    expect(DesignSystemPublishRequestSchema.safeParse({ version: '3' }).success).toBe(true);
    expect(DesignSystemPublishRequestSchema.safeParse({ version: '3.0' }).success).toBe(false);
  });

  it('declares the version state and the retracted error code', () => {
    const entry: DesignSystemVersionEntry = { version: '2.0.0', label: '2', tag: 'v2', commit: sha, digest, state: 'retracted', reason: 'moved', discoveredAt: 1, updatedAt: 2 };
    expect(entry.state).toBe('retracted');
    expect(API_ERROR_CODES as readonly string[]).toContain('DS_VERSION_RETRACTED');
  });
});
