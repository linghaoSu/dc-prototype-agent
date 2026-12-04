// @vitest-environment jsdom
// F14h web — the bulk panel renders each row state, "Apply all with no impact"
// counts none + recipes rows only and runs them one by one, the regenerate
// button is disabled with the pre-F14g copy, and no git vocabulary leaks. The
// propose sheet suggests the next minor, refuses a non-increasing version, and
// sends exactly one publish with `{ version, notes }`.

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DesignSystemDependentRow, DesignSystemDependentsResponse, DesignSystemUpgradeJob } from '@open-design/contracts';

import { DesignSystemProposeVersionSheet, suggestNextVersion, versionProblem } from '../../src/components/DesignSystemProposeVersionSheet';
import { DesignSystemUpgradesSection } from '../../src/components/settings/DesignSystemUpgradesSection';
import { I18nProvider } from '../../src/i18n';

afterEach(cleanup);

const GIT_WORDS = /\b(?:sha|commit|branch|HEAD|revert|checkout|merge|rebase|push|pull|clone|MR|repo|tag)\b/u;
const job = (over: Partial<DesignSystemUpgradeJob>): DesignSystemUpgradeJob => ({ id: 'j', designSystemId: 'acme', version: '1.5.0', projectId: 'p', requesterHubUserId: 'u', phase: 'review', impact: 'none', review: { impact: 'none', affectedScreens: [], uncovered: [] }, iid: null, ownHead: null, errorCode: null, updatedAt: 1, ...over });
const dep = (over: Partial<DesignSystemDependentRow>): DesignSystemDependentRow => ({ projectId: 'p', title: 'P', current: { version: '1.4.0' }, updateAvailable: true, warning: null, localCopy: false, job: null, review: null, publish: null, ...over });
const response: DesignSystemDependentsResponse = {
  designSystem: { id: 'acme', title: 'Acme DS', latest: { version: '1.5.0', tag: 'v1.5.0', commit: 'a'.repeat(40), digest: 'sha256:x', publishedAt: 1, publishedBy: { gitlabId: 1, username: 'mei' } } },
  pendingVersion: null,
  dependents: [
    dep({ projectId: 'checkout', title: 'Checkout redesign', job: job({}) }),
    dep({ projectId: 'pricing', title: 'Pricing site', current: { version: '1.3.2' }, job: job({ phase: 'needs-regeneration', impact: 'needs-regeneration', review: { impact: 'needs-regeneration', affectedScreens: ['Home', 'Plans', 'FAQ'], uncovered: ['Plans'] } }) }),
    dep({ projectId: 'home', title: 'Marketing / Web home', job: job({ phase: 'published', iid: 4 }), publish: { iid: 4, state: 'opened', approvals: { required: 1, current: 0 } } }),
    dep({ projectId: 'docs', title: 'Docs portal', current: { version: '1.4.2' }, job: job({ impact: 'recipes', review: { impact: 'recipes', affectedScreens: ['A', 'B'], uncovered: [] } }) }),
    dep({ projectId: 'onboarding', title: 'Onboarding', current: { version: '1.2.0' } }),
    dep({ projectId: 'legacy', title: 'Legacy brochure', updateAvailable: false, localCopy: true }),
  ],
};

describe('DesignSystemUpgradesSection (F14h §7)', () => {
  it('renders every row state, Apply all counts none + recipes, applies them one by one; regenerate disabled before F14g; no git words', async () => {
    const loadUpdates = vi.fn(async () => ({ designSystems: [response] }));
    const upgrade = vi.fn(async (_id: string, body: { targets: string[] | 'all'; mode: string }) => ({ version: '1.5.0', jobs: [] as DesignSystemUpgradeJob[] }));
    render(<I18nProvider initial="en"><DesignSystemUpgradesSection workspaceContext={null} loadUpdates={loadUpdates as never} upgrade={upgrade as never} /></I18nProvider>);
    await waitFor(() => expect(screen.getByTestId('ds-upgrade-card-acme')).toBeTruthy());
    expect(screen.getByText('Acme DS 1.5.0 is available · 5 project(s) use it')).toBeTruthy();
    expect(screen.getByTestId('ds-upgrade-row-checkout').getAttribute('data-state')).toBe('none');
    expect(screen.getByTestId('ds-upgrade-row-pricing').getAttribute('data-state')).toBe('needs-regeneration');
    expect(screen.getByText('3 page(s) · 1 need a look')).toBeTruthy();
    expect(screen.getByTestId('ds-upgrade-row-home').getAttribute('data-state')).toBe('in-review');
    expect(screen.getByText('Applied · in review 0 of 1')).toBeTruthy();
    expect(screen.getByTestId('ds-upgrade-row-legacy').getAttribute('data-state')).toBe('local-copy');
    expect(screen.getByText('Connect to team version →')).toBeTruthy();
    const regenerate = screen.getByTestId('ds-upgrade-regenerate-pricing') as HTMLButtonElement;
    expect(regenerate.disabled).toBe(true);
    expect(regenerate.title).toBe('Available after the combine tool ships');
    const applyAll = screen.getByTestId('ds-upgrade-apply-all') as HTMLButtonElement;
    expect(applyAll.textContent).toBe('Apply all with no impact (2)');
    fireEvent.click(applyAll);
    await waitFor(() => expect(upgrade).toHaveBeenCalledTimes(2));
    expect(upgrade.mock.calls.map((c) => c[1])).toEqual([{ targets: ['checkout'], mode: 'apply' }, { targets: ['docs'], mode: 'apply' }]);
    await waitFor(() => expect(loadUpdates).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByTestId('ds-upgrade-check-onboarding'));
    await waitFor(() => expect(upgrade).toHaveBeenCalledTimes(3));
    expect(upgrade.mock.calls[2]![1]).toEqual({ targets: ['onboarding'], mode: 'review' });
    expect(document.body.textContent!.replace(/GitLab/gu, '')).not.toMatch(GIT_WORDS);
  });

  it('empty workspace copy; one-DS embed uses dependents', async () => {
    render(<I18nProvider initial="en"><DesignSystemUpgradesSection workspaceContext={null} loadUpdates={(async () => ({ designSystems: [] })) as never} /></I18nProvider>);
    await waitFor(() => expect(screen.getByTestId('design-system-upgrades').getAttribute('data-empty')).toBe('true'));
    cleanup();
    const loadDependents = vi.fn(async () => ({ ...response, pendingVersion: { version: '1.6.0', iid: 9, finishPublishing: 'available' as const } }));
    const finish = vi.fn(async () => ({ version: '1.6.0', adopted: false }));
    render(<I18nProvider initial="en"><DesignSystemUpgradesSection workspaceContext={null} designSystemId="acme" loadDependents={loadDependents as never} finishPublishing={finish as never} /></I18nProvider>);
    await waitFor(() => expect(screen.getByTestId('ds-upgrade-pending')).toBeTruthy());
    expect(loadDependents).toHaveBeenCalledWith('acme', {}, null);
    fireEvent.click(screen.getByTestId('ds-upgrade-finish'));
    await waitFor(() => expect(finish).toHaveBeenCalledWith('acme', { version: '1.6.0' }, null));
  });
});

describe('F16 version contract on the web', () => {
  it('a dependent pinned to a version withdrawn in GitLab shows the warning (kept copy vs no longer available)', async () => {
    const withWarnings: DesignSystemDependentsResponse = {
      ...response,
      dependents: [
        dep({ projectId: 'kept', title: 'Kept copy', current: { version: '1.4.0' }, warning: { code: 'version-retracted', version: '1.4.0' } }),
        dep({ projectId: 'gone', title: 'Gone copy', current: { version: '1.3.0' }, warning: { code: 'version-unavailable', version: '1.3.0' } }),
        dep({ projectId: 'fine', title: 'Fine', current: { version: '1.5.0' }, updateAvailable: false }),
      ],
    };
    render(<I18nProvider initial="en"><DesignSystemUpgradesSection workspaceContext={null} loadUpdates={(async () => ({ designSystems: [withWarnings] })) as never} /></I18nProvider>);
    await waitFor(() => expect(screen.getByTestId('ds-upgrade-warning-kept')).toBeTruthy());
    expect(screen.getByTestId('ds-upgrade-warning-kept').textContent).toBe('Version 1.4.0 was withdrawn in GitLab; this project keeps its pinned copy.');
    expect(screen.getByTestId('ds-upgrade-warning-gone').textContent).toBe('Version 1.3.0 was withdrawn in GitLab and is no longer available; move this project to another version.');
    expect(screen.queryByTestId('ds-upgrade-warning-fine')).toBeNull();
    expect(document.body.textContent!.replace(/GitLab/gu, '')).not.toMatch(GIT_WORDS);
  });

  it('a design system numbered 1, 2, 3… keeps whole numbers in the propose sheet', async () => {
    expect(suggestNextVersion('2.0.0', 'integer')).toBe('3');
    expect(suggestNextVersion(null, 'integer')).toBe('1');
    expect(versionProblem('3', '2.0.0', 'integer')).toBeNull();
    expect(versionProblem('2', '2.0.0', 'integer')).toBe('not-increasing');
    expect(versionProblem('3.1.0', '2.0.0', 'integer')).toBe('invalid');
    const propose = vi.fn(async () => ({ kind: 'published' as const, version: '3.0.0', iid: 1, commit: 'a'.repeat(40), digest: 'sha256:x', dependents: 0 }));
    render(<I18nProvider initial="en"><DesignSystemProposeVersionSheet designSystemId="acme" title="Acme DS" latestVersion="2.0.0" latestTag="v2" loadDependents={none as never} requiredApprovals={0} onClose={() => {}} propose={propose as never} /></I18nProvider>);
    const input = screen.getByDisplayValue('3') as HTMLInputElement;
    expect(document.body.textContent).toContain('2');
    fireEvent.change(input, { target: { value: '3.1.0' } });
    expect(screen.getByTestId('ds-propose-version-problem').textContent).toBe('Use a whole number, e.g. 3');
  });
});

const none = vi.fn(async () => ({ ...response, dependents: [] }));

describe('DesignSystemProposeVersionSheet (F14h §7)', () => {
  it('suggests the next minor, refuses non-increasing, publishes once with version + notes; direct CTA copy', async () => {
    expect(suggestNextVersion('1.4.2')).toBe('1.5.0');
    expect(suggestNextVersion(null)).toBe('1.0.0');
    expect(versionProblem('1.4.2', '1.4.2')).toBe('not-increasing');
    expect(versionProblem('v1.5.0', null)).toBe('invalid');
    const propose = vi.fn(async (_id: string, _body: unknown) => ({ kind: 'published' as const, version: '1.5.0', iid: 3, commit: 'c'.repeat(40), digest: 'sha256:x', dependents: 7 }));
    const onPublished = vi.fn();
    render(<I18nProvider initial="en"><DesignSystemProposeVersionSheet designSystemId="acme" title="Acme DS" latestVersion="1.4.2" loadDependents={none as never} requiredApprovals={0} onClose={vi.fn()} onPublished={onPublished} propose={propose as never} /></I18nProvider>);
    const input = screen.getByTestId('ds-propose-version') as HTMLInputElement;
    expect(input.value).toBe('1.5.0');
    expect(screen.getByTestId('ds-propose-cta').textContent).toBe('Publish version');
    fireEvent.change(input, { target: { value: '1.4.0' } });
    expect(screen.getByTestId('ds-propose-version-problem').textContent).toBe('Must be above 1.4.2');
    expect((screen.getByTestId('ds-propose-cta') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(input, { target: { value: '1.5.0' } });
    fireEvent.change(screen.getByTestId('ds-propose-notes'), { target: { value: 'Warmer neutrals' } });
    fireEvent.click(screen.getByTestId('ds-propose-cta'));
    await waitFor(() => expect(screen.getByTestId('ds-propose-sheet').getAttribute('data-mode')).toBe('published'));
    expect(propose).toHaveBeenCalledTimes(1);
    expect(propose.mock.calls[0]![1]).toEqual({ version: '1.5.0', notes: 'Warmer neutrals' });
    expect(screen.getByText('Version 1.5.0 published · 7 project(s) can update')).toBeTruthy();
    expect(onPublished).toHaveBeenCalled();
    expect(document.body.textContent!.replace(/GitLab/gu, '')).not.toMatch(GIT_WORDS);
  });

  it('approval policy: "Send for review" and the in-review sentence with the review link', async () => {
    const onViewReview = vi.fn();
    const propose = vi.fn(async () => ({ kind: 'in_review' as const, version: '1.5.0', iid: 3, webUrl: 'https://gitlab.example.test/x/-/merge_requests/3', approvals: { required: 1, current: 0 } }));
    render(<I18nProvider initial="en"><DesignSystemProposeVersionSheet designSystemId="acme" title="Acme DS" latestVersion="1.4.2" loadDependents={none as never} requiredApprovals={1} onClose={vi.fn()} onViewReview={onViewReview} propose={propose as never} /></I18nProvider>);
    expect(screen.getByTestId('ds-propose-cta').textContent).toBe('Send for review');
    expect(screen.getByText(/needs 1 approval/u)).toBeTruthy();
    fireEvent.click(screen.getByTestId('ds-propose-cta'));
    await waitFor(() => expect(screen.getByTestId('ds-propose-sheet').getAttribute('data-mode')).toBe('sent-for-review'));
    expect(screen.getByText('1.5.0 in review · 0 of 1 approvals')).toBeTruthy();
    expect(screen.getByTestId('ds-propose-open-gitlab').getAttribute('href')).toContain('merge_requests/3');
    // In-app review page first, GitLab second.
    fireEvent.click(screen.getByTestId('ds-propose-view-review'));
    expect(onViewReview).toHaveBeenCalledWith(3);
  });

  it('counts the projects using it from the same dependents read as the card (not a caller-supplied 0)', async () => {
    const loadDependents = vi.fn(async () => response);
    render(<I18nProvider initial="en"><DesignSystemProposeVersionSheet designSystemId="acme" title="Acme DS" latestVersion="1.5.0" loadDependents={loadDependents as never} requiredApprovals={1} onClose={vi.fn()} propose={vi.fn() as never} /></I18nProvider>);
    await waitFor(() => expect(screen.getByTestId('ds-propose-sentence').textContent).toContain('the 5 project(s) using this design system'));
    expect(loadDependents).toHaveBeenCalledWith('acme', {}, undefined);
  });
});
