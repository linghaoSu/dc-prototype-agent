import { describe, expect, it } from 'vitest';

import {
  designSystemPreviewScopedAssetUrl,
  inlineDesignSystemPreviewRelativeAssets,
} from '../../src/components/workspace/design-system-preview-inline';

const page = '<!doctype html><html><head><link rel="stylesheet" href="../icons.css"></head>'
  + '<body><img src="../assets/logo/mark.png"><i class="dao-icon icon-x"></i></body></html>';
const iconsCss = '@font-face{font-family:"Icons";src:url("assets/fonts/Icons.woff2") format("woff2"),url(assets/fonts/Icons.woff) format("woff")}';
const files: Record<string, string> = { 'icons.css': iconsCss };
const fetchText = async (filePath: string) => files[filePath] ?? null;

describe('design-system inline preview: asset URLs the sandboxed frame can load', () => {
  it('inlines the stylesheet and points its fonts and the page images at the project', async () => {
    const html = await inlineDesignSystemPreviewRelativeAssets(page, 'ds-acme', 'preview/app-create.html', null, { fetchText });
    expect(html).toContain('data-od-inline-asset="../icons.css"');
    expect(html).toContain('url("/api/projects/ds-acme/raw/assets/fonts/Icons.woff2")');
    expect(html).toContain('url("/api/projects/ds-acme/raw/assets/fonts/Icons.woff")');
    expect(html).toContain('src="/api/projects/ds-acme/raw/assets/logo/mark.png"');
  });

  // A team / multi-user preview mints a scope; the opaque-origin frame can
  // read the project only through it. Nothing in the output may fall back to
  // the cookie-gated raw route, or the font request is refused and every icon
  // renders blank while the rest of the page looks fine.
  it('places every font, image and script URL under the minted preview scope, none on the raw route', async () => {
    const scopeHref = 'http://localhost:3000/api/projects/ds-acme/preview/scope-1/preview/';
    const html = await inlineDesignSystemPreviewRelativeAssets(
      `${page}<script src="../interactions.js"></script>`,
      'ds-acme',
      'preview/app-create.html',
      { workspaceType: 'team' } as never,
      { fetchText: async (p) => (p === 'interactions.js' ? 'window.x=1' : fetchText(p)), assetUrlFor: (filePath) => designSystemPreviewScopedAssetUrl(scopeHref, filePath) },
    );
    expect(html).toContain('url("http://localhost:3000/api/projects/ds-acme/preview/scope-1/preview/assets/fonts/Icons.woff2")');
    expect(html).toContain('src="http://localhost:3000/api/projects/ds-acme/preview/scope-1/preview/assets/logo/mark.png"');
    expect(html).toContain('data-od-inline-asset="../interactions.js"');
    expect(html).not.toContain('/raw/');
  });

  it('encodes scoped asset paths per segment', () => {
    expect(designSystemPreviewScopedAssetUrl('/api/projects/p/preview/s/', 'assets/fonts/Dao Cloud.woff2'))
      .toBe('/api/projects/p/preview/s/assets/fonts/Dao%20Cloud.woff2');
    expect(designSystemPreviewScopedAssetUrl('/api/projects/p/preview/s', 'a/b.png')).toBe('/api/projects/p/preview/s/a/b.png');
  });
});
