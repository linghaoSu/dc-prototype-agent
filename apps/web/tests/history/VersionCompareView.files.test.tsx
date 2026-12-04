// @vitest-environment jsdom
// B17 — renamed pages compare against their old name; a changed stylesheet or
// script is never fed to the HTML renderer (it opens a text diff) and lists
// the pages it changes ("Changed (via styles.css)"); a page compare carries a
// collapsed text diff (F14f D-h).

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { exampleProjectVersionSummary, type ProjectHistoryCompareResponse } from '@open-design/contracts';

import { VersionCompareView } from '../../src/components/VersionCompareView';
import { I18nProvider } from '../../src/i18n';

afterEach(cleanup);

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const page = (body: string) => `<!doctype html><html><head></head><body>${body}</body></html>`;

function mount(files: ProjectHistoryCompareResponse['files'], contents: Record<string, Record<string, string>>, initialPath: string | null, extra: { beforePath?: string | null; hidePathPicker?: boolean } = {}) {
  const fetchVersionFile = vi.fn(async (_p: string, ref: string, path: string) => {
    const body = contents[ref]?.[path];
    if (body === undefined) throw new Error('404');
    return body;
  });
  const utils = render(
    <I18nProvider initial="en">
      <VersionCompareView
        projectId="p1"
        from={A}
        to={B}
        initialPath={initialPath}
        {...extra}
        compare={async () => ({ from: exampleProjectVersionSummary, to: { ...exampleProjectVersionSummary, versionId: B as never }, files })}
        fetchVersionFile={fetchVersionFile}
        fetchWorkingFile={async () => { throw new Error('unused'); }}
        mintPreviewScope={async () => null}
      />
    </I18nProvider>,
  );
  return { ...utils, fetchVersionFile };
}

describe('VersionCompareView — renamed pages, non-page files, text diff', () => {
  it('a renamed page loads its old name on the before side', async () => {
    const { container, fetchVersionFile } = mount(
      [{ path: 'pricing.html', status: 'renamed', from: 'plans.html', kind: 'html' }],
      { [A]: { 'plans.html': page('<h1>old plans</h1>') }, [B]: { 'pricing.html': page('<h1>new pricing</h1>') } },
      'pricing.html',
    );
    await waitFor(() => expect(container.querySelectorAll('iframe').length).toBe(2));
    expect(fetchVersionFile).toHaveBeenCalledWith('p1', A, 'plans.html', undefined);
    const [before, after] = Array.from(container.querySelectorAll('iframe')).map((f) => f.getAttribute('srcdoc') ?? '');
    expect(before).toContain('old plans');
    expect(after).toContain('new pricing');
    expect(screen.queryByTestId('version-compare-before-missing')).toBeNull();
  });

  it('the beforePath prop names the old side before the compare answers (review rows)', async () => {
    const { container, fetchVersionFile } = mount([], { [A]: { 'plans.html': page('old') }, [B]: { 'pricing.html': page('new') } }, 'pricing.html', { beforePath: 'plans.html' });
    await waitFor(() => expect(container.querySelectorAll('iframe').length).toBe(2));
    expect(fetchVersionFile).toHaveBeenCalledWith('p1', A, 'plans.html', undefined);
  });

  it('a stylesheet opens a text diff (never an iframe) and lists the pages it changes', async () => {
    const { container } = mount(
      [
        { path: 'index.html', status: 'modified', kind: 'html' },
        { path: 'styles.css', status: 'modified', kind: 'code', affectsPages: ['about.html', 'index.html'] },
      ],
      { [A]: { 'styles.css': 'body { color: red; }\n', 'about.html': page('about') }, [B]: { 'styles.css': 'body { color: blue; }\n', 'about.html': page('about') } },
      'styles.css',
    );
    const diff = await screen.findByTestId('text-diff');
    await waitFor(() => expect(diff.getAttribute('data-state')).toBe('diff'));
    expect(diff.hasAttribute('open')).toBe(true);
    expect(diff.textContent).toContain('body { color: red; }');
    expect(diff.textContent).toContain('body { color: blue; }');
    expect(container.querySelectorAll('iframe')).toHaveLength(0);
    // The picker offers the pages the stylesheet changes, grouped under it.
    const select = screen.getByLabelText('Changed pages') as HTMLSelectElement;
    const group = Array.from(select.querySelectorAll('optgroup')).find((g) => g.label === 'Changed (via styles.css)');
    expect(group).toBeTruthy();
    expect(Array.from(group!.querySelectorAll('option')).map((o) => o.value)).toEqual(['about.html']);
    // Picking a via page renders it before/after.
    fireEvent.change(select, { target: { value: 'about.html' } });
    await waitFor(() => expect(container.querySelectorAll('iframe').length).toBe(2));
  });

  it('a page compare carries the text diff collapsed', async () => {
    const { container } = mount(
      [{ path: 'index.html', status: 'modified', kind: 'html' }],
      { [A]: { 'index.html': page('<h1>one</h1>') }, [B]: { 'index.html': page('<h1>two</h1>') } },
      'index.html',
    );
    await waitFor(() => expect(container.querySelectorAll('iframe').length).toBe(2));
    const diff = await screen.findByTestId('text-diff');
    expect(diff.hasAttribute('open')).toBe(false);
    await waitFor(() => expect(diff.getAttribute('data-state')).toBe('diff'));
    expect(screen.getByTestId('text-diff-counts').textContent).toBe('+1 −1');
  });

  it('B18: hidePathPicker drops the page select (the review list selects) and keeps Highlight changes', async () => {
    const { container } = mount(
      [{ path: 'index.html', status: 'modified', kind: 'html' }],
      { [A]: { 'index.html': page('<h1>one</h1>') }, [B]: { 'index.html': page('<h1>two</h1>') } },
      'index.html',
      { hidePathPicker: true },
    );
    await waitFor(() => expect(container.querySelectorAll('iframe').length).toBe(2));
    expect(screen.queryByLabelText('Changed pages')).toBeNull();
    expect(screen.getByText('Highlight changes')).toBeTruthy();
  });

  it('an image is not text: no fetch, a sentence', async () => {
    const { fetchVersionFile } = mount([{ path: 'hero.png', status: 'modified', kind: 'image' }], {}, 'hero.png');
    const diff = await screen.findByTestId('text-diff');
    expect(diff.getAttribute('data-state')).toBe('binary');
    expect(fetchVersionFile).not.toHaveBeenCalled();
  });
});
