// @vitest-environment jsdom
// Comments follow the page: the read-only version viewer (team version /
// teammate's line / a past version) shows the comments on the page it renders
// from every line, with line badges, and lets a reviewer leave one. Picking an
// element goes through the same in-frame comment bridge as the live preview, so
// the anchor (`data-od-id` selector) survives the scoped srcDoc base.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { exampleProjectVersionSummary, type PreviewComment } from '@open-design/contracts';

import { ProjectVersionViewer } from '../../src/components/ProjectVersionViewer';
import { commentLineContext, type PreviewCommentsViewState } from '../../src/components/comment-lines';
import { I18nProvider } from '../../src/i18n';

afterEach(cleanup);

const SCOPE = 'http://localhost/api/projects/p1/preview/scope-abcdefgh/';
const V = exampleProjectVersionSummary.versionId;
const HTML = '<!doctype html><html><head></head><body><main data-od-id="hero"><h1>Hi</h1></main></body></html>';

function comment(id: string, over: Partial<PreviewComment> = {}): PreviewComment {
  return {
    id, projectId: 'p1', conversationId: 'c1', filePath: 'index.html', elementId: 'hero', selector: '[data-od-id="hero"]',
    label: 'main', text: 'Hi', htmlHint: '<main>', position: { x: 0, y: 0, width: 10, height: 10 }, note: `note ${id}`,
    status: 'open', createdAt: 1, updatedAt: 1, ...over,
  };
}

const view: PreviewCommentsViewState = {
  error: null, lineFilter: 'all', currentLine: 'main', onLineFilterChange: () => {}, lines: commentLineContext(null),
};

function renderViewer(props: Partial<Parameters<typeof ProjectVersionViewer>[0]> = {}) {
  return render(
    <I18nProvider initial="en">
      <ProjectVersionViewer
        projectId="p1" version={exampleProjectVersionSummary} filePath="index.html"
        fetchFile={async () => HTML}
        mintPreviewScope={async () => ({ href: SCOPE, expiresAt: Date.now() + 60_000 })}
        comments={[
          comment('team', { ref: 'od/80-bob/main', viewedRef: 'main' }),
          comment('other-page', { filePath: 'create.html' }),
          comment('done', { ref: 'main', status: 'resolved' }),
        ]}
        commentsView={view}
        {...props}
      />
    </I18nProvider>,
  );
}

async function frame(container: HTMLElement): Promise<HTMLIFrameElement> {
  await waitFor(() => expect(container.querySelector('iframe[srcdoc]')).not.toBeNull());
  return container.querySelector('iframe') as HTMLIFrameElement;
}

describe('ProjectVersionViewer comments', () => {
  it('shows this page’s comments from every line with line badges', async () => {
    const { container } = renderViewer();
    await frame(container);
    const toggle = screen.getByTestId('version-comment-panel-toggle');
    expect(toggle.textContent).toContain('1');
    fireEvent.click(toggle);
    const panel = screen.getByTestId('comment-side-panel');
    const items = within(panel).getAllByTestId('comment-side-item');
    expect(items.map((item) => within(item).getByText(/^note /u).textContent)).toEqual(['note team']);
    expect(within(items[0]!).getByTestId('comment-side-line').textContent).toBe('Team version');
    // Resolved comments are one tab away, not lost.
    fireEvent.click(within(panel).getByTestId('comment-side-status-resolved'));
    expect(within(panel).getByText('note done')).toBeTruthy();
  });

  it('keeps the selection bridge in the scoped srcDoc and toggles comment mode through it', async () => {
    const { container } = renderViewer({ onSaveComment: async () => null });
    const iframe = await frame(container);
    const srcdoc = iframe.getAttribute('srcdoc')!;
    expect(srcdoc).toContain(`<base href="${SCOPE}.od-history/${V}/"`);
    expect(srcdoc).toContain('od:comment-mode');
    const post = vi.spyOn(iframe.contentWindow!, 'postMessage');
    fireEvent.click(screen.getByTestId('version-comment-mode-toggle'));
    expect(screen.getByTestId('version-comment-mode-toggle').getAttribute('aria-pressed')).toBe('true');
    expect(post).toHaveBeenCalledWith({ type: 'od:comment-mode', enabled: true, mode: 'picker' }, '*');
  });

  it('a picked element opens a composer and saves an anchored comment for this page', async () => {
    const onSaveComment = vi.fn(async () => comment('new'));
    const { container } = renderViewer({ onSaveComment });
    const iframe = await frame(container);
    fireEvent.click(screen.getByTestId('version-comment-mode-toggle'));
    const target = { type: 'od:comment-target', elementId: 'hero', selector: '[data-od-id="hero"]', label: 'main', text: 'Hi', htmlHint: '<main>', position: { x: 1, y: 2, width: 3, height: 4 } };
    // A message from any other window is ignored.
    act(() => { window.dispatchEvent(new MessageEvent('message', { data: target, source: window })); });
    expect(screen.queryByTestId('version-comment-composer')).toBeNull();
    act(() => { window.dispatchEvent(new MessageEvent('message', { data: target, source: iframe.contentWindow })); });
    fireEvent.change(screen.getByTestId('version-comment-input'), { target: { value: '  Hero is too tall  ' } });
    await act(async () => { fireEvent.click(screen.getByTestId('version-comment-save')); });
    expect(onSaveComment).toHaveBeenCalledWith(
      expect.objectContaining({ filePath: 'index.html', elementId: 'hero', selector: '[data-od-id="hero"]', position: { x: 1, y: 2, width: 3, height: 4 } }),
      'Hero is too tall',
    );
    await waitFor(() => expect(screen.queryByTestId('version-comment-composer')).toBeNull());
  });

  it('a viewer without comment standing gets the panel but no comment mode', async () => {
    const { container } = renderViewer();
    await frame(container);
    expect(screen.queryByTestId('version-comment-mode-toggle')).toBeNull();
  });
});
