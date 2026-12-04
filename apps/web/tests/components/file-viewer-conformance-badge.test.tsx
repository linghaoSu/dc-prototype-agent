// @vitest-environment jsdom
/**
 * H1 — the viewer's spec-check badge: reads the run-end cache from the file's
 * sidecar without a request, opens the panel (which fetches the live report)
 * and asks the preview bridge to reveal the element a row points at.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectFileConformanceResponse } from '@open-design/contracts';
import type { ProjectFile } from '../../src/types';

const { fetchProjectFileConformanceMock } = vi.hoisted(() => ({ fetchProjectFileConformanceMock: vi.fn() }));

vi.mock('../../src/providers/registry', async () => {
  const actual = await vi.importActual<typeof import('../../src/providers/registry')>('../../src/providers/registry');
  return { ...actual, fetchProjectFileConformance: fetchProjectFileConformanceMock };
});

import { FileViewer } from '../../src/components/FileViewer';
import { I18nProvider } from '../../src/i18n';

const REPORT: ProjectFileConformanceResponse = {
  designSystemId: 'default',
  report: {
    version: 1,
    designSystem: { id: 'default', title: 'Neutral Modern' },
    file: 'workspace.html',
    checkedAt: '2026-11-01T00:00:00.000Z',
    sourceSha256: 'a'.repeat(64),
    summary: {
      ok: false, issueCount: 1, bySeverity: { error: 1, warning: 0, info: 0 }, byKind: { 'token.color': 1 },
      coverage: { declarations: { checked: 4, tokenized: 3, ratio: 0.75 }, components: { recognized: 1, unknown: 0, byLib: {}, byComponent: { buttons: 1 } } },
    },
    issues: [{
      id: 'c1', kind: 'token.color', detail: 'literal', severity: 'error', actual: '#ff3366', message: 'en',
      suggestion: { token: '--accent', value: '#2563eb', distance: 40 },
      location: { kind: 'rule', selector: '.off', property: 'color', elements: [{ tag: 'p', selector: '[data-od-id="warn"]', odId: 'warn' }], elementCount: 1 },
    }],
  },
};

function htmlFile(withCache: boolean): ProjectFile {
  return {
    name: 'workspace.html', path: 'workspace.html', type: 'file', size: 1024, mtime: 1710000000, kind: 'html', mime: 'text/html',
    artifactManifest: {
      version: 1, kind: 'html', title: 'Workspace', entry: 'workspace.html', renderer: 'html', exports: ['html'],
      ...(withCache ? { metadata: { designConformance: { version: 1, designSystemId: 'default', designSystemDigest: 'd'.repeat(64), sourceSha256: 'a'.repeat(64), fileSize: 1024, fileMtime: 1710000000, checkedAt: 'now', summary: REPORT.report!.summary } } } : {}),
    } as unknown as ProjectFile['artifactManifest'],
  };
}

function renderViewer(file: ProjectFile, designSystemId: string | null = 'default') {
  return render(
    <I18nProvider initial="zh-CN">
      <FileViewer projectId="project-1" projectKind="prototype" designSystemId={designSystemId} file={file} liveHtml={'<html><body><p data-od-id="warn" class="off">x</p></body></html>'} />
    </I18nProvider>,
  );
}

describe('FileViewer spec-check badge', () => {
  afterEach(() => {
    cleanup();
    vi.resetAllMocks();
  });

  it('shows the cached deviation count without fetching, and the live count once the panel opens', async () => {
    fetchProjectFileConformanceMock.mockResolvedValue(REPORT);
    renderViewer(htmlFile(true));
    const badge = screen.getByTestId('conformance-badge');
    expect(badge.getAttribute('data-conformance')).toBe('issues');
    expect(badge.textContent).toBe('1');
    expect(badge.getAttribute('aria-label')).toBe('规范检查 · 1 项偏差');
    expect(fetchProjectFileConformanceMock).not.toHaveBeenCalled();

    fireEvent.click(badge);
    await waitFor(() => expect(fetchProjectFileConformanceMock).toHaveBeenCalledTimes(1));
    expect(fetchProjectFileConformanceMock.mock.calls[0]?.slice(0, 2)).toEqual(['project-1', 'workspace.html']);
    const panel = await screen.findByTestId('conformance-panel');
    expect(panel.textContent).toContain('颜色 #ff3366 不在设计系统里');
    expect(badge.getAttribute('aria-pressed')).toBe('true');
  });

  it('shows no badge when the project has no design system', () => {
    renderViewer(htmlFile(false), null);
    expect(screen.queryByTestId('conformance-badge')).toBeNull();
  });

  it('shows a neutral badge with a design system but no cache, and ignores a cache for another file state', async () => {
    fetchProjectFileConformanceMock.mockResolvedValue(REPORT);
    const stale = htmlFile(true);
    stale.mtime = 1710009999; // the page changed since the sidecar was written
    renderViewer(stale);
    const badge = screen.getByTestId('conformance-badge');
    expect(badge.getAttribute('data-conformance')).toBe('hidden');
    expect(badge.textContent).toBe('');
    fireEvent.click(badge);
    const panel = await screen.findByTestId('conformance-panel');
    await waitFor(() => expect(panel.textContent).toContain('颜色 #ff3366 不在设计系统里'));
  });

  it('asks the preview bridge to reveal a row\'s element and draws the echoed outline', async () => {
    fetchProjectFileConformanceMock.mockResolvedValue(REPORT);
    renderViewer(htmlFile(true));
    fireEvent.click(screen.getByTestId('conformance-badge'));
    const row = await screen.findByTestId('conformance-issue');
    const iframe = document.querySelector('iframe[data-od-render-mode="srcdoc"]') as HTMLIFrameElement | null;
    expect(iframe).toBeTruthy();
    const postMessage = vi.fn();
    Object.defineProperty(iframe!, 'contentWindow', { value: { postMessage }, configurable: true });

    fireEvent.click(row);
    await waitFor(() => expect(postMessage).toHaveBeenCalledWith({ type: 'od:conformance-reveal', elementId: 'warn', selector: '[data-od-id="warn"]' }, '*'));
    expect(row.getAttribute('aria-pressed')).toBe('true');

    // The bridge answers with the element's geometry → the host outlines it.
    window.dispatchEvent(new MessageEvent('message', { source: iframe!.contentWindow as Window, data: { type: 'od:conformance-target', found: true, position: { x: 10, y: 20, width: 100, height: 30 } } }));
    const overlay = await screen.findByTestId('conformance-reveal-overlay');
    expect(overlay.style.width).toBe('100px');

    // A second click clears the reveal and the outline goes away.
    fireEvent.click(row);
    await waitFor(() => expect(postMessage).toHaveBeenCalledWith({ type: 'od:conformance-clear' }, '*'));
    await waitFor(() => expect(screen.queryByTestId('conformance-reveal-overlay')).toBeNull());
  });
});
