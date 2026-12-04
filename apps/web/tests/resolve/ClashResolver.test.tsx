// @vitest-environment jsdom
// F14g W-rs-b — `ClashResolver`: opens with POST /resolve; lists every clash
// with its kind label; mounts ONE `VersionCompareView` (the expanded page row)
// and none for a code row (text preview) or a binary; Combine hidden for
// non-pages; a pick PUTs and re-renders; Continue → S4 → Accept sends BOTH
// expected heads; a failed combine shows the Try again / Keep yours / Take
// team's trio with the reason; Cancel after a pick asks before DELETE. No git
// vocabulary anywhere.

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectVersionId, ResolutionClash, ResolutionSession } from '@open-design/contracts';

import { ClashResolver } from '../../src/components/ClashResolver';
import { I18nProvider } from '../../src/i18n';
import { ProjectGitLabRequestError } from '../../src/providers/project-gitlab';

const compareProps: Array<{ from: string; to: string; initialPath: string | null | undefined; extra: string | null }> = [];
vi.mock('../../src/components/VersionCompareView', () => ({
  VersionCompareView: (props: { from: string; to: string; initialPath?: string | null; extraPane?: { ref: string } | null }) => {
    compareProps.push({ from: props.from, to: props.to, initialPath: props.initialPath, extra: props.extraPane?.ref ?? null });
    return <div data-testid="version-compare-view" data-from={props.from} data-to={props.to} data-path={props.initialPath ?? ''} data-extra={props.extraPane?.ref ?? ''} />;
  },
}));

afterEach(() => { cleanup(); compareProps.length = 0; });

const GIT_WORDS = /\b(?:sha|commit|branch|HEAD|revert|checkout|merge|rebase|push|pull|clone|MR|repo|conflicts?|markers?)\b/u;
const HEX40 = /[0-9a-f]{40}/u;
const OWN = 'c'.repeat(40) as ProjectVersionId;
const TEAM = 'd'.repeat(40) as ProjectVersionId;
const BASE = 'b'.repeat(40) as ProjectVersionId;
const A = 'a'.repeat(40);
const E = 'e'.repeat(40);
const actor = { kind: 'user' as const, displayName: 'Chen' };
const NOW = Date.now();

const clash = (over: Partial<ResolutionClash> = {}): ResolutionClash => ({ path: 'index.html', kind: 'both-changed', fileKind: 'page', mine: { blob: A, mode: '100644', size: 10 }, theirs: { blob: E, mode: '100644', size: 12 }, binary: false, large: false, prompts: { mine: { runId: 'run-u', versionId: OWN, actor, createdAt: NOW, excerpt: 'Make the hero bold' }, theirs: { runId: 'run-v', versionId: TEAM, actor, createdAt: NOW, excerpt: 'Add pricing' } }, ...over });
const session = (over: Partial<ResolutionSession> = {}): ResolutionSession => ({
  id: 's1', projectId: 'p1', ownHead: OWN, teamHead: TEAM, mergeBase: BASE,
  clashes: [clash(), clash({ path: 'styles/tokens.css', fileKind: 'code', prompts: { mine: null, theirs: null } }), clash({ path: 'hero.png', fileKind: 'asset', binary: true, kind: 'both-added', prompts: { mine: null, theirs: null } })],
  autoKept: ['app.js'],
  picks: { 'index.html': { choice: 'mine' }, 'styles/tokens.css': { choice: 'mine' }, 'hero.png': { choice: 'mine' } },
  staging: 'f'.repeat(40), pending: 0, state: 'ready', extraWrites: [], createdAt: NOW, updatedAt: NOW, expiresAt: NOW + 1000, ...over,
});

function mount(seams: Partial<{ open: unknown; fetchSession: unknown; pick: unknown; combine: unknown; accept: unknown; discard: unknown; fetchVersionFile: unknown }>, extra: Partial<React.ComponentProps<typeof ClashResolver>> = {}) {
  const onClose = vi.fn();
  render(
    <I18nProvider initial="en">
      <ClashResolver projectId="p1" projectName="Checkout redesign" onClose={onClose}
        open={(seams.open ?? vi.fn(async () => session())) as never}
        fetchSession={(seams.fetchSession ?? vi.fn(async () => session())) as never}
        pick={(seams.pick ?? vi.fn()) as never}
        combine={(seams.combine ?? vi.fn()) as never}
        accept={(seams.accept ?? vi.fn()) as never}
        discard={(seams.discard ?? vi.fn(async () => undefined)) as never}
        fetchVersionFile={(seams.fetchVersionFile ?? vi.fn(async () => 'a{}')) as never}
        {...extra}
      />
    </I18nProvider>,
  );
  return { onClose };
}

describe('ClashResolver (W-rs-b)', () => {
  it('S1: one compare view for the expanded page (team → yours), text preview for code, size for binary, Combine only on the page; a pick PUTs', async () => {
    const pick = vi.fn(async (_p: string, body: { path: string; choice: string }) => session({ picks: { ...session().picks, [body.path]: { choice: body.choice as 'theirs' } } }));
    mount({ pick });
    expect(screen.getByTestId('clash-resolver').getAttribute('data-screen')).toBe('S0');
    await waitFor(() => expect(screen.getByTestId('clash-resolver').getAttribute('data-screen')).toBe('S1'));
    expect(screen.getByTestId('resolve-title').textContent).toContain('Checkout redesign');
    expect(screen.getByTestId('resolve-title').textContent).toContain('pages: 1, files: 3');
    const compares = screen.getAllByTestId('version-compare-view');
    expect(compares).toHaveLength(1);
    expect(compares[0]!.getAttribute('data-from')).toBe(TEAM);
    expect(compares[0]!.getAttribute('data-to')).toBe(OWN);
    expect(compares[0]!.getAttribute('data-path')).toBe('index.html');
    expect(screen.getByTestId('resolve-combine-index.html')).toBeTruthy();
    expect(screen.queryByTestId('resolve-combine-styles/tokens.css')).toBeNull();
    expect(screen.queryByTestId('resolve-combine-hero.png')).toBeNull();
    expect(screen.getByTestId('resolve-row-hero.png').textContent).toContain('added on both sides');
    expect(screen.getByTestId('resolve-row-hero.png').textContent).toContain('binary');
    expect(screen.getByTestId('resolve-row-styles/tokens.css').textContent).toContain('text');
    // Expand the code row: text preview; only ONE row is ever expanded, so the page's compare view unmounts.
    fireEvent.click(screen.getByTestId('resolve-row-styles/tokens.css').querySelector('button')!);
    await waitFor(() => expect(screen.queryAllByTestId('version-compare-view')).toHaveLength(0));
    await waitFor(() => expect(screen.getByTestId('resolve-row-styles/tokens.css').querySelectorAll('pre')).toHaveLength(2));
    // Pick Take team's on tokens.css.
    const radios = screen.getByTestId('resolve-row-styles/tokens.css').querySelectorAll('input[type=radio]');
    fireEvent.click(radios[1]!);
    await waitFor(() => expect(pick).toHaveBeenCalledWith('p1', { path: 'styles/tokens.css', choice: 'theirs' }, undefined));
    await waitFor(() => expect(screen.getByTestId('resolve-row-styles/tokens.css').getAttribute('data-pick')).toBe('theirs'));
    const text = document.body.textContent ?? '';
    expect(text).not.toMatch(GIT_WORDS);
    expect(text).not.toMatch(HEX40);
  });

  it('Continue → S4 summary (auto-kept shown) → Accept sends both expected heads; accepted → onAccepted + done', async () => {
    const accept = vi.fn(async () => ({ version: { versionId: A }, pushed: true, materialized: ['index.html', 'styles/tokens.css', 'hero.png'] }));
    const onAccepted = vi.fn();
    mount({ accept }, { onAccepted });
    await waitFor(() => expect(screen.getByTestId('clash-resolver').getAttribute('data-screen')).toBe('S1'));
    fireEvent.click(screen.getByTestId('resolve-continue'));
    expect(screen.getByTestId('clash-resolver').getAttribute('data-screen')).toBe('S4');
    expect(screen.getByTestId('resolve-summary').textContent).toContain('app.js kept yours automatically');
    expect(screen.queryByTestId('resolve-extra-writes')).toBeNull(); // none written outside the page
    expect(screen.getByTestId('resolve-summary').textContent).toContain('Keep yours');
    fireEvent.click(screen.getByTestId('resolve-accept'));
    await waitFor(() => expect(accept).toHaveBeenCalledWith('p1', { expectedOwnHead: OWN, expectedTeamHead: TEAM }, undefined));
    await waitFor(() => expect(screen.getByTestId('clash-resolver').getAttribute('data-screen')).toBe('done'));
    expect(onAccepted).toHaveBeenCalledTimes(1);
    // Item 13: the sentence counts every file the resolution changed, not pages only.
    expect(screen.getByTestId('resolve-done').textContent).toContain('Combined with the team version · 3 file(s) updated');
  });

  it('combining disables Continue and shows S2 with both requests; liveVersion → combined → S3 with the staging pane; a failed combine lists the reason with Try again', async () => {
    let live = session();
    const combine = vi.fn(async () => { live = session({ picks: { ...live.picks, 'index.html': { choice: 'combining', runId: 'r1', conversationId: 'c1' } }, state: 'combining', pending: 1 }); return { runId: 'r1', conversationId: 'c1', session: live }; });
    const fetchSession = vi.fn(async () => live);
    const onCancelRun = vi.fn(async () => undefined);
    const open = vi.fn(async () => live);
    const seams = { open: open as never, fetchSession: fetchSession as never, pick: vi.fn() as never, combine: combine as never, accept: vi.fn() as never, discard: vi.fn() as never, fetchVersionFile: vi.fn(async () => '') as never };
    const tree = (liveVersion: number) => (
      <I18nProvider initial="en">
        <ClashResolver projectId="p1" projectName="P" onClose={vi.fn()} liveVersion={liveVersion} onCancelRun={onCancelRun} {...seams} />
      </I18nProvider>
    );
    const { rerender } = render(tree(0));
    await waitFor(() => expect(screen.getByTestId('clash-resolver').getAttribute('data-screen')).toBe('S1'));
    fireEvent.click(screen.getByTestId('resolve-combine-index.html'));
    await waitFor(() => expect(screen.getByTestId('clash-resolver').getAttribute('data-screen')).toBe('S2'));
    expect(screen.getByTestId('resolve-combining').textContent).toContain('Add pricing');
    expect(screen.getByTestId('resolve-combining').textContent).toContain('Make the hero bold');
    expect(screen.getByTestId('resolve-sentence').textContent).toContain('The agent is redoing index.html on top of the team version');
    fireEvent.click(screen.getByTestId('resolve-cancel-combining'));
    expect(onCancelRun).toHaveBeenCalledWith('r1');
    // The run finishes: the host bumps liveVersion; the session now holds a combined pick → S3 with the third pane.
    live = session({ picks: { ...live.picks, 'index.html': { choice: 'combined', blob: 'f'.repeat(40), runId: 'r1' } }, staging: '9'.repeat(40), state: 'ready' });
    rerender(tree(1));
    await waitFor(() => expect(screen.getByTestId('clash-resolver').getAttribute('data-screen')).toBe('S3'));
    const compare = screen.getByTestId('version-compare-view');
    expect(compare.getAttribute('data-extra')).toBe('9'.repeat(40));
    expect(compare.getAttribute('data-from')).toBe(TEAM);
    fireEvent.click(screen.getByTestId('resolve-accept-combined'));
    expect(screen.getByTestId('clash-resolver').getAttribute('data-screen')).toBe('S1');
    expect(screen.getByTestId('resolve-review-index.html')).toBeTruthy();
    // A failed combine: the row shows the reason + Try again; Continue stays enabled (unresolved is a pick to fix, not a live run).
    live = session({ picks: { ...live.picks, 'index.html': { choice: 'unresolved', lastRunId: 'r2', reason: 'markers' } }, state: 'picking', pending: 1 });
    rerender(tree(2));
    await waitFor(() => expect(screen.getByTestId('resolve-row-index.html').getAttribute('data-pick')).toBe('unresolved'));
    expect(screen.getByTestId('resolve-row-index.html').textContent).toContain('The result was not usable.');
    // Item 14: the inline trio — Try again / Keep yours / Take team's.
    const trio = screen.getByTestId('resolve-failure-index.html');
    expect(Array.from(trio.querySelectorAll('button')).map((b) => b.textContent)).toEqual(['Try again', 'Keep yours', "Take team's"]);
    expect(document.body.textContent ?? '').not.toMatch(GIT_WORDS);
  });

  it('Cancel with a pick made asks first; confirming DELETEs and closes; TOO_OLD renders the admin sentence with no Try again', async () => {
    const discard = vi.fn(async () => undefined);
    const pick = vi.fn(async () => session({ picks: { ...session().picks, 'hero.png': { choice: 'theirs' } } }));
    const { onClose } = mount({ discard, pick });
    await waitFor(() => expect(screen.getByTestId('clash-resolver').getAttribute('data-screen')).toBe('S1'));
    fireEvent.click(screen.getByTestId('resolve-row-hero.png').querySelectorAll('input[type=radio]')[1]!);
    await waitFor(() => expect(screen.getByTestId('resolve-row-hero.png').getAttribute('data-pick')).toBe('theirs'));
    const cancelBtn = screen.getByTestId('resolve-cancel');
    cancelBtn.focus();
    fireEvent.click(cancelBtn);
    const dialog = screen.getByTestId('resolve-discard-confirm');
    expect(dialog.textContent).toContain('Stop resolving? Your work stays as it is.');
    // Item 15: a real dialog — role, focus moves in, Escape closes and focus returns to the opener.
    expect(dialog.getAttribute('role')).toBe('dialog');
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByTestId('resolve-discard-confirm')).toBeNull();
    expect(document.activeElement).toBe(cancelBtn);
    expect(discard).not.toHaveBeenCalled();
    fireEvent.click(cancelBtn);
    expect(discard).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('resolve-discard-yes'));
    await waitFor(() => expect(discard).toHaveBeenCalledWith('p1', undefined));
    expect(onClose).toHaveBeenCalled();
    cleanup();
    mount({ open: vi.fn(async () => { throw new ProjectGitLabRequestError(501, 'GITLAB_CONFLICTS_GIT_TOO_OLD', 'old'); }) });
    await waitFor(() => expect(screen.getByTestId('clash-resolver').getAttribute('data-screen')).toBe('error'));
    expect(screen.getByTestId('resolve-sentence').textContent).toContain('needs a newer setup on the server; ask your admin');
    expect(screen.queryByText('Try again')).toBeNull();
  });
});
