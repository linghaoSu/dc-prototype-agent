// @vitest-environment jsdom
// B10: the comment panel shows the whole team's comments on a file across
// every work line, each with a line badge, offers "this line" as an explicit
// filter, and shows a visible error instead of an empty list when the read
// was refused or the authority was unavailable.
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PreviewComment } from '@open-design/contracts';

import { CommentSidePanel } from '../../src/components/FileViewer';
import { commentLineLabel, type PreviewCommentsViewState } from '../../src/components/comment-lines';
import { en } from '../../src/i18n/locales/en';
import type { Dict } from '../../src/i18n/types';

const t = ((key: keyof Dict, vars?: Record<string, string | number>) => {
  let text = String(en[key] ?? key);
  for (const [name, value] of Object.entries(vars ?? {})) text = text.replace(`{${name}}`, String(value));
  return text;
}) as never;

function comment(id: string, note: string, ref?: string): PreviewComment {
  return {
    id,
    projectId: 'p1',
    conversationId: 'c1',
    filePath: 'index.html',
    elementId: id,
    selector: `#${id}`,
    label: 'h1.hero',
    text: 'Hero',
    htmlHint: '<h1>',
    position: { x: 0, y: 0, width: 10, height: 10 },
    note,
    status: 'open',
    createdAt: 1,
    updatedAt: 1,
    ...(ref ? { ref } : {}),
  };
}

function renderPanel(comments: PreviewComment[], viewState?: PreviewCommentsViewState) {
  return render(
    <CommentSidePanel
      comments={comments}
      selectedIds={new Set()}
      activeCommentId={null}
      collapsed={false}
      onCollapsedChange={() => {}}
      onToggleSelect={() => {}}
      onSelectAll={() => {}}
      onClearSelection={() => {}}
      onReply={() => {}}
      onSendSelected={() => {}}
      sending={false}
      t={t}
      {...(viewState ? { viewState } : {})}
    />,
  );
}

afterEach(() => cleanup());

describe('comment panel work lines (B10)', () => {
  it('labels every comment with the line it was left on', () => {
    renderPanel([
      comment('a', 'Mine', 'od/42-alice/landing'),
      comment('b', 'Theirs', 'od/43-bob/landing'),
      comment('c', 'Legacy'),
    ]);
    const badges = screen.getAllByTestId('comment-side-line');
    // Without a work listing the owner name comes from the line itself.
    expect(badges.map((badge) => badge.textContent)).toEqual(["alice's work · landing", "bob's work · landing"]);
    expect(badges[1]!.getAttribute('title')).toBe('Left on od/43-bob/landing');
    const legacy = screen.getByText('Legacy').closest('[data-testid="comment-side-item"]') as HTMLElement;
    expect(within(legacy).queryByTestId('comment-side-line')).toBeNull();
  });

  it('offers "All lines" (default), "This line" and "Team version" when the viewer stands on a line', () => {
    const onLineFilterChange = vi.fn();
    renderPanel([comment('a', 'Mine', 'od/42-alice/landing')], {
      error: null,
      lineFilter: 'all',
      currentLine: 'od/42-alice/landing',
      onLineFilterChange,
    });
    const filter = screen.getByTestId('comment-side-line-filter') as HTMLSelectElement;
    expect(filter.value).toBe('all');
    expect(Array.from(filter.options).map((option) => option.textContent)).toEqual(['All lines', 'This line', 'Team version']);
    fireEvent.change(filter, { target: { value: 'current' } });
    expect(onLineFilterChange).toHaveBeenCalledWith('current');
  });

  it('hides the line filter on a project without work lines', () => {
    renderPanel([comment('a', 'Plain')], { error: null, lineFilter: 'all', currentLine: null, onLineFilterChange: () => {} });
    expect(screen.queryByTestId('comment-side-line-filter')).toBeNull();
  });

  it.each([
    ['forbidden', "You don't have access to this project's comments."],
    ['unavailable', 'Comments are temporarily unavailable. Try again shortly.'],
    ['failed', 'Comments could not be loaded.'],
  ] as const)('shows a visible %s error instead of "no comments"', (error, message) => {
    renderPanel([], { error, lineFilter: 'all', currentLine: null, onLineFilterChange: () => {} });
    expect(screen.getByRole('alert').textContent).toBe(message);
    expect(screen.queryByText(en['chat.comments.emptySaved'])).toBeNull();
  });

  it('shortens member lines and leaves other refs readable', () => {
    expect(commentLineLabel('od/42-alice/landing')).toBe('alice/landing');
    expect(commentLineLabel('main')).toBe('main');
  });
});
