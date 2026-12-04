import { describe, expect, it } from 'vitest';

import { buildDesignComponentCatalog, designComponentLibGitLab, designComponentLibLlmsUrl, normalizeComponentManifestLib } from '../src/design-systems/component-catalog.js';
import { isComponentManifestGitLabReference, lintComponentsManifest } from '../src/design-systems/components-manifest-lint.js';
import type { ComponentsManifest } from '../src/design-systems/components-manifest.js';

const base = {
  schemaVersion: 'od-components-manifest/v1', brandId: 'dce6-cloud-console', source: { componentsHtml: 'components.html' },
  fixture: { styleBlockCount: 0, selectorCount: 0, classCount: 0, elementCount: 0 },
  tokens: { declared: [], referenced: [], unusedDeclared: [], undeclaredReferenced: [] },
  selectors: [], classes: [], elements: [], groups: [], literals: { colorExpressions: 0, pixelValues: 0, hardcodedFontFamilies: 0 },
} as unknown as ComponentsManifest;

describe('lintComponentsManifest — the owner-maintained libs[] layer', () => {
  it('passes a manifest whose components all point at declared libs', () => {
    const report = lintComponentsManifest({
      ...base,
      libs: [
        { id: 'core', name: 'dao-style', gitlab: 'example-org/dao-style', docs: 'http://192.0.2.100:30000' },
        { id: 'extend', name: 'dao-style-extend', gitlab: 'https://gitlab.example.test/example-org/dao-style-extend', docs: null },
      ],
      components: [{ name: 'button', lib: 'core' }, { name: 'tree', lib: 'extend' }],
    });
    expect(report).toMatchObject({ ok: true, errors: 0, warnings: 0, libs: ['core', 'extend'] });
  });

  it('reports a component that points at a lib the manifest does not declare', () => {
    const report = lintComponentsManifest({ ...base, libs: [{ id: 'core', name: 'dao-style' }], components: [{ name: 'card', lib: 'biz' }, { name: 'button', lib: 'core' }] });
    expect(report.ok).toBe(false);
    expect(report.findings).toEqual([expect.objectContaining({ severity: 'error', code: 'component-lib-missing', path: 'components[0].lib' })]);
  });

  it('reports bad lib entries: missing or duplicate id, bad URLs, missing name, unused lib, unset component lib', () => {
    const report = lintComponentsManifest({
      ...base,
      libs: [
        { id: 'core', name: 'dao-style', gitlab: 'not a repo', docs: 'ftp://x' },
        { id: 'core', displayName: 'again' },
        { id: 'biz' },
        { name: 'no id' },
        { id: 'bad id!', name: 'x' },
      ],
      components: [{ name: 'button', lib: 'core' }, { name: 'loose' }],
    });
    const codes = report.findings.map((finding) => `${finding.severity}:${finding.code}@${finding.path}`);
    expect(codes).toEqual(expect.arrayContaining([
      'error:lib-gitlab-invalid@libs[0].gitlab',
      'error:lib-docs-invalid@libs[0].docs',
      'error:lib-id-duplicate@libs[1].id',
      'warning:lib-name-missing@libs[2].name',
      'error:lib-id-missing@libs[3].id',
      'error:lib-id-invalid@libs[4].id',
      'warning:component-lib-unset@components[1].lib',
      'warning:lib-unused@libs[2]',
    ]));
    expect(report.ok).toBe(false);
  });

  it('points lib-unused at the entry as written, even after an invalid entry', () => {
    const report = lintComponentsManifest({ ...base, libs: [{ id: 'bad id!' }, { id: 'core', name: 'dao-style' }, { id: 'extra', name: 'x' }], components: [{ name: 'button', lib: 'core' }] });
    expect(report.findings.find((finding) => finding.code === 'lib-unused')).toMatchObject({ path: 'libs[2]', message: expect.stringContaining('"extra"') });
  });

  it('accepts a manifest without the hand-refined layer and rejects a non-object', () => {
    expect(lintComponentsManifest(base)).toMatchObject({ ok: true, libs: [] });
    expect(lintComponentsManifest('nope').findings[0]).toMatchObject({ code: 'manifest-invalid' });
    expect(lintComponentsManifest({ ...base, libs: 'core' }).findings[0]).toMatchObject({ code: 'manifest-invalid', path: 'libs' });
  });

  it('accepts an http(s) llms.txt URL and reports anything else as lib-llms-invalid', () => {
    const ok = lintComponentsManifest({
      ...base,
      libs: [
        { id: 'core', name: 'dao-style', docs: 'http://192.0.2.100:30000', llms: 'http://192.0.2.100:30000/llms.txt' },
        { id: 'extend', name: 'dao-style-extend', llms: null },
      ],
      components: [{ name: 'button', lib: 'core' }, { name: 'tree', lib: 'extend' }],
    });
    expect(ok).toMatchObject({ ok: true, errors: 0 });
    const bad = lintComponentsManifest({
      ...base,
      libs: [{ id: 'core', name: 'dao-style', llms: 'llms.txt' }, { id: 'extend', name: 'x', llms: 42 }],
      components: [{ name: 'button', lib: 'core' }, { name: 'tree', lib: 'extend' }],
    });
    expect(bad.ok).toBe(false);
    expect(bad.findings.map((finding) => `${finding.severity}:${finding.code}@${finding.path}`)).toEqual([
      'error:lib-llms-invalid@libs[0].llms',
      'error:lib-llms-invalid@libs[1].llms',
    ]);
  });

  it('recognizes GitLab references the daemon can resolve', () => {
    expect(isComponentManifestGitLabReference('example-org/dao-style')).toBe(true);
    expect(isComponentManifestGitLabReference('group/project.git')).toBe(true);
    expect(isComponentManifestGitLabReference('https://gitlab.example.test/example-org/dao-style')).toBe(true);
    expect(isComponentManifestGitLabReference('dao-style')).toBe(false);
    expect(isComponentManifestGitLabReference('not a repo')).toBe(false);
  });
});

describe('catalog reads the owner spelling and the earlier one', () => {
  it('name/docs win over displayName/docsUrl, the repo reference is exposed, duplicates collapse', () => {
    const catalog = buildDesignComponentCatalog({
      ...base,
      libs: [
        { id: 'core', name: 'dao-style', displayName: 'old', gitlab: 'example-org/dao-style', docs: 'http://192.0.2.100:30000', docsUrl: 'http://old' },
        { id: 'extend', displayName: 'dao-style-extend', docsUrl: 'http://192.0.2.100:30001' },
        { id: 'core', name: 'dup' },
      ],
      components: [{ name: 'button', lib: 'core' }],
    });
    expect(catalog.libs).toEqual([
      { id: 'core', displayName: 'dao-style', gitlab: 'example-org/dao-style', docsUrl: 'http://192.0.2.100:30000' },
      { id: 'extend', displayName: 'dao-style-extend', docsUrl: 'http://192.0.2.100:30001' },
    ]);
    expect(designComponentLibGitLab(catalog, 'core')).toBe('example-org/dao-style');
    expect(designComponentLibGitLab(catalog, 'extend')).toBeUndefined();
  });
});

describe('llms.txt on a lib', () => {
  it('normalizes llms to a trimmed llmsUrl and drops it when empty', () => {
    expect(normalizeComponentManifestLib({ id: 'core', name: 'dao-style', llms: '  http://192.0.2.100:30000/llms.txt  ' }))
      .toEqual({ id: 'core', displayName: 'dao-style', llmsUrl: 'http://192.0.2.100:30000/llms.txt' });
    expect(normalizeComponentManifestLib({ id: 'core', llms: '   ' })).toEqual({ id: 'core', displayName: 'core' });
    expect(normalizeComponentManifestLib({ id: 'core', llms: null })).toEqual({ id: 'core', displayName: 'core' });
  });

  it('drops docs and llms values that are not http(s) URLs, so no link is ever built from them', () => {
    expect(normalizeComponentManifestLib({ id: 'core', llms: 'javascript:alert(1)', docs: 'javascript:alert(2)' })).toEqual({ id: 'core', displayName: 'core' });
    expect(normalizeComponentManifestLib({ id: 'core', docsUrl: ' JAVASCRIPT:alert(1) ', llms: 'llms.txt' })).toEqual({ id: 'core', displayName: 'core' });
    expect(normalizeComponentManifestLib({ id: 'core', docs: 'ftp://x', docsUrl: 'http://old' })).toEqual({ id: 'core', displayName: 'core' });
    expect(normalizeComponentManifestLib({ id: 'core', docs: 'https://docs', llms: 'https://docs/llms.txt' }))
      .toEqual({ id: 'core', displayName: 'core', docsUrl: 'https://docs', llmsUrl: 'https://docs/llms.txt' });
  });

  it('carries llms for every lib of the real three-lib manifest shape', () => {
    const libs = [
      { id: 'core', name: 'dao-style', gitlab: 'example-org/dao-style', docs: 'http://192.0.2.100:30000', llms: 'http://192.0.2.100:30000/llms.txt' },
      { id: 'extend', name: 'dao-style-extend', gitlab: 'example-org/dao-style-extend', docs: 'http://192.0.2.100:30001', llms: 'http://192.0.2.100:30001/llms.txt' },
      { id: 'biz', name: 'dao-style-biz', gitlab: 'example-org/dao-style-biz', docs: 'http://192.0.2.100:30003', llms: 'http://192.0.2.100:30003/llms.txt' },
    ];
    const components = [{ name: 'button', lib: 'core' }, { name: 'tree', lib: 'extend' }, { name: 'quota', lib: 'biz' }];
    expect(lintComponentsManifest({ ...base, libs, components })).toMatchObject({ ok: true, errors: 0, warnings: 0, libs: ['core', 'extend', 'biz'] });
    const catalog = buildDesignComponentCatalog({ ...base, libs, components });
    expect(catalog.libs.map((lib) => lib.llmsUrl)).toEqual(libs.map((lib) => lib.llms));
    expect(designComponentLibLlmsUrl(catalog, 'biz')).toBe('http://192.0.2.100:30003/llms.txt');
    expect(designComponentLibLlmsUrl(catalog, 'nope')).toBeUndefined();
  });
});
