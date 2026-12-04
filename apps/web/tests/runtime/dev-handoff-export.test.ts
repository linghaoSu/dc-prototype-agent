// H6 "开发交付包" — the share menu's developer handoff package is the same set
// of files `od handoff bundle --out` writes, built in the browser from one
// read of `GET /api/projects/:id/dev-handoff` plus the per-page captures.

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DevHandoffBundle } from '@open-design/contracts';

import { exportDevHandoffBundle } from '../../src/runtime/exports';
import { buildZip } from '../../src/runtime/zip';
import { workspaceContextFixture } from '../helpers/workspace-context';

const PROJECT = 'p-console';
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const BUNDLE: DevHandoffBundle = {
  version: 1, projectId: PROJECT, projectName: 'Console 控制台', generatedAt: '2026-11-04T00:00:00.000Z',
  designSystem: { id: 'user:dce6', title: 'dce6 cloud console' }, entryFile: 'index.html',
  files: ['index.html', 'pages/detail.html', 'docs/project.spec.json'],
  pages: [
    { file: 'index.html', title: '集群列表', role: 'launcher-overview', componentCount: 2, conformance: null, specScreenId: 'screen.cluster-list', screenshot: { imageUrl: `/api/projects/${PROJECT}/flow/images/${'a'.repeat(64)}.png`, imagePath: `od-flow/images/${'a'.repeat(64)}.png`, status: 'fresh' } },
    { file: 'pages/detail.html', title: null, role: 'screen', componentCount: 0, conformance: null, specScreenId: null, screenshot: { imageUrl: `/api/projects/${PROJECT}/flow/images/${'b'.repeat(64)}.png`, status: 'stale' } },
  ],
  libs: [{ id: 'core', displayName: 'dao-style' }],
  components: [{ ref: 'core/button', lib: 'core', name: 'button', displayName: '按钮', libDisplayName: 'dao-style', tag: 'dao-button', known: true, count: 2, pages: [{ file: 'index.html', count: 2, elementIds: ['a', 'b'] }] }],
  tokens: [{ name: '--accent', value: '#226BDB', category: 'color' }], tokensCss: ':root{--accent:#226BDB}',
  spec: { version: 1, screens: [{ id: 'screen.cluster-list', file: 'index.html' }] } as never,
  specOutdated: null,
  conformance: null,
  skipped: [],
};

/** Walk the stored-mode local headers `buildZip` writes. */
async function entriesOf(blob: Blob): Promise<Map<string, Uint8Array>> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Map<string, Uint8Array>();
  let offset = 0;
  while (offset + 30 <= bytes.length && view.getUint32(offset, true) === 0x04034b50) {
    const size = view.getUint32(offset + 18, true);
    const nameLength = view.getUint16(offset + 26, true);
    const extraLength = view.getUint16(offset + 28, true);
    const name = new TextDecoder().decode(bytes.subarray(offset + 30, offset + 30 + nameLength));
    const start = offset + 30 + nameLength + extraLength;
    out.set(name, bytes.subarray(start, start + size));
    offset = start + size;
  }
  return out;
}

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

describe('exportDevHandoffBundle', () => {
  afterEach(() => vi.restoreAllMocks());

  it('zips handoff.json, components.json, spec.json, the DESIGN-HANDOFF pair and the captures that exist', async () => {
    const calls: Array<{ url: string; headers: Record<string, string> | undefined }> = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, headers: init?.headers as Record<string, string> | undefined });
      if (url === `/api/projects/${PROJECT}/dev-handoff`) return new Response(JSON.stringify(BUNDLE), { status: 200, headers: { 'content-type': 'application/json' } });
      if (url === BUNDLE.pages[0]!.screenshot!.imageUrl) return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } });
      return new Response('gone', { status: 404 });
    }) as unknown as typeof fetch;
    let downloaded: { blob: Blob; filename: string } | null = null;
    const workspaceContext = workspaceContextFixture({ workspaceId: 'ws-1', workspaceMemberId: 'm-1' });

    const result = await exportDevHandoffBundle({
      projectId: PROJECT,
      fallbackTitle: 'fallback',
      workspaceContext,
      fetchImpl,
      origin: 'http://127.0.0.1:17456',
      download: (blob, filename) => { downloaded = { blob, filename }; },
    });

    expect(calls[0]!.headers).toMatchObject({ 'x-od-workspace-id': workspaceContext.workspaceId });
    expect(calls.map((call) => call.url)).toEqual([
      `/api/projects/${PROJECT}/dev-handoff`,
      BUNDLE.pages[0]!.screenshot!.imageUrl,
      BUNDLE.pages[1]!.screenshot!.imageUrl,
    ]);
    expect(result.filename).toBe('Console-handoff.zip');
    expect(result.files).toEqual(['handoff.json', 'components.json', 'spec.json', 'DESIGN-HANDOFF.md', 'DESIGN-MANIFEST.json', 'screenshots/index.png']);
    expect(downloaded!.filename).toBe(result.filename);

    const entries = await entriesOf(downloaded!.blob);
    const prefix = 'Console/';
    expect([...entries.keys()].sort()).toEqual(result.files.map((file) => prefix + file).sort());
    expect(entries.get(`${prefix}screenshots/index.png`)).toEqual(PNG);

    const written = JSON.parse(text(entries.get(`${prefix}handoff.json`)!)) as DevHandoffBundle;
    expect(written.pages[0]!.screenshot).toMatchObject({ imagePath: 'screenshots/index.png', imageUrl: `http://127.0.0.1:17456${BUNDLE.pages[0]!.screenshot!.imageUrl}` });
    // The capture that could not be fetched keeps a URL that still opens outside the browser.
    expect(written.pages[1]!.screenshot).toEqual({ ...BUNDLE.pages[1]!.screenshot, imageUrl: `http://127.0.0.1:17456${BUNDLE.pages[1]!.screenshot!.imageUrl}` });
    expect(JSON.parse(text(entries.get(`${prefix}components.json`)!))).toMatchObject({ total: 2, pages: ['index.html', 'pages/detail.html'] });
    expect(JSON.parse(text(entries.get(`${prefix}spec.json`)!))).toEqual(BUNDLE.spec);
    const md = text(entries.get(`${prefix}DESIGN-HANDOFF.md`)!);
    expect(md).toContain('| `core/button` | dao-style | 按钮 | `dao-button` | 2 |');
    expect(md).toContain('- `index.html` — 集群列表: `screenshots/index.png`');
    expect(JSON.parse(text(entries.get(`${prefix}DESIGN-MANIFEST.json`)!))).toMatchObject({ designSystem: { id: 'user:dce6' } });
  });

  it('#88: ships the project files under src/ and points the guide there; includeSources:false writes the facts only', async () => {
    const SOURCES: Record<string, string> = { 'index.html': '<html>index</html>', 'styles.css': 'body{}', 'pages/detail.html': '<html>detail</html>' };
    const withSources: DevHandoffBundle = { ...BUNDLE, sources: { dir: 'src', files: [...Object.keys(SOURCES), 'gone.js'] } };
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === `/api/projects/${PROJECT}/dev-handoff`) return new Response(JSON.stringify(withSources), { status: 200 });
      const raw = url.startsWith(`/api/projects/${PROJECT}/raw/`) ? decodeURIComponent(url.slice(`/api/projects/${PROJECT}/raw/`.length)) : null;
      if (raw && SOURCES[raw] !== undefined) return new Response(SOURCES[raw], { status: 200 });
      return new Response('gone', { status: 404 });
    }) as unknown as typeof fetch;
    let blob: Blob | null = null;
    await exportDevHandoffBundle({ projectId: PROJECT, fallbackTitle: 'x', fetchImpl, origin: 'http://d', download: (b) => { blob = b; } });
    const entries = await entriesOf(blob!);
    expect(text(entries.get('Console/src/index.html')!)).toBe(SOURCES['index.html']);
    expect(text(entries.get('Console/src/styles.css')!)).toBe(SOURCES['styles.css']);
    const md = text(entries.get('Console/DESIGN-HANDOFF.md')!);
    expect(md).toContain('Start from `src/index.html`');
    expect(md).toContain('- `src/styles.css`');
    const written = JSON.parse(text(entries.get('Console/handoff.json')!)) as DevHandoffBundle;
    expect(written.sources).toMatchObject({ dir: 'src', missing: ['gone.js'] });

    let factsOnly: Blob | null = null;
    await exportDevHandoffBundle({ projectId: PROJECT, fallbackTitle: 'x', fetchImpl, origin: 'http://d', includeSources: false, download: (b) => { factsOnly = b; } });
    const factsEntries = await entriesOf(factsOnly!);
    expect([...factsEntries.keys()].some((name) => name.startsWith('Console/src/'))).toBe(false);
    expect(JSON.parse(text(factsEntries.get('Console/handoff.json')!)).sources).toBeNull();
  });

  it('#88: holds src/ to a total-bytes cap; files beyond it are listed as size-cap in handoff.json and the guide, never fetched', async () => {
    const SOURCES: Record<string, string> = { 'index.html': '0123456789', 'big.png': 'x'.repeat(50), 'styles.css': '01234' };
    const capped: DevHandoffBundle = { ...BUNDLE, sources: { dir: 'src', files: Object.keys(SOURCES), sizes: Object.fromEntries(Object.entries(SOURCES).map(([name, body]) => [name, body.length])) } };
    const fetched: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === `/api/projects/${PROJECT}/dev-handoff`) return new Response(JSON.stringify(capped), { status: 200 });
      const raw = url.startsWith(`/api/projects/${PROJECT}/raw/`) ? decodeURIComponent(url.slice(`/api/projects/${PROJECT}/raw/`.length)) : null;
      if (raw && SOURCES[raw] !== undefined) { fetched.push(raw); return new Response(SOURCES[raw], { status: 200 }); }
      return new Response('gone', { status: 404 });
    }) as unknown as typeof fetch;
    let blob: Blob | null = null;
    await exportDevHandoffBundle({ projectId: PROJECT, fallbackTitle: 'x', fetchImpl, origin: 'http://d', maxSourceBytes: 20, download: (b) => { blob = b; } });
    expect(fetched.sort()).toEqual(['index.html', 'styles.css']);
    const entries = await entriesOf(blob!);
    expect(entries.has('Console/src/big.png')).toBe(false);
    const written = JSON.parse(text(entries.get('Console/handoff.json')!)) as DevHandoffBundle;
    expect(written.sources?.omitted).toEqual([{ file: 'big.png', reason: 'size-cap' }]);
    expect(text(entries.get('Console/DESIGN-HANDOFF.md')!)).toContain('- Not in this package (1): `big.png` (beyond the package size cap)');
  });

  it('fails loudly when the bundle itself cannot be read', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 500 })) as unknown as typeof fetch;
    const download = vi.fn();
    await expect(exportDevHandoffBundle({ projectId: PROJECT, fallbackTitle: 'x', fetchImpl, download })).rejects.toThrow(/500/);
    expect(download).not.toHaveBeenCalled();
  });

  it('buildZip stores binary entries byte for byte', async () => {
    const entries = await entriesOf(buildZip([{ path: 'a.png', content: PNG }, { path: 'b.txt', content: 'hi' }]));
    expect(entries.get('a.png')).toEqual(PNG);
    expect(text(entries.get('b.txt')!)).toBe('hi');
  });
});
