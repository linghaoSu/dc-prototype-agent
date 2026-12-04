// @vitest-environment jsdom
// W4 — panel states (empty / unavailable / read-only / quota), Shift-click A/B
// enables compare, restore hidden when read-only, `history-changed` re-reads,
// and no hex id is ever rendered.

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectHistoryResponse, ProjectVersionDetail, ProjectVersionId, ProjectVersionSummary, ProjectWorkResponse, TeamRef, WorkLine } from '@open-design/contracts';
import { exampleProjectVersionSummary } from '@open-design/contracts';

import { ProjectHistoryPanel, type ProjectHistoryPanelProps } from '../../src/components/ProjectHistoryPanel';
import { I18nProvider } from '../../src/i18n';
import { workspaceContextFixture } from '../helpers/workspace-context';

const v = (id: string, extra: Partial<ProjectVersionSummary> = {}): ProjectVersionSummary => ({
  ...exampleProjectVersionSummary, versionId: id.padEnd(40, '0') as ProjectVersionId, isCurrent: false, ...extra,
});
const ok = (versions: ProjectVersionSummary[], readOnly = false): ProjectHistoryResponse => ({ available: true, readOnly, versions, nextCursor: null, current: versions[0]?.versionId ?? null });
const detailFor = (version: ProjectVersionSummary): ProjectVersionDetail => ({ version, prompt: 'Add a pricing page.', files: [{ path: 'pricing.html', status: 'added', kind: 'html' }] });

function mount(history: ProjectHistoryResponse, overrides: Partial<ProjectHistoryPanelProps> = {}) {
  const fetchHistory = vi.fn(async () => history);
  const fetchDetail = vi.fn(async (_p: string, id: string) => detailFor(history.versions.find((x) => x.versionId === id) ?? history.versions[0]!));
  const props: ProjectHistoryPanelProps = {
    projectId: 'p1', onClose: vi.fn(), onPreviewVersion: vi.fn(), onOpenFileAtVersion: vi.fn(), onCompare: vi.fn(), onRestoreProject: vi.fn(), onRestorePage: vi.fn(),
    fetchHistory: fetchHistory as unknown as ProjectHistoryPanelProps['fetchHistory'], fetchDetail: fetchDetail as unknown as ProjectHistoryPanelProps['fetchDetail'], ...overrides,
  };
  const utils = render(<I18nProvider initial="en"><ProjectHistoryPanel {...props} /></I18nProvider>);
  return { ...utils, props, fetchHistory };
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('ProjectHistoryPanel (W4)', () => {
  it('#9: 9 canvas-snapshot versions and 2 page versions list as 2 rows plus one folded row that expands', async () => {
    const at = (i: number) => exampleProjectVersionSummary.createdAt - i * 60_000;
    const versions = Array.from({ length: 11 }, (_, i) => i === 3 || i === 8
      ? v(`p${i}`, { title: `Edit page ${i}`, createdAt: at(i) })
      : v(`c${i}`, { title: 'update prototype Flow', createdAt: at(i), canvasSnapshot: true }));
    mount(ok(versions), { now: () => at(0) });
    const folded = await screen.findByTestId('history-canvas-snapshots');
    expect(screen.getAllByTestId('project-history-row')).toHaveLength(2);
    expect(folded.textContent).toContain('Canvas snapshots ×9');
    // The main count is real versions; Flow saves are named beside it, here and for screen readers.
    expect(screen.getByTestId('history-header').textContent).toBe('History · 2 versions · Canvas snapshots ×9');
    expect(screen.getByTestId('history-count-live').textContent).toBe('2 versions · Canvas snapshots ×9');
    // The detail opens on the newest real version, not a folded snapshot.
    await waitFor(() => expect(screen.getAllByTestId('project-history-row')[0]!.getAttribute('aria-selected')).toBe('true'));
    fireEvent.click(screen.getByTestId('history-canvas-snapshots-toggle'));
    expect(screen.getAllByTestId('project-history-row')).toHaveLength(11);
    fireEvent.click(screen.getByTestId('history-canvas-snapshots-toggle'));
    expect(screen.getAllByTestId('project-history-row')).toHaveLength(2);
  });

  it('#9: the selected version folds its Flow files into one row', async () => {
    const version = v('a', { isCurrent: true, title: 'Run' });
    mount(ok([version]), { fetchDetail: (async () => ({ version, prompt: null, files: [
      { path: 'pricing.html', status: 'added', kind: 'html' },
      { path: 'od-flow/flow.json', status: 'modified', kind: 'other' },
      { path: `od-flow/images/${'b'.repeat(64)}.png`, status: 'added', kind: 'image' },
    ] })) as unknown as ProjectHistoryPanelProps['fetchDetail'] });
    const folded = await screen.findByTestId('history-detail-canvas-snapshots');
    expect(folded.textContent).toContain('Canvas snapshots ×2');
    expect(screen.getByTestId('project-history-detail').textContent).toContain('pricing.html');
  });

  it('renders the empty, unavailable, quota, and read-only states', async () => {
    mount(ok([]));
    await screen.findByText(/No versions yet/u);
    cleanup();
    mount({ available: false, reason: 'git-missing', versions: [], nextCursor: null, current: null });
    await screen.findByText(/needs git/u);
    cleanup();
    mount({ available: false, reason: 'quota', versions: [], nextCursor: null, current: null });
    await screen.findByText(/size limit/u);
    cleanup();
    mount(ok([v('a', { isCurrent: true })], true));
    await screen.findByText(/keeps its own history/u);
    expect(screen.queryByTestId('project-history-restore')).toBeNull();
  });

  it('lists versions with no hex id, selects on click, Shift-click marks A/B and enables compare', async () => {
    const versions = [v('a', { isCurrent: true, title: 'Second' }), v('b', { title: 'First', createdAt: exampleProjectVersionSummary.createdAt - 60_000 })];
    const { props } = mount(ok(versions));
    const rows = await screen.findAllByTestId('project-history-row');
    expect(rows).toHaveLength(2);
    expect(document.body.textContent).not.toMatch(/[0-9a-f]{7,40}/u);
    expect(screen.getByText('Current')).toBeTruthy();
    fireEvent.click(rows[1]!);
    await waitFor(() => expect(rows[1]!.getAttribute('aria-selected')).toBe('true'));
    expect(screen.queryByTestId('project-history-compare-ab')).toBeNull();
    fireEvent.click(rows[0]!, { shiftKey: true });
    fireEvent.click(rows[1]!, { shiftKey: true });
    const compare = await screen.findByTestId('project-history-compare-ab');
    fireEvent.click(compare);
    expect(props.onCompare).toHaveBeenCalledWith(versions[0]!.versionId, versions[1]!.versionId, null);
    fireEvent.click(screen.getByTestId('project-history-preview'));
    expect(props.onPreviewVersion).toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('project-history-restore'));
    expect(props.onRestoreProject).toHaveBeenCalled();
  });

  it('re-reads when a live version arrives', async () => {
    const first = ok([v('a', { isCurrent: true })]);
    const second = ok([v('z', { isCurrent: true, title: 'Fresh run' }), { ...first.versions[0]!, isCurrent: false }]);
    const fetchHistory = vi.fn().mockResolvedValueOnce(first).mockResolvedValue(second);
    const { rerender } = render(<I18nProvider initial="en"><ProjectHistoryPanel projectId="p1" onClose={vi.fn()} onPreviewVersion={vi.fn()} onOpenFileAtVersion={vi.fn()} onCompare={vi.fn()} onRestoreProject={vi.fn()} onRestorePage={vi.fn()} fetchHistory={fetchHistory as never} fetchDetail={vi.fn(async () => detailFor(first.versions[0]!)) as never} /></I18nProvider>);
    await screen.findAllByTestId('project-history-row');
    rerender(<I18nProvider initial="en"><ProjectHistoryPanel projectId="p1" liveVersion={{ versionId: 'z'.padEnd(40, '0'), at: 1 }} onClose={vi.fn()} onPreviewVersion={vi.fn()} onOpenFileAtVersion={vi.fn()} onCompare={vi.fn()} onRestoreProject={vi.fn()} onRestorePage={vi.fn()} fetchHistory={fetchHistory as never} fetchDetail={vi.fn(async () => detailFor(first.versions[0]!)) as never} /></I18nProvider>);
    await screen.findByText('Fresh run');
    expect((await screen.findAllByTestId('project-history-row'))[0]!.textContent).toContain('Fresh run');
  });

  it('shows the safe lease wait message and refreshes only on an explicit click with the same workspace pair', async () => {
    const workspace = workspaceContextFixture({ workspaceId: 'target', workspaceMemberId: 'target-member' });
    const message = 'Too many GitLab requests. Wait 2 seconds, then refresh and retry.';
    let recover!: (response: Response) => void;
    const recovered = new Promise<Response>((resolve) => { recover = resolve; });
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'GITLAB_LEASE_RATE_LIMITED', message, details: { retryAfterSec: 2, retryable: true } } }), { status: 429 }))
      .mockReturnValueOnce(recovered);
    vi.stubGlobal('fetch', fetch);
    mount(ok([]), { workspaceContext: workspace, fetchHistory: undefined });
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe(message);
    expect(alert.textContent).not.toContain('access is required');
    expect(fetch).toHaveBeenCalledTimes(1);
    const refresh = screen.getByRole('button', { name: 'Refresh' });
    fireEvent.click(refresh);
    await waitFor(() => expect(refresh).toHaveProperty('disabled', true));
    fireEvent.click(refresh);
    expect(fetch).toHaveBeenCalledTimes(2);
    recover(new Response(JSON.stringify({ ...ok([]), remote: { branch: 'od/4501-ursula/associate-safe' } })));
    await screen.findByTestId('history-own-work-header');
    expect(screen.queryByRole('alert')).toBeNull();
    for (const [url, init] of fetch.mock.calls as unknown as Array<[string, RequestInit]>) {
      expect(url).toBe('/api/projects/p1/history?limit=50');
      const headers = new Headers(init.headers);
      expect(headers.get('x-od-workspace-id')).toBe('target');
      expect(headers.get('x-od-workspace-member-id')).toBe('target-member');
    }
  });

  it('B17: a line picker (team / yours / teammates from /work) re-reads history for that line; another line is read-only and keeps A/B marks for a cross-line compare', async () => {
    const line = (kind: WorkLine['kind'], ref: string, name: string | null, isCurrent = false): WorkLine => ({
      ref: ref as TeamRef, kind, owner: name ? { kind: 'user', displayName: name } : null, title: '', slug: 'main', head: null, aheadOfTeam: 0, behindTeam: 0, isCurrent, publish: null, mergedInto: null, pagesUrl: null, presence: [],
    });
    const work: ProjectWorkResponse = {
      team: line('team', 'main', null), mine: [line('mine', 'od/1-ada/main', 'Ada', true)], teammates: [line('teammate', 'od/2-mei/main', 'Mei')],
      fetchedAt: 1, throttled: false, presenceStale: false, sync: { state: 'pushed', lastPushVersionId: null, ownHead: null, pushFailures: 0, lastErrorCode: null } as never,
    };
    const mine = { ...ok([v('a', { isCurrent: true, title: 'My run' })]), remote: { provider: 'gitlab', defaultBranch: 'main', branch: 'od/1-ada/main' } } as ProjectHistoryResponse;
    const meis = { ...ok([v('m', { title: 'Mei run' })], true), remote: { provider: 'gitlab', defaultBranch: 'main', branch: 'od/1-ada/main' } } as ProjectHistoryResponse;
    const fetchHistory = vi.fn(async (_p: string, opts: { ref?: string | null }) => (opts.ref === 'od/2-mei/main' ? meis : mine));
    const { props } = mount(mine, { fetchHistory: fetchHistory as never, work, onPublishToTeam: vi.fn() });
    await waitFor(() => expect(screen.getAllByText('My run').length).toBeGreaterThan(0));
    expect(screen.getByTestId('history-own-work-header')).toBeTruthy();
    const picker = screen.getByTestId('project-history-line') as HTMLSelectElement;
    expect(Array.from(picker.options).map((o) => o.textContent)).toEqual(['Team version', 'Your work', "Mei's work"]);
    expect(picker.value).toBe('od/1-ada/main');
    fireEvent.click((await screen.findAllByTestId('project-history-row'))[0]!, { shiftKey: true });
    fireEvent.change(picker, { target: { value: 'od/2-mei/main' } });
    await waitFor(() => expect(screen.getAllByText('Mei run').length).toBeGreaterThan(0));
    expect(fetchHistory).toHaveBeenLastCalledWith('p1', expect.objectContaining({ ref: 'od/2-mei/main' }), undefined);
    // Read-only: no restore, no "your work" header or publish.
    expect(screen.queryByTestId('project-history-restore')).toBeNull();
    expect(screen.queryByTestId('history-own-work-header')).toBeNull();
    // Mark B on Mei's line: compare across lines.
    fireEvent.click((await screen.findAllByTestId('project-history-row'))[0]!, { shiftKey: true });
    fireEvent.click(await screen.findByTestId('project-history-compare-ab'));
    expect(props.onCompare).toHaveBeenCalledWith('a'.padEnd(40, '0'), 'm'.padEnd(40, '0'), null);
  });

  it('B17: a changed non-page file offers Compare (a text diff), not only pages', async () => {
    const version = v('a', { isCurrent: false });
    const { props } = mount(ok([version]), { fetchDetail: vi.fn(async () => ({ version, prompt: null, files: [{ path: 'styles.css', status: 'modified', kind: 'code' }] })) as never });
    await screen.findByText('styles.css');
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    expect(props.onCompare).toHaveBeenCalledWith(version.versionId, 'working', 'styles.css');
  });
});
