// F14h web — message-center local source: one entry per (dsId, version), deduped, deep-linked, nothing for up-to-date systems.

import { describe, expect, it } from 'vitest';
import type { DesignSystemDependentsResponse } from '@open-design/contracts';

import { designSystemUpdateDeepLink, designSystemUpdateMessages } from '../../../src/runtime/design-systems/message-center-source';

const copy = { title: ({ title, version }: { title: string; version: string }) => `${title} ${version} is available`, body: ({ count }: { count: number }) => `${count} project(s) can update`, cta: 'Open' };
const system = (id: string, version: string, updates: number, publishedAt = 1_700_000_000_000): DesignSystemDependentsResponse => ({
  designSystem: { id, title: id.toUpperCase(), latest: { version, tag: `v${version}`, commit: 'a'.repeat(40), digest: 'sha256:x', publishedAt, publishedBy: { gitlabId: 1, username: 'mei' } } },
  pendingVersion: null,
  dependents: Array.from({ length: 3 }, (_, i) => ({ projectId: `p${i}`, title: `P${i}`, current: { version: '1.0.0' }, updateAvailable: i < updates, warning: null, localCopy: false, job: null, review: null, publish: null })),
});

describe('design-system update messages (F14h §4.4)', () => {
  it('dedupes by (dsId, version), skips systems nobody can update, deep-links, newest first', () => {
    const out = designSystemUpdateMessages([system('acme', '1.5.0', 2, 1_700_000_000_000), system('acme', '1.5.0', 2), system('zed', '2.0.0', 1, 1_800_000_000_000), system('idle', '3.0.0', 0)], copy);
    expect(out.map((m) => m.id)).toEqual(['ds-update:zed@2.0.0', 'ds-update:acme@1.5.0']);
    expect(out[1]).toMatchObject({ title: 'ACME 1.5.0 is available', body: '2 project(s) can update', ctaLabel: 'Open', ctaUrl: designSystemUpdateDeepLink('acme', '1.5.0'), readAt: null, audienceType: 'targeted' });
    expect(designSystemUpdateDeepLink('acme', '1.5.0')).toBe('#/settings/workspace/design-systems?ds=acme&v=1.5.0');
  });
});
