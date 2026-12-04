// @vitest-environment jsdom
// The compare frames are sandboxed srcDoc documents, so their CSS/image loads
// carry no cookie and a multi-user daemon refuses the raw routes (the page
// rendered unstyled). Both sides resolve against one scoped preview base:
// the current files at its root, a version's files under `.od-history/<v>/`.

import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { exampleProjectVersionSummary } from '@open-design/contracts';

import { VersionCompareView } from '../../src/components/VersionCompareView';
import { I18nProvider } from '../../src/i18n';

afterEach(cleanup);

const OLD = 'a'.repeat(40);
const SCOPE = 'http://localhost/api/projects/p1/preview/scope-abcdefgh/';

describe('VersionCompareView scoped preview base', () => {
  it('points each side\'s <base> at the scope, old versions under .od-history', async () => {
    const { container } = render(
      <I18nProvider initial="en">
        <VersionCompareView
          projectId="p1"
          from={OLD}
          to="working"
          initialPath="console/cache-create.html"
          compare={async () => ({ from: exampleProjectVersionSummary, to: { working: true } as never, files: [{ path: 'console/cache-create.html', status: 'modified', kind: 'html' }] })}
          fetchVersionFile={async () => '<!doctype html><html><head></head><body><h1>old</h1></body></html>'}
          fetchWorkingFile={async () => '<!doctype html><html><head></head><body><h1>new</h1></body></html>'}
          mintPreviewScope={async () => ({ href: `${SCOPE}console/`, expiresAt: Date.now() + 60_000 })}
        />
      </I18nProvider>,
    );
    await waitFor(() => expect(container.querySelectorAll('iframe').length).toBe(2));
    const [before, after] = Array.from(container.querySelectorAll('iframe')).map((f) => f.getAttribute('srcdoc') ?? '');
    expect(before).toContain(`<base href="${SCOPE}.od-history/${OLD}/console/"`);
    expect(after).toContain(`<base href="${SCOPE}console/"`);
  });

  it('mints its scope for exactly the versions it shows (B1)', async () => {
    const minted: unknown[][] = [];
    const { container } = render(
      <I18nProvider initial="en">
        <VersionCompareView
          projectId="p1"
          from={OLD}
          to="working"
          initialPath="index.html"
          compare={async () => ({ from: exampleProjectVersionSummary, to: { working: true } as never, files: [{ path: 'index.html', status: 'modified', kind: 'html' }] })}
          fetchVersionFile={async () => '<!doctype html><html><head></head><body><h1>old</h1></body></html>'}
          fetchWorkingFile={async () => '<!doctype html><html><head></head><body><h1>new</h1></body></html>'}
          mintPreviewScope={async (...args) => { minted.push(args); return { href: SCOPE, expiresAt: Date.now() + 60_000 }; }}
        />
      </I18nProvider>,
    );
    await waitFor(() => expect(container.querySelectorAll('iframe').length).toBe(2));
    expect(minted[0]?.[3]).toEqual({ historyVersionIds: [OLD] });
  });

  it('says so when the page did not exist in the earlier version', async () => {
    const { findByTestId, container } = render(
      <I18nProvider initial="en">
        <VersionCompareView
          projectId="p1"
          from={OLD}
          to="working"
          initialPath="new-page.html"
          compare={async () => ({ from: exampleProjectVersionSummary, to: { working: true } as never, files: [{ path: 'new-page.html', status: 'added', kind: 'html' }] })}
          fetchVersionFile={async () => { throw new Error('404'); }}
          fetchWorkingFile={async () => '<!doctype html><html><head></head><body><h1>new</h1></body></html>'}
          mintPreviewScope={async () => null}
        />
      </I18nProvider>,
    );
    expect((await findByTestId('version-compare-before-missing')).textContent).toContain('did not exist');
    expect(container.querySelectorAll('iframe').length).toBe(1);
  });
});
