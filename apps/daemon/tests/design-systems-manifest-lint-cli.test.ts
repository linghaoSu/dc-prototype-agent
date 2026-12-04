// `od tools design-systems lint` — local check of the owner-maintained
// `libs[]` layer of components.manifest.json, with no daemon in the loop.

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { lintManifestFile, runDesignSystemsToolCli } from '../src/tools-design-systems-cli.js';

const MANIFEST = {
  schemaVersion: 'od-components-manifest/v1', brandId: 'dce6-cloud-console', source: { componentsHtml: 'components.html' },
  libs: [
    { id: 'core', name: 'dao-style', gitlab: 'example-org/dao-style', docs: 'http://192.0.2.100:30000' },
    { id: 'extend', name: 'dao-style-extend', gitlab: 'example-org/dao-style-extend', docs: 'http://192.0.2.100:30001' },
  ],
  components: [{ name: 'button', tag: 'dao-button', lib: 'core' }, { name: 'tree', tag: 'dao-tree', lib: 'extend' }],
  fixture: { styleBlockCount: 0, selectorCount: 0, classCount: 0, elementCount: 0 },
  tokens: { declared: [], referenced: [], unusedDeclared: [], undeclaredReferenced: [] },
  selectors: [], classes: [], elements: [], groups: [], literals: { colorExpressions: 0, pixelValues: 0, hardcodedFontFamilies: 0 },
};

function capture() {
  let stdout = '';
  let stderr = '';
  return { io: { stdout: (t: string) => { stdout += t; }, stderr: (t: string) => { stderr += t; } }, out: () => stdout, err: () => stderr };
}

describe('od tools design-systems lint', () => {
  const dirs: string[] = [];
  afterEach(async () => { while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true }); });
  async function pkg(manifest: unknown): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'od-ds-lint-'));
    dirs.push(dir);
    await writeFile(path.join(dir, 'components.manifest.json'), JSON.stringify(manifest, null, 2));
    return dir;
  }

  it('passes a package directory whose components all point at declared libs', async () => {
    const dir = await pkg(MANIFEST);
    const c = capture();
    expect((await lintManifestFile(dir, false, c.io)).exitCode).toBe(0);
    expect(c.out()).toContain('ok — 0 errors, 0 warnings · libs: core, extend');
  });

  it('fails on a missing lib reference and says which component and which lib', async () => {
    const dir = await pkg({ ...MANIFEST, components: [...MANIFEST.components, { name: 'cluster-card', tag: 'dao-cluster-card', lib: 'biz' }] });
    const c = capture();
    expect((await lintManifestFile(path.join(dir, 'components.manifest.json'), true, c.io)).exitCode).toBe(1);
    const report = JSON.parse(c.out()) as { ok: boolean; findings: Array<{ code: string; path: string; message: string }> };
    expect(report.ok).toBe(false);
    expect(report.findings).toEqual([expect.objectContaining({ code: 'component-lib-missing', path: 'components[2].lib' })]);
    expect(report.findings[0]!.message).toContain('"biz"');
  });

  it('warnings alone exit 0; a missing file exits 1 without a daemon', async () => {
    const dir = await pkg({ ...MANIFEST, libs: [...MANIFEST.libs, { id: 'biz' }] });
    const c = capture();
    expect((await lintManifestFile(dir, false, c.io)).exitCode).toBe(0);
    expect(c.out()).toContain('warning libs[2].name');
    expect(c.out()).toContain('warning libs[2]: lib "biz" is declared but no component points at it');
    const missing = capture();
    expect((await lintManifestFile(path.join(dir, 'nope'), false, missing.io)).exitCode).toBe(1);
    expect(missing.err()).toContain('could not read');
  });

  it('is reachable as the `lint` command and needs no OD_DAEMON_URL', async () => {
    const dir = await pkg(MANIFEST);
    const saved = { url: process.env.OD_DAEMON_URL, token: process.env.OD_TOOL_TOKEN };
    delete process.env.OD_DAEMON_URL;
    delete process.env.OD_TOOL_TOKEN;
    const write = process.stdout.write.bind(process.stdout);
    let printed = '';
    process.stdout.write = ((chunk: string | Uint8Array) => { printed += String(chunk); return true; }) as typeof process.stdout.write;
    try {
      expect((await runDesignSystemsToolCli(['lint', '--path', dir, '--json'])).exitCode).toBe(0);
    } finally {
      process.stdout.write = write;
      if (saved.url !== undefined) process.env.OD_DAEMON_URL = saved.url;
      if (saved.token !== undefined) process.env.OD_TOOL_TOKEN = saved.token;
    }
    expect(JSON.parse(printed)).toMatchObject({ ok: true, libs: ['core', 'extend'] });
  });
});
