// F14h T-vocab (CLI half) — every human line `od ds …` prints speaks of
// versions, reviews, projects and updates; never tags, refs or git verbs, and
// never a review number beyond `Review #<n>`.

import { describe, expect, it } from 'vitest';

import type { DesignSystemDependentsResponse, DesignSystemUpgradeJob } from '@open-design/contracts';

import { formatDependents, formatDsFinish, formatDsPublishResult, formatUpdates, formatUpgradeJobs, formatVersions } from '../../../src/services/design-systems/gitlab/cli-format.js';

const TEAM_WORK_VOCABULARY_RE = /\b(?:sha|commit|branch|HEAD|revert|checkout|merge|rebase|push|pull|clone|MR|repo|tag|refs?)\b/u;

const job = (over: Partial<DesignSystemUpgradeJob>): DesignSystemUpgradeJob => ({
  id: 'j1', designSystemId: 'acme', version: '1.5.0', projectId: 'p1', requesterHubUserId: 'u', phase: 'review', impact: 'none', review: { impact: 'none', affectedScreens: [], uncovered: [] }, iid: null, ownHead: null, errorCode: null, updatedAt: 1, ...over,
});

const dependents: DesignSystemDependentsResponse = {
  designSystem: { id: 'acme', title: 'Acme DS', latest: { version: '1.5.0', tag: 'v1.5.0', commit: 'a'.repeat(40), digest: `sha256:${'b'.repeat(64)}`, publishedAt: 1, publishedBy: { gitlabId: 1, username: 'mei' } } },
  pendingVersion: { version: '1.6.0', iid: 12, finishPublishing: 'maintainer-required' },
  dependents: [
    { projectId: 'p1', title: 'Checkout redesign', current: { version: '1.4.0' }, updateAvailable: true, warning: null, localCopy: false, job: job({ phase: 'published', iid: 7 }), review: { impact: 'none', affectedScreens: [], uncovered: [] }, publish: { iid: 7, state: 'opened', approvals: { required: 1, current: 0 } } },
    { projectId: 'p2', title: 'Pricing site', current: { version: '1.3.2' }, updateAvailable: true, warning: null, localCopy: false, job: job({ phase: 'needs-regeneration', impact: 'needs-regeneration' }), review: { impact: 'needs-regeneration', affectedScreens: ['Home', 'Plans', 'FAQ'], uncovered: ['Plans'] }, publish: null },
    { projectId: 'p3', title: 'Legacy brochure', current: { version: '1.4.0' }, updateAvailable: false, warning: null, localCopy: true, job: null, review: null, publish: null },
    { projectId: 'p4', title: 'Onboarding', current: { version: '1.2.0' }, updateAvailable: true, warning: null, localCopy: false, job: null, review: null, publish: null },
  ],
};

describe('od ds human output (F14h H7)', () => {
  it('publish results', () => {
    expect(formatDsPublishResult({ kind: 'published', version: '1.5.0', iid: 3, commit: 'a'.repeat(40), digest: 'sha256:x', dependents: 7 }, 'Acme DS')).toBe('Published 1.5.0 of Acme DS · 7 projects can update.');
    expect(formatDsPublishResult({ kind: 'in_review', version: '1.5.0', iid: 3, webUrl: 'https://g/x', approvals: { required: 1, current: 0 } }, 'Acme DS')).toBe('In review · 1.5.0 · 0 of 1 approvals. Review #3');
    expect(formatDsFinish({ version: '1.5.0', adopted: false }, 'Acme DS')).toBe('Published 1.5.0 of Acme DS.');
  });

  it('dependents table rows read as the spec example', () => {
    const out = formatDependents(dependents);
    expect(out).toContain('Acme DS · latest 1.5.0');
    expect(out).toContain('1.6.0 is approved · waiting for a maintainer');
    expect(out).toContain('Checkout redesign · 1.4.0 → 1.5.0 · no visual impact · Applied, in review (1 approval needed)');
    expect(out).toContain('Pricing site · 1.3.2 → 1.5.0 · 3 pages · 1 needs a look · Needs a look');
    expect(out).toContain('Legacy brochure · 1.4.0 · Uses a local copy');
    expect(out).toContain('Onboarding · 1.2.0 → 1.5.0 · Not checked yet');
  });

  it('never prints tag names, refs, ids or git vocabulary', () => {
    const outputs = [
      formatDependents(dependents),
      formatUpdates([dependents]),
      formatUpgradeJobs('1.5.0', [job({}), job({ phase: 'published', iid: 9, projectId: 'p2' }), job({ phase: 'failed', errorCode: 'DESIGN_RUNTIME_REVISION_CONFLICT', projectId: 'p3' })], new Map([['p1', 'Checkout redesign']])),
      formatDsPublishResult({ kind: 'nothing_to_publish', version: '1.5.0' }, 'Acme DS'),
    ];
    for (const out of outputs) {
      expect(out, out).not.toMatch(TEAM_WORK_VOCABULARY_RE);
      expect(out, out).not.toMatch(/v1\.5\.0|[0-9a-f]{40}|sha256:/u);
    }
    expect(formatUpdates([{ ...dependents, pendingVersion: null, dependents: dependents.dependents.map((d) => ({ ...d, updateAvailable: false })) }])).toBe('Every project is on the latest version of its design system.');
  });

  it('F16: versions and withdrawn-version warnings speak of versions, never tags or refs', () => {
    const sha = 'a'.repeat(40);
    const digest = `sha256:${'b'.repeat(64)}`;
    const versions = formatVersions({
      designSystemId: 'acme',
      latest: { version: '3.0.0', tag: 'v3', commit: sha, digest, publishedAt: 1, publishedBy: { gitlabId: 0, username: '' } },
      versions: [
        { version: '3.0.0', label: '3', tag: 'v3', commit: sha, digest, state: 'current', reason: null, discoveredAt: 3, updatedAt: 3 },
        { version: '3.0.0', label: '3.0.0', tag: 'v3.0.0', commit: sha, digest: null, state: 'invalid', reason: 'duplicate', discoveredAt: 4, updatedAt: 4 },
        { version: '2.0.0', label: '2', tag: 'v2', commit: sha, digest, state: 'retracted', reason: 'moved', discoveredAt: 2, updatedAt: 5 },
      ],
    }, 'Acme DS');
    expect(versions).toBe([
      'Acme DS · latest 3',
      '  3 · published',
      '  3.0.0 · not a version (the same version is already published under another name)',
      '  2 · withdrawn (moved in GitLab)',
    ].join('\n'));
    const warned = formatDependents({ ...dependents, pendingVersion: null, dependents: [{ ...dependents.dependents[3]!, warning: { code: 'version-unavailable', version: '1.2.0' } }] });
    expect(warned).toContain('1.2.0 was withdrawn in GitLab and is no longer available');
    const upgrade = formatUpgradeJobs('1.5.0', [], new Map([['p4', 'Onboarding']]), [{ projectId: 'p4', code: 'version-retracted', version: '1.2.0' }]);
    expect(upgrade).toBe('Nothing to update to 1.5.0.\nOnboarding · warning: 1.2.0 was withdrawn in GitLab; keeps its pinned copy');
    for (const out of [versions, warned, upgrade]) {
      expect(out, out).not.toMatch(TEAM_WORK_VOCABULARY_RE);
      expect(out, out).not.toMatch(/v3|v2|[0-9a-f]{40}|sha256:/u);
    }
  });
});
