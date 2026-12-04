// Comments follow the page, not the line: every comment says which line it is
// ABOUT ("Team version" / "<name>'s work" / "Your work") — the line a reviewer
// was viewing when they left it, else the line it was left on — and the panel
// narrows to all lines / this line / the team version. Pure logic only.
import { describe, expect, it } from 'vitest';
import type { PreviewComment, ProjectWorkResponse, WorkLine } from '@open-design/contracts';

import {
  commentAboutLine,
  commentLineBadge,
  commentLineBadgeLabel,
  commentLineContext,
  filterCommentsByLine,
} from '../../src/components/comment-lines';
import { en } from '../../src/i18n/locales/en';
import type { Dict } from '../../src/i18n/types';

const t = ((key: keyof Dict, vars?: Record<string, string | number>) => {
  let text = String(en[key] ?? key);
  for (const [name, value] of Object.entries(vars ?? {})) text = text.replace(`{${name}}`, String(value));
  return text;
}) as never;

const MINE = 'od/79-linghao.su/main';
const MINE_ALT = 'od/79-linghao.su/landing';
const BOB = 'od/80-bob/main';

function line(ref: string, kind: WorkLine['kind'], displayName: string | null): WorkLine {
  return {
    ref: ref as WorkLine['ref'], kind, owner: displayName ? { kind: 'user', displayName } : null, title: ref, slug: null,
    head: null, aheadOfTeam: 0, behindTeam: 0, isCurrent: ref === MINE, publish: null, mergedInto: null, pagesUrl: null, presence: [],
  };
}

const work: ProjectWorkResponse = {
  team: line('main', 'team', null),
  mine: [line(MINE, 'mine', 'Linghao'), line(MINE_ALT, 'mine', 'Linghao')],
  teammates: [line(BOB, 'teammate', 'Bob Chen')],
  fetchedAt: 1, throttled: false, presenceStale: false, sync: null as never,
};

function comment(id: string, over: Partial<PreviewComment> = {}): PreviewComment {
  return {
    id, projectId: 'p1', conversationId: 'c1', filePath: 'index.html', elementId: id, selector: `#${id}`,
    label: 'h1', text: '', htmlHint: '', position: { x: 0, y: 0, width: 1, height: 1 }, note: id,
    status: 'open', createdAt: 1, updatedAt: 1, ...over,
  };
}

const ctx = commentLineContext(work);

describe('comment line labels', () => {
  it('a comment is about the line its author was viewing, else the line it was left on', () => {
    expect(commentAboutLine(comment('a', { ref: BOB }))).toBe(BOB);
    expect(commentAboutLine(comment('b', { ref: BOB, viewedRef: 'main' }))).toBe('main');
    expect(commentAboutLine(comment('c'))).toBeNull();
  });

  it('labels the team version, the viewer’s own work and a teammate’s work by name', () => {
    const label = (c: PreviewComment) => {
      const badge = commentLineBadge(c, ctx);
      return badge ? commentLineBadgeLabel(badge, t) : null;
    };
    expect(label(comment('a', { ref: MINE, viewedRef: 'main' }))).toBe('Team version');
    expect(label(comment('b', { ref: MINE }))).toBe('Your work');
    expect(label(comment('c', { ref: MINE_ALT }))).toBe('Your work · landing');
    expect(label(comment('d', { ref: BOB }))).toBe("Bob Chen's work");
    expect(label(comment('e', { ref: MINE, viewedRef: BOB }))).toBe("Bob Chen's work");
    // Unknown teammate (not in the work listing): the ref's user name.
    expect(label(comment('f', { ref: 'od/81-carol/main' }))).toBe("carol's work");
    // Legacy comment with no line: no badge.
    expect(commentLineBadge(comment('g'), ctx)).toBeNull();
  });

  it('remembers where a comment left from another view was written from', () => {
    expect(commentLineBadge(comment('a', { ref: BOB, viewedRef: 'main' }), ctx)).toMatchObject({ kind: 'team', line: 'main', leftOn: BOB });
    expect(commentLineBadge(comment('b', { ref: BOB }), ctx)).toMatchObject({ kind: 'teammate', line: BOB, leftOn: null });
  });

  it('without a work listing it still recognises the team version and names teammates from the ref', () => {
    const bare = commentLineContext(null);
    expect(commentLineBadgeLabel(commentLineBadge(comment('a', { ref: 'main' }), bare)!, t)).toBe('Team version');
    expect(commentLineBadgeLabel(commentLineBadge(comment('b', { ref: BOB }), bare)!, t)).toBe("bob's work");
  });
});

describe('comment line filter', () => {
  const all = [
    comment('team-review', { ref: BOB, viewedRef: 'main' }),
    comment('bob-own', { ref: BOB }),
    comment('mine', { ref: MINE }),
    comment('bob-on-mine', { ref: BOB, viewedRef: MINE }),
    comment('legacy'),
  ];
  const ids = (list: PreviewComment[]) => list.map((c) => c.id);

  it('"all" keeps every comment', () => {
    expect(ids(filterCommentsByLine(all, 'all', MINE, ctx))).toEqual(ids(all));
  });

  it('"this line" keeps comments about the line being looked at', () => {
    expect(ids(filterCommentsByLine(all, 'current', MINE, ctx))).toEqual(['mine', 'bob-on-mine']);
    expect(ids(filterCommentsByLine(all, 'current', 'main', ctx))).toEqual(['team-review']);
    expect(ids(filterCommentsByLine(all, 'current', BOB, ctx))).toEqual(['bob-own']);
  });

  it('"team version" keeps comments about the team version', () => {
    expect(ids(filterCommentsByLine(all, 'team', MINE, ctx))).toEqual(['team-review']);
  });

  it('with no current line, "this line" degrades to everything', () => {
    expect(ids(filterCommentsByLine(all, 'current', null, ctx))).toEqual(ids(all));
  });
});
