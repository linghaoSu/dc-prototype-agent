// F14h web — classification, "Apply all" eligibility (none + recipes only),
// sort by impact then title, local copies listed last and never applied.

import { describe, expect, it } from 'vitest';
import type { DesignSystemDependentRow, DesignSystemDependentsResponse, DesignSystemUpgradeJob } from '@open-design/contracts';

import { applyAllTargets, checkAllTargets, countUsing, toUpgradeRows } from '../../../src/runtime/design-systems/upgrade-rows';

const job = (over: Partial<DesignSystemUpgradeJob>): DesignSystemUpgradeJob => ({
  id: 'j', designSystemId: 'acme', version: '1.5.0', projectId: 'p', requesterHubUserId: 'u', phase: 'review', impact: 'none', review: { impact: 'none', affectedScreens: [], uncovered: [] }, iid: null, ownHead: null, errorCode: null, updatedAt: 1, ...over,
});
const dep = (over: Partial<DesignSystemDependentRow>): DesignSystemDependentRow => ({ projectId: 'p', title: 'P', current: { version: '1.4.0' }, updateAvailable: true, warning: null, localCopy: false, job: null, review: null, publish: null, ...over });

const response: DesignSystemDependentsResponse = {
  designSystem: { id: 'acme', title: 'Acme DS', latest: { version: '1.5.0', tag: 'v1.5.0', commit: 'a'.repeat(40), digest: 'sha256:x', publishedAt: 1, publishedBy: { gitlabId: 1, username: 'mei' } } },
  pendingVersion: null,
  dependents: [
    dep({ projectId: 'pricing', title: 'Pricing site', current: { version: '1.3.2' }, job: job({ phase: 'needs-regeneration', impact: 'needs-regeneration', review: { impact: 'needs-regeneration', affectedScreens: ['Home', 'Plans', 'FAQ'], uncovered: ['Plans'] } }) }),
    dep({ projectId: 'checkout', title: 'Checkout redesign', job: job({}) }),
    dep({ projectId: 'legacy', title: 'Legacy brochure', updateAvailable: false, localCopy: true }),
    dep({ projectId: 'home', title: 'Marketing / Web home', job: job({ phase: 'published', iid: 4 }), publish: { iid: 4, state: 'opened', approvals: { required: 1, current: 0 } } }),
    dep({ projectId: 'docs', title: 'Docs portal', current: { version: '1.4.2' }, job: job({ impact: 'recipes', review: { impact: 'recipes', affectedScreens: ['A', 'B'], uncovered: [] } }) }),
    dep({ projectId: 'onboarding', title: 'Onboarding', current: { version: '1.2.0' } }),
    dep({ projectId: 'failed', title: 'Broken', job: job({ phase: 'failed', errorCode: 'DESIGN_RUNTIME_REVISION_CONFLICT' }) }),
    dep({ projectId: 'current', title: 'Already there', current: { version: '1.5.0' }, updateAvailable: false }),
  ],
};

describe('upgrade rows (F14h §7)', () => {
  it('classifies and sorts by impact then title; local copies last', () => {
    const rows = toUpgradeRows(response);
    expect(rows.map((r) => `${r.projectId}:${r.state.kind}`)).toEqual([
      'checkout:none', 'docs:recipes', 'onboarding:unchecked', 'pricing:needs-regeneration', 'home:in-review', 'failed:failed', 'current:up-to-date', 'legacy:local-copy',
    ]);
    expect(rows.find((r) => r.projectId === 'pricing')!.state).toEqual({ kind: 'needs-regeneration', pages: 3, uncovered: 1 });
    expect(rows.find((r) => r.projectId === 'home')!.state).toEqual({ kind: 'in-review', current: 0, required: 1, iid: 4 });
    expect(rows.find((r) => r.projectId === 'legacy')!.target).toBeNull();
    expect(rows.find((r) => r.projectId === 'checkout')!.target).toBe('1.5.0');
  });

  it('"Apply all" takes none + recipes only; "Check all" takes unchecked rows; a pending id shows checking/applying', () => {
    const rows = toUpgradeRows(response);
    expect(applyAllTargets(rows)).toEqual(['checkout', 'docs']);
    expect(checkAllTargets(rows)).toEqual(['onboarding']);
    expect(countUsing(rows)).toBe(7);
    const busy = toUpgradeRows(response, new Set(['onboarding', 'checkout']));
    expect(busy.find((r) => r.projectId === 'onboarding')!.state.kind).toBe('checking');
    expect(busy.find((r) => r.projectId === 'checkout')!.state.kind).toBe('applying');
    expect(applyAllTargets(busy)).toEqual(['docs']);
  });
});
