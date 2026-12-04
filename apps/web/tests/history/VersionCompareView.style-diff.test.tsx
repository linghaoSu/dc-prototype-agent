// @vitest-environment jsdom
// #87 — style-only block changes: their own overlay kind (dashed), a
// 「Style changes N」 chip in the footer that jumps both panes to the next
// one, and the footer copy that says computed styles are covered.

import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { exampleProjectVersionSummary } from '@open-design/contracts';

import { VersionCompareView } from '../../src/components/VersionCompareView';
import { I18nProvider } from '../../src/i18n';
import { COMPARE_BRIDGE_MESSAGE, COMPARE_SCROLL_MESSAGE } from '../../src/lib/preview/compare-bridge';
import { en } from '../../src/i18n/locales/en';

afterEach(cleanup);

const HTML = '<!doctype html><html><head></head><body><main data-od-id="a">hi</main></body></html>';

describe('VersionCompareView — style-only changes (#87)', () => {
  it('draws style changes with their own kind, counts them, and the chip scrolls both panes', async () => {
    const { container, getByTestId } = render(
      <I18nProvider initial="en">
        <VersionCompareView
          projectId="p1"
          from={'a'.repeat(40)}
          to={'b'.repeat(40)}
          initialPath="index.html"
          compare={async () => ({ from: exampleProjectVersionSummary, to: exampleProjectVersionSummary, files: [{ path: 'index.html', status: 'modified', kind: 'html' }] })}
          fetchVersionFile={async () => HTML}
          mintPreviewScope={async () => null}
        />
      </I18nProvider>,
    );
    await waitFor(() => expect(container.querySelectorAll('iframe').length).toBe(2));
    expect(container.textContent).toContain(en['projectHistory.highlightLimits']);
    const frames = Array.from(container.querySelectorAll('iframe'));
    const posted: Array<{ type: string; scrollY: number }> = [];
    const windows = frames.map(() => ({ postMessage: (m: { type: string; scrollY: number }) => posted.push(m) }));
    frames.forEach((frame, i) => Object.defineProperty(frame, 'contentWindow', { value: windows[i] }));
    const node = (odId: string, y: number, textHash: string, styleHash: string) => ({ odId, rect: { x: 0, y, width: 100, height: 40 }, textHash, attrHash: 'a', styleHash, sizeKey: '100x40' });
    const send = (source: unknown, nodes: unknown[]) => window.dispatchEvent(new MessageEvent('message', { data: { type: COMPARE_BRIDGE_MESSAGE, nodes, scrollY: 0, docHeight: 1000 }, source: source as Window }));
    const before = [node('a', 0, 't', 's'), node('b', 100, 't', 's'), node('c', 300, 't', 'red'), node('d', 500, 't', 's'), node('e', 700, 't', 's'), node('f', 900, 't', 's')];
    const after = [node('a', 0, 't', 's'), node('b', 100, 'edited', 'other'), node('c', 300, 't', 'blue'), node('d', 500, 't', 's'), node('e', 700, 't', 's'), node('f', 900, 't', 's')];
    send(windows[0], before);
    send(windows[1], after);
    await waitFor(() => expect(container.querySelector('[data-testid="version-compare-style-count"]')).toBeTruthy());
    expect(getByTestId('version-compare-style-count').textContent).toBe('Style changes 1');
    const kinds = Array.from(container.querySelectorAll('[data-kind]:not([aria-hidden="true"][class*="swatch"])')).map((el) => el.getAttribute('data-kind'));
    expect(kinds.filter((k) => k === 'style')).toHaveLength(2); // one per pane
    expect(kinds.filter((k) => k === 'changed')).toHaveLength(2); // the text edit keeps its kind
    fireEvent.click(getByTestId('version-compare-style-count'));
    const scrolls = posted.filter((m) => m.type === COMPARE_SCROLL_MESSAGE);
    expect(scrolls).toHaveLength(2);
    expect(scrolls.every((m) => m.scrollY === 260)).toBe(true);
  });
});
