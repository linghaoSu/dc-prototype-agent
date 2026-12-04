import { describe, expect, it } from 'vitest';

import { parseDesignMd } from '../../src/runtime/design-md-parse';
import { parsedToKit } from '../../src/runtime/design-kit';

describe('parsedToKit package static assets', () => {
  it('falls back to declared components and omits missing artifacts when packaged system files are absent', () => {
    const kit = parsedToKit(parseDesignMd('# Tom Modern Design'), {
      designSystemId: 'tom-modern',
      editable: false,
      packageInfo: {
        availableFiles: [
          'DESIGN.md',
          'tokens.css',
          'components.html',
        ],
        manifest: {
          schemaVersion: 'od-design-system-project/v1',
          id: 'tom-modern',
          name: 'Tom Modern Design',
          category: 'Starter',
          files: {
            design: 'DESIGN.md',
            tokens: 'tokens.css',
            components: 'components.html',
          },
        },
      },
    });

    expect(kit.system).toMatchObject({
      kitUrl: '/api/design-systems/tom-modern/static?path=components.html',
      kitLabel: 'components.html',
    });
    expect(kit.system?.kitDarkUrl).toBeUndefined();
    expect(kit.assets).toBeUndefined();
  });

  it('keeps generated system kit and artifact URLs when the package includes them', () => {
    const kit = parsedToKit(parseDesignMd('# Bento'), {
      designSystemId: 'bento',
      editable: false,
      packageInfo: {
        availableFiles: [
          'system/kit.html',
          'system/kit.dark.html',
          'system/artifacts/landing.html',
        ],
        manifest: {
          schemaVersion: 'od-design-system-project/v1',
          id: 'bento',
          name: 'Bento',
          category: 'Layout',
          files: {
            design: 'DESIGN.md',
            tokens: 'tokens.css',
            components: 'components.html',
          },
        },
      },
    });

    expect(kit.system).toMatchObject({
      kitUrl: '/api/design-systems/bento/static?path=system%2Fkit.html',
      kitDarkUrl: '/api/design-systems/bento/static?path=system%2Fkit.dark.html',
      kitLabel: 'system/kit.html',
    });
    expect(kit.assets).toEqual([
      {
        kind: 'landing',
        label: 'Landing page',
        url: '/api/design-systems/bento/static?path=system%2Fartifacts%2Flanding.html',
      },
    ]);
  });
});

describe('parsedToKit preview scope (#48)', () => {
  // The kit tab shows template pages in a sandboxed frame: no cookie, so the
  // authenticated /static form is refused on a multi-user daemon and the page
  // renders without its icon font. When the detail route hands out a scope,
  // every embedded page and asset tile rides it.
  it('builds kit, template and asset URLs under packageInfo.previewBase when the daemon provides one', () => {
    const kit = parsedToKit(parseDesignMd('# dce6'), {
      designSystemId: 'user:dce6',
      editable: false,
      packageInfo: {
        previewBase: '/api/design-systems/user%3Adce6/preview/scope-1/',
        availableFiles: ['DESIGN.md', 'tokens.css', 'components.html', 'preview/app-create.html', 'icons.css'],
        manifest: {
          schemaVersion: 'od-design-system-project/v1',
          id: 'dce6',
          name: 'dce6',
          category: 'Imported',
          files: { design: 'DESIGN.md', tokens: 'tokens.css', components: 'components.html' },
          preview: { dir: 'preview', pages: [{ path: 'preview/app-create.html', role: 'app:create', title: 'Create' }] },
        },
      },
    });
    expect(kit.system?.kitUrl).toBe('/api/design-systems/user%3Adce6/preview/scope-1/components.html');
    expect(kit.assets?.map((asset) => asset.url)).toEqual(['/api/design-systems/user%3Adce6/preview/scope-1/preview/app-create.html']);
    expect(JSON.stringify(kit)).not.toContain('/static');
  });
});
