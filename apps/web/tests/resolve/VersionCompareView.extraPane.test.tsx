// @vitest-environment jsdom
// F14g W-rs-d — `VersionCompareView` `extraPane`: a third iframe from the
// staging version on the same scroll bus (all three receive the scroll
// message); `embedded` hides the title / page select; side labels come from
// the host.

import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { exampleProjectVersionSummary } from '@open-design/contracts';

import { VersionCompareView } from '../../src/components/VersionCompareView';
import { I18nProvider } from '../../src/i18n';
import { COMPARE_BRIDGE_MESSAGE, COMPARE_SCROLL_MESSAGE } from '../../src/lib/preview/compare-bridge';

afterEach(cleanup);

const HTML = '<!doctype html><html><body><main data-od-id="a"><h1>hi</h1></main></body></html>';
const STAGING = '9'.repeat(40);

describe('VersionCompareView extraPane (W-rs-d)', () => {
  it('mounts three sandboxed panes, labels them, hides the toolbar title when embedded, and scrolls all three', async () => {
    const fetched: string[] = [];
    const { container } = render(
      <I18nProvider initial="en">
        <VersionCompareView
          projectId="p1"
          from={exampleProjectVersionSummary.versionId}
          to={'c'.repeat(40)}
          initialPath="index.html"
          embedded
          sideLabels={{ before: 'Team version (Chen)', after: 'Your work (today)' }}
          extraPane={{ ref: STAGING, label: 'Combined (agent, just now)' }}
          compare={async () => ({ from: exampleProjectVersionSummary, to: exampleProjectVersionSummary, files: [{ path: 'index.html', status: 'modified', kind: 'html' }] })}
          fetchVersionFile={async (_p, ref) => { fetched.push(ref); return HTML; }}
        />
      </I18nProvider>,
    );
    await waitFor(() => expect(container.querySelectorAll('iframe').length).toBe(3));
    expect(fetched).toContain(STAGING);
    for (const frame of Array.from(container.querySelectorAll('iframe'))) expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-downloads');
    expect(container.querySelector('[data-panes="3"]')).toBeTruthy();
    expect(container.textContent).toContain('Team version (Chen)');
    expect(container.textContent).toContain('Your work (today)');
    expect(container.textContent).toContain('Combined (agent, just now)');
    // Frames and controls carry localized names, never the internal side ids.
    expect(Array.from(container.querySelectorAll('iframe')).map((f) => f.getAttribute('title'))).toEqual(['Team version (Chen)', 'Your work (today)', 'Combined (agent, just now)']);
    expect(container.querySelector('[role="group"]')?.getAttribute('aria-label')).toBe('Viewport');
    expect(container.querySelector('h3')).toBeNull();
    expect(container.querySelector('select')).toBeNull();
    // Bridge messages from before + extra (team → combined) build the diff; the overlays live on those two panes only.
    const frames = Array.from(container.querySelectorAll('iframe'));
    const posted: Array<{ type: string; scrollY: number }> = [];
    const windows = frames.map(() => ({ postMessage: (m: { type: string; scrollY: number }) => posted.push(m) }));
    frames.forEach((frame, i) => Object.defineProperty(frame, 'contentWindow', { value: windows[i] }));
    const node = (odId: string, textHash: string) => ({ odId, rect: { x: 0, y: 120, width: 100, height: 40 }, textHash, attrHash: 'a' });
    const send = (source: unknown, nodes: unknown[]) => window.dispatchEvent(new MessageEvent('message', { data: { type: COMPARE_BRIDGE_MESSAGE, nodes, scrollY: 0, docHeight: 1000 }, source: source as Window }));
    const base = [node('a', 't1'), node('b', 'same'), node('c', 'same'), node('d', 'same'), node('e', 'same')];
    send(windows[0], base);
    send(windows[2], [node('a', 't2'), ...base.slice(1)]); // combined differs from team in one region
    send(windows[1], base.map((n) => ({ ...n, textHash: 'yours' }))); // yours: not part of the overlay diff in S3
    await waitFor(() => expect(container.querySelector('[data-testid="version-compare-count"]')!.textContent).toContain('1'));
    const next = Array.from(container.querySelectorAll('button')).find((b) => b.getAttribute('aria-label') === 'Next change')!;
    fireEvent.click(next);
    expect(posted.filter((m) => m.type === COMPARE_SCROLL_MESSAGE)).toHaveLength(3);
    // Overlays: before + extra panes, not the middle (yours) pane.
    const overlays = container.querySelectorAll('[class*="overlay"]:not([class*="overlays"])');
    expect(overlays.length).toBe(2);
  });
});
