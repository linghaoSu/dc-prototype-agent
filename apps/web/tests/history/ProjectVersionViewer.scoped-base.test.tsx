// @vitest-environment jsdom
// The pinned-version viewer (F13e past version, F14e team / teammate work) is
// a sandboxed frame: its CSS/JS/image loads carry no cookie, so on a
// multi-user daemon the version raw route refuses them and the page renders
// unstyled (ERR_BLOCKED_BY_ORB). It resolves subresources exactly as the
// compare view does — one scoped preview base, the version under
// `.od-history/<v>/` — through the shared helper.

import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { exampleProjectVersionSummary } from '@open-design/contracts';

import { ProjectVersionViewer } from '../../src/components/ProjectVersionViewer';
import { I18nProvider } from '../../src/i18n';

afterEach(cleanup);

const V = exampleProjectVersionSummary.versionId;
const SCOPE = 'http://localhost/api/projects/p1/preview/scope-abcdefgh/';
const HTML = '<!doctype html><html><head><link rel="stylesheet" href="app.css"></head><body><h1>v</h1></body></html>';

describe('ProjectVersionViewer scoped preview base', () => {
  it('renders the page with its <base> under the scope\'s .od-history/<version>/ and mints for exactly that version', async () => {
    const minted: unknown[][] = [];
    const { container } = render(
      <I18nProvider initial="en">
        <ProjectVersionViewer
          projectId="p1" version={exampleProjectVersionSummary} filePath="console/create.html"
          fetchFile={async () => HTML}
          mintPreviewScope={async (...args) => { minted.push(args); return { href: `${SCOPE}console/`, expiresAt: Date.now() + 60_000 }; }}
        />
      </I18nProvider>,
    );
    await waitFor(() => expect(container.querySelector('iframe[srcdoc]')).not.toBeNull());
    const frame = container.querySelector('iframe')!;
    expect(frame.getAttribute('srcdoc')).toContain(`<base href="${SCOPE}.od-history/${V}/console/"`);
    expect(frame.getAttribute('src')).toBeNull();
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-downloads');
    expect(minted[0]?.slice(0, 2)).toEqual(['p1', 'console/create.html']);
    expect(minted[0]?.[3]).toEqual({ historyVersionIds: [V] });
  });

  it('falls back to the version raw base when no scope can be minted (single-user daemon)', async () => {
    const { container } = render(
      <I18nProvider initial="en">
        <ProjectVersionViewer projectId="p1" version={exampleProjectVersionSummary} filePath="index.html" fetchFile={async () => HTML} mintPreviewScope={async () => null} />
      </I18nProvider>,
    );
    await waitFor(() => expect(container.querySelector('iframe[srcdoc]')).not.toBeNull());
    expect(container.querySelector('iframe')!.getAttribute('srcdoc')).toContain(`/api/projects/p1/history/${V}/raw/`);
  });
});
