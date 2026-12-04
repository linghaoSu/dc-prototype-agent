// @vitest-environment jsdom
// §5 read-only surfaces never grant `allow-same-origin`: a historical page (or
// a foreign commit an agent made inside the subject) must not run with the
// app's origin, cookies, or workspace headers. Matches the live viewer's
// `allow-scripts allow-downloads` policy.

import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { exampleProjectVersionSummary } from '@open-design/contracts';

import { ProjectVersionViewer } from '../../src/components/ProjectVersionViewer';
import { VersionCompareView } from '../../src/components/VersionCompareView';
import { I18nProvider } from '../../src/i18n';

afterEach(cleanup);

const HTML = '<!doctype html><html><body><main data-od-id="a"><h1>hi</h1></main></body></html>';

describe('history iframes sandbox (W-sandbox)', () => {
  it('ProjectVersionViewer page and deck frames omit allow-same-origin', async () => {
    const { container, rerender } = render(
      <I18nProvider initial="en">
        <ProjectVersionViewer projectId="p1" version={exampleProjectVersionSummary} filePath="index.html" fetchFile={async () => HTML} mintPreviewScope={async () => null} />
      </I18nProvider>,
    );
    await waitFor(() => expect(container.querySelector('iframe')).not.toBeNull());
    const pageFrame = container.querySelector('iframe')!;
    expect(pageFrame.getAttribute('srcdoc')).toContain(`/history/${exampleProjectVersionSummary.versionId}/raw/`);
    expect(pageFrame.getAttribute('sandbox')).toBe('allow-scripts allow-downloads');
    rerender(
      <I18nProvider initial="en">
        <ProjectVersionViewer projectId="p1" version={exampleProjectVersionSummary} filePath="deck.html" isDeck fetchFile={async () => HTML} mintPreviewScope={async () => null} />
      </I18nProvider>,
    );
    await waitFor(() => expect(container.querySelector('iframe[srcdoc]')).not.toBeNull());
    expect(container.querySelector('iframe')!.getAttribute('sandbox')).toBe('allow-scripts allow-downloads');
  });

  it('VersionCompareView panes omit allow-same-origin', async () => {
    const { container } = render(
      <I18nProvider initial="en">
        <VersionCompareView
          projectId="p1"
          from={exampleProjectVersionSummary.versionId}
          to="working"
          initialPath="index.html"
          compare={async () => ({ from: exampleProjectVersionSummary, to: { working: true }, files: [{ path: 'index.html', status: 'modified', kind: 'html' }] })}
          fetchVersionFile={async () => HTML}
          fetchWorkingFile={async () => HTML}
        />
      </I18nProvider>,
    );
    await waitFor(() => expect(container.querySelectorAll('iframe').length).toBe(2));
    for (const frame of Array.from(container.querySelectorAll('iframe'))) {
      expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-downloads');
    }
  });
});
