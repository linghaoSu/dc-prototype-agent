// Provenance layer of components.manifest.json: source.sketch,
// components[].sketch.symbolIds and components[].implementation.

import { describe, expect, it } from 'vitest';

import { lintComponentsManifest } from '../src/design-systems/components-manifest-lint.js';

const SHA = 'a'.repeat(64);

function manifest(extra: Record<string, unknown> = {}, components: unknown[] = []) {
  return {
    schemaVersion: 1,
    brandId: 'dce6',
    source: { componentsHtml: 'components.html' },
    libs: [{ id: 'core', name: 'dao-style', exports: ['dao-button', 'DaoInput'] }],
    components,
    ...extra,
  };
}

const codes = (report: ReturnType<typeof lintComponentsManifest>) => report.findings.map((finding) => `${finding.severity}:${finding.code}@${finding.path}`);

describe('components manifest provenance lint', () => {
  it('keeps a manifest without provenance fields valid and silent', () => {
    const report = lintComponentsManifest(manifest({}, [{ name: 'button', tag: 'dao-button', lib: 'core' }]));
    expect(report.ok).toBe(true);
    expect(report.findings).toEqual([]);
    expect(report.provenance).toEqual({
      sketchSource: null,
      components: 1,
      linkedToSketch: 0,
      symbolIds: 0,
      implementation: { daoStyle: 0, designOnly: 0, unset: 1 },
    });
  });

  it('accepts a full source.sketch block and counts linked components', () => {
    const report = lintComponentsManifest(manifest(
      { source: { componentsHtml: 'components.html', sketch: { kind: 'sketch', label: 'dce6-20261112', sha256: SHA, bytes: 1, extractorVersion: '1.1.0', extractedAt: '2026-11-12T08:00:00Z' } } },
      [
        { name: 'button', tag: 'dao-button', lib: 'core', implementation: 'dao-style', sketch: { symbolIds: ['S1', 'S2'] } },
        { name: 'input', tag: 'dao-input', export: 'DaoInput', lib: 'core', implementation: 'dao-style' },
        { name: 'chart', implementation: 'design-only', sketch: { symbolIds: ['S3'] } },
      ],
    ));
    expect(codes(report)).toEqual([]);
    expect(report.provenance).toMatchObject({
      sketchSource: { label: 'dce6-20261112', sha256: SHA },
      linkedToSketch: 2,
      symbolIds: 3,
      implementation: { daoStyle: 2, designOnly: 1, unset: 0 },
    });
  });

  it('warns when source.sha256 is not 64 lowercase hex, and on paths and bad fields', () => {
    const report = lintComponentsManifest(manifest({
      source: { componentsHtml: 'components.html', sketch: { kind: 'figma', label: 'a/b.sketch', sha256: 'ABC', bytes: -1, extractorVersion: '', extractedAt: 'yesterday', filePath: '/x' } },
    }, [{ name: 'button', tag: 'dao-button', lib: 'core' }]));
    expect(report.ok).toBe(true);
    expect(codes(report)).toEqual([
      'warning:sketch-source-invalid@source.sketch.kind',
      'warning:sketch-source-invalid@source.sketch.label',
      'warning:sketch-source-sha256-invalid@source.sketch.sha256',
      'warning:sketch-source-invalid@source.sketch.bytes',
      'warning:sketch-source-invalid@source.sketch.extractorVersion',
      'warning:sketch-source-invalid@source.sketch.extractedAt',
      'warning:sketch-source-invalid@source.sketch.filePath',
    ]);
  });

  it('warns on a symbol id linked to two components or listed twice', () => {
    const report = lintComponentsManifest(manifest({}, [
      { name: 'button', tag: 'dao-button', lib: 'core', sketch: { symbolIds: ['S1', 'S1'] } },
      { name: 'input', tag: 'dao-input', lib: 'core', sketch: { symbolIds: ['S2', 'S1'] } },
      { name: 'bad', lib: 'core', sketch: { symbolIds: 'S9' } },
    ]));
    expect(codes(report)).toEqual([
      'warning:component-symbol-duplicate@components[0].sketch.symbolIds[1]',
      'warning:component-symbol-duplicate@components[1].sketch.symbolIds[1]',
      'warning:component-sketch-invalid@components[2].sketch',
    ]);
  });

  it('warns on a family declared by two components and on a family the extraction lacks', () => {
    const report = lintComponentsManifest(manifest({}, [
      { name: 'button', tag: 'dao-button', lib: 'core', sketch: { families: ['Button'], symbolIds: [] } },
      { name: 'input', tag: 'dao-input', lib: 'core', sketch: { families: ['Button ', 'Form Elements/Radio', 'Gone'], symbolIds: [] } },
      { name: 'bad', lib: 'core', sketch: { families: [3], symbolIds: [] } },
    ]), { sketchExtract: { symbolIds: [], symbolNames: ['Button / 01_Big / x', 'Form Elements / Radio / 01'] } });
    expect(codes(report)).toEqual([
      'warning:component-sketch-family-duplicate@components[1].sketch.families[0]',
      'warning:component-sketch-family-missing@components[1].sketch.families[2]',
      'warning:component-sketch-invalid@components[2].sketch',
    ]);
  });

  it('checks recorded ids and the file hash against a supplied extraction', () => {
    const report = lintComponentsManifest(manifest(
      { source: { componentsHtml: 'components.html', sketch: { kind: 'sketch', label: 'old', sha256: SHA, bytes: 1, extractorVersion: '1.1.0' } } },
      [{ name: 'button', tag: 'dao-button', lib: 'core', sketch: { symbolIds: ['S1', 'GONE'] } }],
    ), { sketchExtract: { sha256: 'b'.repeat(64), symbolIds: ['S1', 'S2'] } });
    expect(codes(report)).toEqual([
      'warning:sketch-source-mismatch@source.sketch.sha256',
      'warning:component-symbol-missing@components[0].sketch.symbolIds[1]',
    ]);
    expect(report.provenance.missingSymbolIds).toBe(1);
  });

  it('requires dao-style to resolve to a declared lib export', () => {
    const report = lintComponentsManifest(manifest({}, [
      { name: 'a', tag: 'dao-a', implementation: 'dao-style' },
      { name: 'b', tag: 'dao-b', lib: 'nope', implementation: 'dao-style' },
      { name: 'c', lib: 'core', implementation: 'dao-style' },
      { name: 'd', tag: 'dao-d', lib: 'core', implementation: 'dao-style' },
      { name: 'e', tag: 'dao-button', lib: 'core', implementation: 'dao-style' },
      { name: 'f', implementation: 'code' },
      { name: 'g', implementation: 'design-only' },
    ]));
    expect(codes(report)).toEqual([
      'warning:component-implementation-unresolved@components[0].implementation',
      'warning:component-lib-unset@components[0].lib',
      'warning:component-implementation-unresolved@components[1].implementation',
      'error:component-lib-missing@components[1].lib',
      'warning:component-implementation-unresolved@components[2].implementation',
      'warning:component-implementation-unresolved@components[3].implementation',
      'warning:component-implementation-invalid@components[5].implementation',
      'warning:component-lib-unset@components[5].lib',
    ]);
    // design-only needs no lib and raises no component-lib-unset.
    expect(report.provenance.implementation).toEqual({ daoStyle: 5, designOnly: 1, unset: 1 });
  });

  it('accepts dao-style against a lib without exports[] when tag is set, and warns on malformed exports', () => {
    const report = lintComponentsManifest({
      ...manifest({}, [{ name: 'a', tag: 'dao-a', lib: 'x', implementation: 'dao-style' }]),
      libs: [{ id: 'x', name: 'X', exports: [1] }],
    });
    expect(codes(report)).toEqual(['warning:lib-exports-invalid@libs[0].exports']);
  });

  it('turns the four provenance problems into errors under strict, and keeps design-only valid', () => {
    const input = manifest(
      { source: { componentsHtml: 'components.html', sketch: { kind: 'sketch', label: 'x', sha256: 'NOT-HEX', bytes: 1, extractorVersion: '1.1.0' } } },
      [
        { name: 'button', tag: 'dao-button', lib: 'core', implementation: 'dao-style', sketch: { symbolIds: ['S1', 'GONE'] } },
        { name: 'input', tag: 'dao-nope', lib: 'core', implementation: 'dao-style', sketch: { symbolIds: ['S1'] } },
        { name: 'chart', implementation: 'design-only', sketch: { symbolIds: ['S2'] } },
      ],
    );
    const extract = { sketchExtract: { symbolIds: ['S1', 'S2'] } };
    const loose = lintComponentsManifest(input, extract);
    expect(loose.ok).toBe(true);
    expect(loose.errors).toBe(0);

    const strict = lintComponentsManifest(input, { ...extract, strict: true });
    expect(strict.ok).toBe(false);
    expect(codes(strict)).toEqual([
      'error:sketch-source-sha256-invalid@source.sketch.sha256',
      'error:component-symbol-missing@components[0].sketch.symbolIds[1]',
      'error:component-symbol-duplicate@components[1].sketch.symbolIds[0]',
      'error:component-implementation-unresolved@components[1].implementation',
    ]);
    expect(strict.provenance.implementation.designOnly).toBe(1);
  });

  it('passes a clean provenance layer under strict', () => {
    const report = lintComponentsManifest(manifest({}, [
      { name: 'button', tag: 'dao-button', lib: 'core', implementation: 'dao-style', sketch: { symbolIds: ['S1'] } },
      { name: 'chart', implementation: 'design-only' },
    ]), { strict: true, sketchExtract: { symbolIds: ['S1'] } });
    expect(report.ok).toBe(true);
    expect(report.findings).toEqual([]);
  });

  it('checks sketchIgnoredFamilies: shape, duplicates, a clash with a declared family, and staleness', () => {
    const report = lintComponentsManifest(manifest(
      { sketchIgnoredFamilies: [
        { family: 'Spec', reason: 'redline annotations' },
        { family: 'Spec ', reason: 'again' },
        { family: 'Button', reason: 'clash' },
        { family: 'Gone', reason: 'removed from Sketch' },
        { family: 'Login' },
      ] },
      [{ name: 'button', tag: 'dao-button', lib: 'core', sketch: { symbolIds: [], families: ['Button'] } }],
    ), { sketchExtract: { symbolIds: [], symbolNames: ['Spec / Redline / 1', 'Button / 01'] } });
    expect(codes(report).filter((code) => code.includes('sketch-ignored'))).toEqual([
      'warning:sketch-ignored-family-invalid@sketchIgnoredFamilies[1].family',
      'warning:sketch-ignored-family-conflict@sketchIgnoredFamilies[2].family',
      'warning:sketch-ignored-family-missing@sketchIgnoredFamilies[3].family',
      'warning:sketch-ignored-family-invalid@sketchIgnoredFamilies[4]',
    ]);
    expect(report.ok).toBe(true);
    expect(lintComponentsManifest(manifest({ sketchIgnoredFamilies: 'Spec' })).findings.map((f) => f.code).filter((code) => code.startsWith('sketch-ignored'))).toEqual(['sketch-ignored-family-invalid']);
  });
});
