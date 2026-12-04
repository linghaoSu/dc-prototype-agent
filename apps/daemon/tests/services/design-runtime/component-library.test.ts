import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ComponentLibraryCatalogResponseSchema, LibraryComponentPreviewResponseSchema } from '@open-design/contracts';
import { createComponentLibraryService } from '../../../src/services/design-runtime/component-library.js';
import { clearLibraryPreviewCache } from '../../../src/services/design-runtime/component-library-bundler.js';
import { acmeLibraryDocument, createAcmeLibraryProject, linkOutsidePackage } from '../../fixtures/design-runtime/component-library.js';

const { JSDOM } = createRequire(import.meta.url)('jsdom');
const roots: string[] = [];

async function setup(document: unknown = acmeLibraryDocument) {
  const root = await createAcmeLibraryProject(document); roots.push(root);
  const read = vi.fn(async (path: string) => ({ path, encoding: 'utf8' as const, content: await readFile(join(root, path), 'utf8') }));
  const service = createComponentLibraryService({ acquireAuthority: async () => ({ projectRoot: root, readSourceFile: read, assertCurrent: async () => {}, assertCurrentSync: () => {} }) });
  return { root, read, service };
}

afterEach(async () => { clearLibraryPreviewCache(); await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

describe('installed component libraries', () => {
  it('catalogues published Vue Options API declarations without executing package code', async () => {
    const { service } = await setup();
    const result = ComponentLibraryCatalogResponseSchema.parse(await service.componentLibraries('project'));
    expect(result.libraries).toHaveLength(1);
    const [library] = result.libraries;
    expect(library!.installation).toEqual({ status: 'installed', version: '1.4.2', satisfies: true });
    expect(library!.components.map((component) => component.exportName)).toEqual(['AcmeButton', 'AcmeLazy', 'AcmeTag']);
    const button = library!.components.find((component) => component.exportName === 'AcmeButton')!;
    expect(button).toMatchObject({ id: 'acme/AcmeButton', tag: 'acme-button', declaration: 'dist/button.d.ts', events: ['click'], slots: ['default'], examples: ['Danger'] });
    // Enum choices come from a type alias declared in another published file.
    expect(button.controls).toEqual([
      { name: 'type', kind: 'enum', options: ['primary', 'secondary', 'danger'], required: false, provenance: 'typescript', hasDefault: true },
      { name: 'disabled', kind: 'boolean', required: false, provenance: 'typescript', hasDefault: true },
    ]);
    const tag = library!.components.find((component) => component.exportName === 'AcmeTag')!;
    expect(tag.controls).toEqual([{ name: 'label', kind: 'string', required: true, provenance: 'typescript', hasDefault: false }]);
    expect(result.diagnostics.map((entry) => entry.message)).toEqual([expect.stringContaining('AcmeHelper in dist/helper.d.ts is not a Vue Options API component declaration')]);
  });

  it('reports a missing declaration, a missing package and a version outside the declared range as recoverable facts', async () => {
    const none = await setup(); await rm(join(none.root, 'component-libraries.json'));
    expect(await none.service.componentLibraries('project')).toMatchObject({ document: null, libraries: [], diagnostics: [] });

    const missing = await setup({ ...acmeLibraryDocument, packages: [...acmeLibraryDocument.packages, { id: 'other', name: '@acme/other', version: '^2.0.0' }] });
    const catalog = await missing.service.componentLibraries('project');
    expect(catalog.libraries[1]).toMatchObject({ id: 'other', installation: { status: 'missing' }, components: [] });
    expect(catalog.diagnostics).toContainEqual(expect.objectContaining({ severity: 'warning', message: expect.stringContaining('Install @acme/other@^2.0.0') }));

    const outdated = await setup({ ...acmeLibraryDocument, packages: [{ ...acmeLibraryDocument.packages[0], version: '^2.0.0' }] });
    const stale = await outdated.service.componentLibraries('project');
    expect(stale.libraries[0]!.installation).toEqual({ status: 'installed', version: '1.4.2', satisfies: false });
    expect(stale.diagnostics).toContainEqual(expect.objectContaining({ message: '@acme/ui@1.4.2 is installed but ^2.0.0 is declared.' }));

    const invalid = await setup({ schemaVersion: 1, framework: 'react', adapter: 'vue-options-dts', packages: [] });
    expect((await invalid.service.componentLibraries('project')).diagnostics[0]!.message).toContain('component-libraries.json is invalid');
  });

  it('renders the installed component with host plugins, merged messages, a project setup module and example slots', async () => {
    const { service } = await setup();
    const result = LibraryComponentPreviewResponseSchema.parse(await service.previewLibraryComponent('project', { componentId: 'acme/AcmeButton', example: 'Danger' }));
    expect(result.diagnostics).toEqual([]);
    expect(result.selectedExample).toBe('Danger');
    expect(result.effectiveProps).toEqual({ type: 'danger', $slots: { default: 'Delete' } });
    expect(result.packages).toContainEqual(expect.objectContaining({ name: '@acme/ui', version: '1.4.2', origin: 'installed-package' }));
    expect(result.packages).toContainEqual(expect.objectContaining({ name: 'preview-setup', origin: 'current-project' }));
    // The lazily imported editor is deferred rather than bundled.
    expect(result.bundle!.javascript).not.toContain('a heavy editor');
    expect(result.bundle!.css).toContain('.acme-btn--primary');
    const dom = new JSDOM('<div id="od-preview-root"></div>', { runScripts: 'outside-only' });
    const report = vi.fn(); dom.window.__OD_PREVIEW_REPORT__ = report;
    try {
      dom.window.eval(result.bundle!.javascript);
      dom.window.__OD_COMPONENT_PREVIEW_UPDATE_PROPS__(result.effectiveProps);
      await vi.waitFor(() => expect(dom.window.document.querySelector('button')?.textContent).toBe('Delete'));
      expect(dom.window.document.querySelector('button')!.className).toBe('acme-btn acme-btn--danger');
      await vi.waitFor(() => expect(report).toHaveBeenCalledWith('rendered', undefined));
      // Without slot content the component reads its message through the host setup module.
      dom.window.__OD_COMPONENT_PREVIEW_UPDATE_PROPS__({ type: 'secondary' });
      await vi.waitFor(() => expect(dom.window.document.querySelector('button')?.textContent).toBe('按钮'));
    } finally { dom.window.close(); }
  });

  it('caches bundles by installed versions and rebuilds after the package is reinstalled', async () => {
    const { root, service } = await setup();
    const first = await service.previewLibraryComponent('project', { componentId: 'acme/AcmeTag', props: { label: 'One' } });
    const again = await service.previewLibraryComponent('project', { componentId: 'acme/AcmeTag', props: { label: 'Two' } });
    expect(again.bundle).toEqual(first.bundle);
    expect(again.effectiveProps).toEqual({ label: 'Two' });
    const manifest = join(root, 'node_modules', '@acme', 'ui', 'package.json');
    const { writeFile } = await import('node:fs/promises');
    await writeFile(manifest, (await readFile(manifest, 'utf8')).replace('1.4.2', '1.4.3'));
    const upgraded = await service.previewLibraryComponent('project', { componentId: 'acme/AcmeTag', props: { label: 'Three' } });
    expect(upgraded.packages).toContainEqual(expect.objectContaining({ name: '@acme/ui', version: '1.4.3' }));
  });

  it('refuses unknown components, unknown examples and packages resolving outside the project', async () => {
    const { root, service } = await setup();
    expect((await service.previewLibraryComponent('project', { componentId: 'acme/AcmeMissing' })).diagnostics[0]!.message).toContain('is not a catalogued component');
    expect((await service.previewLibraryComponent('project', { componentId: 'acme/AcmeButton', example: 'Nope' })).diagnostics[0]!.message).toContain('has no example named "Nope"');
    await linkOutsidePackage(root);
    const escaped = await setup({ ...acmeLibraryDocument, host: { ...acmeLibraryDocument.host, plugins: [{ from: 'escape' }] } });
    await linkOutsidePackage(escaped.root);
    const refused = await escaped.service.previewLibraryComponent('project', { componentId: 'acme/AcmeTag', props: { label: 'x' } });
    expect(refused.bundle).toBeNull();
    expect(refused.diagnostics[0]!.message).toContain('escape is not installed in this project');
  });

  it('re-authorizes after the asynchronous package reads', async () => {
    const { service } = await setup();
    const reauthorize = vi.fn(async () => { throw new Error('revoked'); });
    await expect(service.previewLibraryComponent('project', { componentId: 'acme/AcmeTag', props: { label: 'x' } }, reauthorize)).rejects.toThrow('revoked');
    await expect(service.componentLibraries('project', reauthorize)).rejects.toThrow('revoked');
    expect(reauthorize).toHaveBeenCalledTimes(2);
  });
});
