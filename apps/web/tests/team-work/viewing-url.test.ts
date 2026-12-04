// Acceptance 2026-10-28 (3.8): on a direct load the workspace mirrors its
// (still empty) viewing state into the URL before `/work` and the pinned
// version have been restored. That mirror must not erase `line`/`version`
// while their restoration is still pending, and a pinned non-own line must
// open as that line, not as the viewer's own past version.
import { describe, expect, it } from 'vitest';

import { pinnedViewingFromSearch, viewingSearch } from '../../src/runtime/team-work/viewing-url';

const sha = 'b'.repeat(40);

describe('viewing URL params', () => {
  it('reads the pinned version and line; an own-history pin is only a version without a line', () => {
    expect(pinnedViewingFromSearch(`?version=${sha}&line=team`)).toEqual({ version: sha, line: 'team', ownHistoryVersion: null });
    expect(pinnedViewingFromSearch(`?version=${sha}`)).toEqual({ version: sha, line: null, ownHistoryVersion: sha });
    expect(pinnedViewingFromSearch('?version=nope')).toEqual({ version: null, line: null, ownHistoryVersion: null });
  });

  it('keeps the pinned params while restoration is pending and mirrors state after', () => {
    expect(viewingSearch(`?version=${sha}&line=team&x=1`, { version: null, line: null }, true)).toBe(`?version=${sha}&line=team&x=1`);
    expect(viewingSearch(`?version=${sha}&line=team&x=1`, { version: null, line: null }, false)).toBe('?x=1');
    expect(viewingSearch('?x=1', { version: sha, line: 'team' }, false)).toBe(`?x=1&version=${sha}&line=team`);
  });
});
