// @vitest-environment jsdom
// W-1 (UI half) — the Publish sheet drives `POST /publish/preflight` on open,
// sends exactly one `POST /publish` with the preflighted head, re-preflights
// once on HISTORY_REF_MOVED, and never shows git vocabulary; the namespace
// picker lists only ≥ 40 groups with policy copy and falls back to "Only me"
// on 428 with a Connect hint.

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitLabGroupsResponse, PublishPreflight } from '@open-design/contracts';

import { PublishSheet } from '../../src/components/PublishSheet';
import { GitLabNamespacePicker } from '../../src/components/new-project/GitLabNamespacePicker';
import { I18nProvider } from '../../src/i18n';
import { ProjectGitLabRequestError } from '../../src/providers/project-gitlab';
import { GitLabScopeRequiredError, UserAccountError } from '../../src/providers/user-account';
import { authSessionStore } from '../../src/runtime/auth/use-auth-session';
import { workspaceContextFixture } from '../helpers/workspace-context';
import { setMemorySubject } from '../helpers/memory-auth-session';

beforeEach(() => authSessionStore.reset());
afterEach(() => { cleanup(); authSessionStore.reset(); });

const GIT_WORDS = /\b(?:sha|commit|branch|HEAD|revert|checkout|merge|rebase|push|pull|clone|MR|repo)\b/u;
const V = 'a'.repeat(40);
const pre = (over: Partial<PublishPreflight> = {}): PublishPreflight => ({
  ownHead: V, teamHead: 'b'.repeat(40), mergeBase: 'b'.repeat(40), aheadOfTeam: 3, behindTeam: 0,
  changes: [{ path: 'pricing.html', status: 'A', kind: 'page' }, { path: 'index.html', status: 'M', kind: 'page' }, { path: 'old-hero.svg', status: 'D', kind: 'asset' }],
  clashes: [], policy: { mergePolicy: 'direct_merge', requiredApprovals: 0 }, review: null, pagesUrl: null, ...over,
});
const limited = () => new ProjectGitLabRequestError(429, 'GITLAB_LEASE_RATE_LIMITED', 'too many GitLab operations; wait a moment', { retryAfterSec: 2, retryable: true });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { resolve, promise };
}

describe('PublishSheet (W-1)', () => {
  it('F14h: a design system offers "publish as version <next>" (on by default) and sends it in the ONE publish request; off sends none', async () => {
    const publish = vi.fn().mockResolvedValue({ kind: 'in_review', iid: 4, webUrl: 'https://g/x', approvals: { required: 1, current: 0 }, pagesUrl: null, version: '1.1.0' });
    render(<I18nProvider initial="zh-CN"><PublishSheet projectId="ds-acme" projectName="Acme" teamName="T" onClose={vi.fn()} preflight={async () => pre({ policy: { mergePolicy: 'requires_approval', requiredApprovals: 1 } })} publish={publish} designSystemVersion={{ latestVersion: '1.0.0', latestTag: 'v1.0.0' }} /></I18nProvider>);
    await waitFor(() => expect(screen.getByTestId('publish-ds-version-input')).toHaveProperty('value', '1.1.0'));
    expect(screen.getByTestId('publish-ds-version').textContent).toContain('合并后发布为版本 1.1.0');
    fireEvent.change(screen.getByTestId('publish-ds-version-notes'), { target: { value: 'Warmer' } });
    fireEvent.click(screen.getByTestId('publish-cta'));
    await waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
    expect(publish.mock.calls[0]![1]).toEqual({ expectedOwnHead: V, designSystemVersion: { version: '1.1.0', notes: 'Warmer' } });
  });

  it('F14h: an invalid version is never sent; turning the option off publishes content only', async () => {
    const publish = vi.fn().mockResolvedValue({ kind: 'merged', iid: 4, mergeCommit: V, webUrl: 'https://g/x', pagesUrl: null });
    render(<I18nProvider initial="en"><PublishSheet projectId="ds-acme" projectName="Acme" teamName="T" onClose={vi.fn()} preflight={async () => pre()} publish={publish} designSystemVersion={{ latestVersion: '1.0.0', latestTag: 'v1.0.0' }} /></I18nProvider>);
    await screen.findByTestId('publish-ds-version-input');
    fireEvent.change(screen.getByTestId('publish-ds-version-input'), { target: { value: '0.9.0' } });
    expect(await screen.findByTestId('publish-ds-version-problem')).toBeTruthy();
    fireEvent.click(screen.getByTestId('publish-cta'));
    expect(publish).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('publish-ds-version-toggle'));
    fireEvent.click(screen.getByTestId('publish-cta'));
    await waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
    expect(publish.mock.calls[0]![1]).toEqual({ expectedOwnHead: V });
  });

  it('typed lease denial offers a localized wait and one explicit fresh preflight with the original workspace pair', async () => {
    const workspace = workspaceContextFixture({ workspaceId: 'target', workspaceMemberId: 'target-member' });
    const next = deferred<PublishPreflight>();
    const preflight = vi.fn().mockRejectedValueOnce(limited()).mockReturnValueOnce(next.promise);
    const publish = vi.fn();
    render(<I18nProvider initial="zh-CN"><PublishSheet projectId="p1" projectName="P" teamName="T" workspaceContext={workspace} onClose={vi.fn()} preflight={preflight} publish={publish} /></I18nProvider>);
    await screen.findByText('GitLab 请求过于频繁，请等待 2 秒后重试。');
    const retry = screen.getByTestId('publish-retry');
    expect(retry.textContent).toBe('重试');
    expect(preflight).toHaveBeenCalledTimes(1);
    fireEvent.click(retry);
    await waitFor(() => expect(screen.getByTestId('publish-retry')).toHaveProperty('disabled', true));
    fireEvent.click(screen.getByTestId('publish-retry'));
    expect(preflight).toHaveBeenCalledTimes(2);
    expect(publish).not.toHaveBeenCalled();
    await act(async () => next.resolve(pre({ policy: { mergePolicy: 'requires_approval', requiredApprovals: 1 } })));
    await waitFor(() => expect(screen.getByTestId('publish-sheet').getAttribute('data-mode')).toBe('clean-approval'));
    expect(preflight.mock.calls).toEqual([['p1', workspace], ['p1', workspace]]);
    expect(publish).not.toHaveBeenCalled();
  });

  it('a publish lease denial rechecks first, preserves title/note, and publishes again only after a fresh explicit confirmation', async () => {
    const preflight = vi.fn().mockResolvedValueOnce(pre()).mockResolvedValueOnce(pre({ ownHead: 'd'.repeat(40) }));
    const publish = vi.fn().mockRejectedValueOnce(limited()).mockResolvedValueOnce({ kind: 'merged', iid: 1, mergeCommit: 'e'.repeat(40), webUrl: 'u', pagesUrl: null });
    render(<I18nProvider initial="en"><PublishSheet projectId="p1" projectName="P" teamName="T" onClose={vi.fn()} preflight={preflight} publish={publish} /></I18nProvider>);
    await screen.findByTestId('publish-title');
    fireEvent.change(screen.getByTestId('publish-title'), { target: { value: 'Keep this title' } });
    fireEvent.change(screen.getByTestId('publish-note'), { target: { value: 'Keep this note' } });
    fireEvent.click(screen.getByTestId('publish-cta'));
    fireEvent.click(await screen.findByTestId('publish-retry'));
    await screen.findByTestId('publish-title');
    expect(screen.getByTestId('publish-title')).toHaveProperty('value', 'Keep this title');
    expect(screen.getByTestId('publish-note')).toHaveProperty('value', 'Keep this note');
    expect(preflight).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('publish-cta'));
    await waitFor(() => expect(publish).toHaveBeenCalledTimes(2));
    expect(publish.mock.calls[1]).toEqual(['p1', { expectedOwnHead: 'd'.repeat(40), title: 'Keep this title', note: 'Keep this note' }, undefined]);
  });

  it.each([
    ['GITLAB_LEASE_RATE_LIMITED', { retryable: false, retryAfterSec: 2 }],
    ['GITLAB_FORBIDDEN', { retryable: true, retryAfterSec: 2 }],
  ])('does not offer the lease retry for %s with incompatible retry details', async (code, details) => {
    const preflight = vi.fn().mockRejectedValue(new ProjectGitLabRequestError(403, code as string, 'denied', details as Record<string, unknown>));
    render(<I18nProvider initial="en"><PublishSheet projectId="p1" projectName="P" teamName="T" onClose={vi.fn()} preflight={preflight} /></I18nProvider>);
    await waitFor(() => expect(screen.getByTestId('publish-sheet').getAttribute('data-mode')).toMatch(/error|gitlab-refused/u));
    expect(screen.queryByTestId('publish-retry')).toBeNull();
    expect(preflight).toHaveBeenCalledTimes(1);
  });

  it.each(['project', 'workspace', 'account'] as const)('ignores a late retry result after its %s owner changes', async (owner) => {
    const workspace = workspaceContextFixture({ workspaceId: 'original', workspaceMemberId: 'original-member' });
    const late = deferred<PublishPreflight>();
    const current = pre({ changes: [{ path: 'current.html', status: 'A', kind: 'page' }] });
    const preflight = vi.fn().mockRejectedValueOnce(limited()).mockReturnValueOnce(late.promise).mockResolvedValue(current);
    const publish = vi.fn();
    const props = { projectId: 'p1', projectName: 'P', teamName: 'T', workspaceContext: workspace, onClose: vi.fn(), preflight, publish };
    const ui = (next = props) => <I18nProvider initial="en"><PublishSheet {...next} /></I18nProvider>;
    const { rerender } = render(ui());
    fireEvent.click(await screen.findByTestId('publish-retry'));
    if (owner === 'account') await setMemorySubject('next-account');
    else rerender(ui(owner === 'project' ? { ...props, projectId: 'p2' } : { ...props, workspaceContext: workspaceContextFixture({ workspaceId: 'next', workspaceMemberId: 'next-member' }) }));
    await screen.findByText('current.html');
    await act(async () => late.resolve(pre({ changes: [{ path: 'retired.html', status: 'A', kind: 'page' }] })));
    expect(screen.queryByText('retired.html')).toBeNull();
    expect(screen.getByText('current.html')).toBeTruthy();
    expect(publish).not.toHaveBeenCalled();
  });

  it.each(['project', 'account', 'unmount'] as const)('does not deliver a late publication to the next %s owner', async (owner) => {
    const result = deferred<{ kind: 'merged'; iid: number; mergeCommit: string; webUrl: string; pagesUrl: null }>();
    const onPublished = vi.fn();
    const props = { projectId: 'p1', projectName: 'P', teamName: 'T', onClose: vi.fn(), onPublished, preflight: vi.fn(async () => pre()), publish: vi.fn(() => result.promise) };
    const ui = (projectId = 'p1') => <I18nProvider initial="en"><PublishSheet {...props} projectId={projectId} /></I18nProvider>;
    const { rerender, unmount } = render(ui());
    fireEvent.click(await screen.findByTestId('publish-cta'));
    await waitFor(() => expect(props.publish).toHaveBeenCalledTimes(1));
    if (owner === 'unmount') unmount();
    else if (owner === 'account') await setMemorySubject('next-publisher');
    else rerender(ui('p2'));
    await act(async () => result.resolve({ kind: 'merged', iid: 1, mergeCommit: V, webUrl: 'u', pagesUrl: null }));
    expect(onPublished).not.toHaveBeenCalled();
    expect(screen.queryByText('Published to T')).toBeNull();
  });

  it('#9: Flow snapshot files fold into one canvas-snapshots row below the changes and stay out of the list', async () => {
    const preflight = vi.fn(async () => pre({ aheadOfTeam: 3, aheadOfTeamCanvasSnapshots: 2, changes: [
      { path: 'pricing.html', status: 'A', kind: 'page' },
      { path: 'od-flow/flow.json', status: 'M', kind: 'asset' },
      ...Array.from({ length: 8 }, (_, i) => ({ path: `od-flow/images/${String(i).repeat(64)}.png`, status: 'A' as const, kind: 'asset' as const })),
    ] }));
    render(<I18nProvider initial="en"><PublishSheet projectId="p1" projectName="P" teamName="T" onClose={vi.fn()} preflight={preflight as never} publish={vi.fn() as never} /></I18nProvider>);
    await waitFor(() => expect(screen.getByTestId('publish-sheet').getAttribute('data-mode')).toBe('clean-direct'));
    expect(screen.getByTestId('publish-changes').querySelectorAll('li')).toHaveLength(1);
    expect(screen.getByTestId('publish-changes').textContent).not.toContain('od-flow');
    expect(screen.getByTestId('publish-canvas-snapshots-toggle').textContent).toBe('Canvas snapshots ×9');
    expect(screen.getByText('Your work is 3 version(s) ahead of the team version, 2 of them canvas snapshots.')).toBeTruthy();
    fireEvent.click(screen.getByTestId('publish-canvas-snapshots-toggle'));
    expect(screen.getByTestId('publish-canvas-snapshots').textContent).toContain('od-flow/flow.json');
  });

  it('direct: preflight on open, one publish with the preflighted head, merged copy; no git words', async () => {
    const preflight = vi.fn(async () => pre());
    const publish = vi.fn(async (_id: string, _body: unknown) => ({ kind: 'merged' as const, iid: 1, mergeCommit: 'c'.repeat(40), webUrl: 'https://gitlab.example.test/x/-/merge_requests/1', pagesUrl: null }));
    const onPublished = vi.fn();
    render(<I18nProvider initial="en"><PublishSheet projectId="p1" projectName="Checkout redesign" teamName="Platform Design" onClose={vi.fn()} onPublished={onPublished} preflight={preflight as never} publish={publish as never} /></I18nProvider>);
    expect(screen.getByTestId('publish-sheet').getAttribute('data-mode')).toBe('checking');
    await waitFor(() => expect(screen.getByTestId('publish-sheet').getAttribute('data-mode')).toBe('clean-direct'));
    expect(preflight).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Your work is 3 versions ahead of the team version.')).toBeTruthy();
    expect(screen.getByTestId('publish-changes').textContent).toContain('pricing.html');
    expect(screen.getByText(/Platform Design publishes directly/u)).toBeTruthy();
    fireEvent.change(screen.getByTestId('publish-title'), { target: { value: 'Hero' } });
    fireEvent.click(screen.getByTestId('publish-cta'));
    await waitFor(() => expect(screen.getByTestId('publish-sheet').getAttribute('data-mode')).toBe('merged'));
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0]![1]).toEqual({ expectedOwnHead: V, title: 'Hero' });
    expect(onPublished).toHaveBeenCalledWith(expect.objectContaining({ kind: 'merged' }));
    expect(screen.getByText('Published to Platform Design')).toBeTruthy();
    expect(document.body.textContent!.replace(/GitLab/gu, '')).not.toMatch(GIT_WORDS);
  });

  it('approval: "Send for review" then the in-review strip; approved → status + View review only; clashes → Resolve clashes CTA', async () => {
    const preflight = vi.fn(async () => pre({ policy: { mergePolicy: 'requires_approval', requiredApprovals: 1 } }));
    const publish = vi.fn(async () => ({ kind: 'in_review' as const, iid: 3, webUrl: 'https://gitlab.example.test/x/-/merge_requests/3', approvals: { required: 1, current: 0 }, pagesUrl: null }));
    render(<I18nProvider initial="en"><PublishSheet projectId="p1" projectName="P" teamName="Marketing / Web" onClose={vi.fn()} preflight={preflight as never} publish={publish as never} /></I18nProvider>);
    await waitFor(() => expect(screen.getByTestId('publish-cta').textContent).toBe('Send for review'));
    expect(screen.getByText(/Marketing \/ Web needs 1 approval/u)).toBeTruthy();
    fireEvent.click(screen.getByTestId('publish-cta'));
    await waitFor(() => expect(screen.getByTestId('publish-sheet').getAttribute('data-mode')).toBe('sent-for-review'));
    expect(screen.getByText(/In review · 0 of 1 approvals/u)).toBeTruthy();
    expect(screen.getByTestId('publish-open-gitlab').getAttribute('href')).toContain('merge_requests/3');
    cleanup();
    const approved = vi.fn(async () => pre({ policy: { mergePolicy: 'requires_approval', requiredApprovals: 1 }, review: { iid: 3, state: 'opened', approvals: 1, required: 1, webUrl: 'u', updatedAt: Date.now(), canMerge: true } }));
    const onViewReview = vi.fn();
    render(<I18nProvider initial="en"><PublishSheet projectId="p1" projectName="P" teamName="Marketing / Web" onClose={vi.fn()} onViewReview={onViewReview} preflight={approved as never} publish={publish as never} /></I18nProvider>);
    await waitFor(() => expect(screen.getByTestId('publish-sheet').getAttribute('data-mode')).toBe('approved'));
    expect(screen.queryByTestId('publish-cta')).toBeNull();
    fireEvent.click(screen.getByTestId('publish-view-review'));
    expect(onViewReview).toHaveBeenCalledWith(3);
    cleanup();
    const clashes = vi.fn(async () => pre({ behindTeam: 1, clashes: ['index.html'] }));
    render(<I18nProvider initial="en"><PublishSheet projectId="p1" projectName="P" teamName={null} onClose={vi.fn()} preflight={clashes as never} publish={publish as never} /></I18nProvider>);
    await waitFor(() => expect(screen.getByTestId('publish-sheet').getAttribute('data-mode')).toBe('clashes'));
    expect(screen.queryByTestId('publish-cta')).toBeNull();
    expect(screen.queryByTestId('publish-resolve')).toBeNull(); // no onResolve → no CTA
    expect(screen.getByText(/index\.html changed on both sides/u)).toBeTruthy();
    expect(screen.queryByText(/later update/u)).toBeNull();
    cleanup();
    // F14g: with `onResolve` the clash mode carries the "Resolve clashes" CTA and never POSTs publish.
    const onResolve = vi.fn();
    render(<I18nProvider initial="en"><PublishSheet projectId="p1" projectName="P" teamName={null} onClose={vi.fn()} onResolve={onResolve} preflight={clashes as never} publish={publish as never} /></I18nProvider>);
    await waitFor(() => expect(screen.getByTestId('publish-resolve').textContent).toBe('Resolve clashes'));
    const publishCalls = publish.mock.calls.length;
    fireEvent.click(screen.getByTestId('publish-resolve'));
    expect(onResolve).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls.length).toBe(publishCalls);
  });

  it('REQ_ID_COLLISION: the sheet warns and "Move mine to a new id" calls reid for each id, then checks again; a refusal shows the reason', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      if (String(url).includes('/requirements/req-2/reid')) {
        return new Response(JSON.stringify({ error: { code: 'REQ_REID_REFUSED', message: 'wait for the running task to finish' } }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ from: 'req-1', to: 'req-1-abcdef', moved: [], relinkedPages: [], movedAnnotations: 0, resumed: false, summary: {} }), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    try {
      const preflight = vi.fn(async () => pre());
      const publish = vi.fn().mockRejectedValue(new ProjectGitLabRequestError(409, 'REQ_ID_COLLISION', 'collision', { requirements: ['req-1'], action: 'reid' }));
      render(<I18nProvider initial="en"><PublishSheet projectId="p1" projectName="P" teamName="T" onClose={vi.fn()} preflight={preflight} publish={publish} /></I18nProvider>);
      fireEvent.click(await screen.findByTestId('publish-cta'));
      await waitFor(() => expect(screen.getByTestId('publish-sentence').textContent).toMatch(/req-1/));
      expect(screen.getByTestId('publish-sentence').textContent).toContain('⚠');
      fireEvent.click(screen.getByTestId('publish-cta'));
      await waitFor(() => expect(calls).toContain('POST /api/projects/p1/requirements/req-1/reid'));
      await waitFor(() => expect(preflight).toHaveBeenCalledTimes(2));

      // Two collisions, the second refused: what moved and why the rest did not are shown.
      cleanup();
      const publish2 = vi.fn().mockRejectedValue(new ProjectGitLabRequestError(409, 'REQ_ID_COLLISION', 'collision', { requirements: ['req-1', 'req-2'], action: 'reid' }));
      render(<I18nProvider initial="en"><PublishSheet projectId="p1" projectName="P" teamName="T" onClose={vi.fn()} preflight={async () => pre()} publish={publish2} /></I18nProvider>);
      fireEvent.click(await screen.findByTestId('publish-cta'));
      await waitFor(() => expect(screen.getByTestId('publish-sentence').textContent).toMatch(/req-2/));
      fireEvent.click(screen.getByTestId('publish-cta'));
      await waitFor(() => expect(screen.getByTestId('publish-sentence').textContent).toMatch(/Moved req-1 → req-1-abcdef; the next one was refused: wait for the running task to finish/));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('HISTORY_REF_MOVED re-preflights exactly once; GITLAB_FORBIDDEN shows the verbatim message', async () => {
    let head = V;
    const preflight = vi.fn(async () => pre({ ownHead: head }));
    const publish = vi.fn(async () => { head = 'd'.repeat(40); throw new ProjectGitLabRequestError(409, 'HISTORY_REF_MOVED', 'moved'); });
    render(<I18nProvider initial="en"><PublishSheet projectId="p1" projectName="P" teamName="T" onClose={vi.fn()} preflight={preflight as never} publish={publish as never} /></I18nProvider>);
    await waitFor(() => expect(screen.getByTestId('publish-cta')).toBeTruthy());
    fireEvent.click(screen.getByTestId('publish-cta'));
    await waitFor(() => expect(preflight).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId('publish-sheet').getAttribute('data-mode')).toBe('clean-direct'));
    cleanup();
    const forbidden = vi.fn(async () => { throw new ProjectGitLabRequestError(403, 'GITLAB_FORBIDDEN', 'GitLab: 403', { gitlabMessage: '403 Forbidden - You are not allowed to merge this merge request' }); });
    render(<I18nProvider initial="en"><PublishSheet projectId="p1" projectName="P" teamName="T" onClose={vi.fn()} preflight={vi.fn(async () => pre()) as never} publish={forbidden as never} /></I18nProvider>);
    await waitFor(() => expect(screen.getByTestId('publish-cta')).toBeTruthy());
    fireEvent.click(screen.getByTestId('publish-cta'));
    await waitFor(() => expect(screen.getByTestId('publish-sheet').getAttribute('data-mode')).toBe('gitlab-refused'));
    expect(screen.getByTestId('publish-sentence').textContent).toContain("GitLab didn't allow this: 403 Forbidden - You are not allowed to merge this merge request");
  });
});

describe('GitLabNamespacePicker (W-1)', () => {
  const groups: GitLabGroupsResponse = {
    personal: { workspaceId: 'ws-me', fullPath: 'ada', mergePolicy: 'direct_merge' },
    items: [
      { id: 100, fullPath: 'platform-design', fullName: 'Platform Design', accessLevel: 40, workspaceId: 'ws-100', workspaceMemberId: 'member-100', lifecycleState: 'active', mergePolicy: 'direct_merge', requiredApprovals: 0, parentId: null, isWorkspace: true, projectCreationLevel: null },
      { id: 200, fullPath: 'marketing/web', fullName: 'Marketing / Web', accessLevel: 50, workspaceId: 'ws-200', workspaceMemberId: 'member-200', lifecycleState: 'active', mergePolicy: 'requires_approval', requiredApprovals: 1, parentId: 99, isWorkspace: true, projectCreationLevel: null },
      { id: 300, fullPath: 'dev-only', fullName: 'Dev only', accessLevel: 30, workspaceId: 'ws-300', workspaceMemberId: 'member-300', lifecycleState: 'active', mergePolicy: 'direct_merge', requiredApprovals: 0, parentId: null, isWorkspace: true, projectCreationLevel: null },
    ],
    page: 1, perPage: 100, total: 3,
  };

  it('requests minAccessLevel=30&refresh=1, lists the groups the creation level admits with policy copy, and reports the choice', async () => {
    const fetchGroups = vi.fn(async () => groups);
    const onChange = vi.fn();
    render(<I18nProvider initial="en"><GitLabNamespacePicker value={{ kind: 'personal' }} onChange={onChange} fetchGroups={fetchGroups as never} /></I18nProvider>);
    await waitFor(() => expect(screen.getAllByTestId('gitlab-namespace-group')).toHaveLength(2));
    expect(fetchGroups).toHaveBeenCalledWith({ minAccessLevel: 30, refresh: true });
    const options = screen.getAllByTestId('gitlab-namespace-group').map((o) => o.textContent);
    // `dev-only`: a Developer where the creation level is unknown (GitLab's default, Maintainer).
    expect(options).toEqual(['Platform Design · publishes directly', 'Marketing / Web · needs 1 approval']);
    expect(screen.getByText('Only teams where you can create projects are listed.')).toBeTruthy();
    fireEvent.change(screen.getByTestId('gitlab-namespace-select'), { target: { value: 'group:200' } });
    expect(onChange).toHaveBeenCalledWith({ kind: 'group', groupId: 200, fullPath: 'marketing/web', fullName: 'Marketing / Web', mergePolicy: 'requires_approval', requiredApprovals: 1 });
    expect(document.body.textContent!.replace(/GitLab/gu, '')).not.toMatch(GIT_WORDS);
  });

  it('groups answered → a `managed` start becomes `personal` (Only me = personal GitLab namespace)', async () => {
    const fetchGroups = vi.fn(async () => groups);
    const onChange = vi.fn();
    render(<I18nProvider initial="en"><GitLabNamespacePicker value={{ kind: 'managed' }} onChange={onChange} fetchGroups={fetchGroups as never} /></I18nProvider>);
    await waitFor(() => expect(onChange).toHaveBeenCalledWith({ kind: 'personal' }));
  });

  it('428 → Only me + Connect hint and the choice falls back to a plain managed create; hub failure → teams unavailable + managed', async () => {
    const scope = vi.fn(async () => { throw new GitLabScopeRequiredError(new UserAccountError(428, 'GITLAB_SCOPE_UPGRADE_REQUIRED', 'wider', { reconsentPath: '/api/auth/gitlab/reconsent' })); });
    const onConnect = vi.fn();
    const onChange = vi.fn();
    render(<I18nProvider initial="en"><GitLabNamespacePicker value={{ kind: 'personal' }} onChange={onChange} fetchGroups={scope as never} onConnect={onConnect} /></I18nProvider>);
    await waitFor(() => expect(screen.getByTestId('gitlab-namespace-scope')).toBeTruthy());
    expect(onChange).toHaveBeenCalledWith({ kind: 'managed' });
    fireEvent.click(screen.getByText('Connect…'));
    expect(onConnect).toHaveBeenCalled();
    expect(screen.queryAllByTestId('gitlab-namespace-group')).toHaveLength(0);
    cleanup();
    const down = vi.fn(async () => { throw new UserAccountError(503, 'HUB_UNAVAILABLE', 'down', {}); });
    const onChange2 = vi.fn();
    render(<I18nProvider initial="en"><GitLabNamespacePicker value={{ kind: 'personal' }} onChange={onChange2} fetchGroups={down as never} /></I18nProvider>);
    await waitFor(() => expect(screen.getByTestId('gitlab-namespace-unavailable')).toBeTruthy());
    expect(onChange2).toHaveBeenCalledWith({ kind: 'managed' });
  });
});

describe('PublishSheet with a review open (single re-submit home)', () => {
  it('in review: no "Update review" CTA and no form; the approval count follows the live /work state of the own line', async () => {
    const { projectWorkStore } = await import('../../src/runtime/team-work/team-work-store');
    const preflight = vi.fn(async () => pre({ policy: { mergePolicy: 'requires_approval', requiredApprovals: 1 }, review: { iid: 3, state: 'opened', approvals: 0, required: 1, webUrl: 'u', updatedAt: Date.now(), canMerge: false } }));
    const publish = vi.fn();
    const line = { ref: 'od/42-ada/main', kind: 'mine', owner: null, title: 'Your work', slug: 'main', head: null, aheadOfTeam: 1, behindTeam: 0, isCurrent: true, mergedInto: null, pagesUrl: null, presence: [] } as const;
    const work = (approvals: number) => ({ team: { ...line, ref: 'main', kind: 'team', isCurrent: false, publish: null }, mine: [{ ...line, publish: { iid: 3, state: approvals >= 1 ? 'approved' : 'in-review', approvals, required: 1, canMerge: approvals >= 1, webUrl: 'u', updatedAt: 1 } }], teammates: [], fetchedAt: 1, throttled: false, presenceStale: false, sync: null }) as never;
    projectWorkStore.seed('p1', work(0));
    try {
      render(<I18nProvider initial="en"><PublishSheet projectId="p1" projectName="P" teamName="Marketing / Web" onClose={vi.fn()} onViewReview={vi.fn()} preflight={preflight as never} publish={publish as never} /></I18nProvider>);
      await waitFor(() => expect(screen.getByTestId('publish-sheet').getAttribute('data-mode')).toBe('in-review'));
      expect(screen.queryByTestId('publish-cta')).toBeNull();
      expect(screen.queryByTestId('publish-title')).toBeNull();
      expect(screen.getByTestId('publish-sentence').textContent).toContain('0 of 1 approvals');
      expect(screen.getByTestId('publish-view-review')).toBeTruthy();
      // A teammate approves → `review-changed` → the shared /work store refreshes → the open sheet follows.
      act(() => { projectWorkStore.seed('p1', work(1)); });
      await waitFor(() => expect(screen.getByTestId('publish-sentence').textContent).toContain('Approved · 1 of 1'));
      expect(publish).not.toHaveBeenCalled();
    } finally {
      projectWorkStore.reset();
    }
  });

  it('after "Send for review" in the open sheet, the approval count still follows the live /work state', async () => {
    const { projectWorkStore } = await import('../../src/runtime/team-work/team-work-store');
    const preflight = vi.fn(async () => pre({ policy: { mergePolicy: 'requires_approval', requiredApprovals: 1 } }));
    const publish = vi.fn(async () => ({ kind: 'in_review', iid: 7, webUrl: 'u', approvals: { required: 1, current: 0 }, pagesUrl: null }));
    const line = { ref: 'od/42-ada/main', kind: 'mine', owner: null, title: 'Your work', slug: 'main', head: null, aheadOfTeam: 1, behindTeam: 0, isCurrent: true, mergedInto: null, pagesUrl: null, presence: [] } as const;
    const work = (approvals: number) => ({ team: { ...line, ref: 'main', kind: 'team', isCurrent: false, publish: null }, mine: [{ ...line, publish: { iid: 7, state: approvals >= 1 ? 'approved' : 'in-review', approvals, required: 1, canMerge: approvals >= 1, webUrl: 'u', updatedAt: 1 } }], teammates: [], fetchedAt: 1, throttled: false, presenceStale: false, sync: null }) as never;
    projectWorkStore.seed('p1', null);
    try {
      render(<I18nProvider initial="en"><PublishSheet projectId="p1" projectName="P" teamName="Marketing / Web" onClose={vi.fn()} onViewReview={vi.fn()} preflight={preflight as never} publish={publish as never} /></I18nProvider>);
      fireEvent.click(await screen.findByTestId('publish-cta'));
      await waitFor(() => expect(screen.getByTestId('publish-sheet').getAttribute('data-mode')).toBe('sent-for-review'));
      expect(screen.getByTestId('publish-sentence').textContent).toContain('0 of 1 approvals');
      act(() => { projectWorkStore.seed('p1', work(0)); });
      act(() => { projectWorkStore.seed('p1', work(1)); });
      await waitFor(() => expect(screen.getByTestId('publish-sentence').textContent).toContain('Approved · 1 of 1'));
      expect(screen.getByTestId('publish-view-review')).toBeTruthy();
    } finally {
      projectWorkStore.reset();
    }
  });
});
