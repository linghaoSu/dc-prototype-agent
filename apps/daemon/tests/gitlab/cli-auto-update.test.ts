// F14e §4.3 automatic team sync, CLI surface: `od project work` prints why an
// own line with nothing ahead has not taken the moved team version yet.

import { describe, expect, it } from 'vitest';
import type { TeamRef, WorkLine } from '@open-design/contracts';

import { formatWorkLine } from '../../src/services/project-history/cli-format.js';

const line: WorkLine = { ref: 'od/42-ada/main' as TeamRef, kind: 'mine', owner: { kind: 'user', displayName: 'Ada' }, title: 'Your work', slug: 'main', head: null, aheadOfTeam: 0, behindTeam: 2, isCurrent: true, publish: null, mergedInto: null, pagesUrl: null, presence: [] };

describe('od project work — automatic update held back (T-auto-cli)', () => {
  it('names the reason: a running task, unsaved pages, or a failure pointing at update-from-team', () => {
    expect(formatWorkLine(line)).toBe('Your work · current · matches the team version · team moved 2 versions');
    expect(formatWorkLine({ ...line, autoUpdate: { reason: 'run', paths: [] } })).toBe('Your work · current · matches the team version · team moved 2 versions · takes the team version when the running task finishes');
    expect(formatWorkLine({ ...line, autoUpdate: { reason: 'unsaved', paths: ['index.html', 'pricing.html'] } })).toBe('Your work · current · matches the team version · team moved 2 versions · save or discard your edits on index.html, pricing.html to take the team version');
    expect(formatWorkLine({ ...line, autoUpdate: { reason: 'failed', paths: [] } })).toBe('Your work · current · matches the team version · team moved 2 versions · could not take the team version automatically; run update-from-team');
  });
});
