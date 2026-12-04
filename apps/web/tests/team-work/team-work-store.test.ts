// @vitest-environment jsdom
// S5.3 — the pinned line lives in the shared `/work` entry. A workspace context
// that is re-created with the same identity (a directory refresh, a re-render
// building a new object) must not drop the entry: that silently unpinned the
// Team version, so the URL lost `&line=team` and a comment left there was
// filed as viewed on the viewer's own line.
import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceCollabContext } from '@open-design/contracts';

import { projectWorkStore, readViewingLine, setViewingLine, useTrackProjectWork } from '../../src/runtime/team-work/team-work-store';
import { WORK } from './fixtures';

afterEach(() => projectWorkStore.reset());

const ctx = (): WorkspaceCollabContext => ({ workspaceId: 'ws-1', workspaceMemberId: 'm-1', workspaceType: 'team' }) as WorkspaceCollabContext;

describe('team work store', () => {
  it('a new workspace context object keeps the pinned line (and re-reads /work with it)', async () => {
    const fetch = vi.fn(async () => WORK);
    projectWorkStore.setFetch(fetch as never);
    const { rerender } = renderHook(({ c }) => useTrackProjectWork('p1', true, c), { initialProps: { c: ctx() } });
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    setViewingLine('p1', WORK.team);
    const next = ctx();
    rerender({ c: next });
    expect(readViewingLine('p1')).toBe(WORK.team);
    await waitFor(() => expect(fetch).toHaveBeenLastCalledWith('p1', next));
  });

  it('untracking (leaving the project) still forgets the pin', () => {
    projectWorkStore.setFetch(vi.fn(async () => WORK) as never);
    const { unmount } = renderHook(() => useTrackProjectWork('p1', true, null));
    setViewingLine('p1', WORK.team);
    unmount();
    expect(readViewingLine('p1')).toBeNull();
  });
});
