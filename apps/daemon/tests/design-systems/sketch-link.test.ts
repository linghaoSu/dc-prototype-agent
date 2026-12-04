// `od tools design-systems link-sketch` and `lint --extract`: matching Sketch
// symbol families to components.manifest.json components, recording
// provenance, and checking it.

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  applyLinkSketchReport,
  foldPlural,
  linkSketchToManifest,
  normalizeSketchName,
  sketchSymbolFamily,
  type LinkSketchExtract,
} from '../../src/design-systems/sketch-link.js';
import { SKETCH_EXTRACT_SCHEMA as EXTRACTOR_SCHEMA } from '../../src/sketch-extract/index.js';
import { SKETCH_EXTRACT_SCHEMA, formatJsonLike, lintManifestFile, linkSketchFile } from '../../src/tools-design-systems-cli.js';

const SHA = 'c'.repeat(64);

function extract(symbols: Array<[string, string]>, sha256 = SHA): LinkSketchExtract & { schemaVersion: string } {
  return {
    schemaVersion: 'od-sketch-extract/v1',
    generator: { version: '1.1.0' },
    file: { label: 'dce6-20261112', sha256, sizeBytes: 1234 },
    symbols: symbols.map(([id, name]) => ({ id, name })),
  };
}

const EXTRACT = extract([
  ['B2', 'Button / 01_Big / 02_Secondary@1_normal'],
  ['B1', 'Button / 01_Big / 01_Primary@1_normal'],
  ['T1', 'Tab / 01_Line / 01_normal'],
  ['I1', 'Input / 01_Standard'],
  ['K1', 'Key-Value-Editor / 02_w-col-label (H) / 4'],
  ['C1', 'Chart / Line / 01_Base'],
  ['C2', 'Chart / Bar / 01_Base'],
  ['G1', 'Tag / 01_Standard / 09_Forrest Green'],
  ['R1', 'Form Elements / Radio / 01_normal'],
  ['X1', 'Form Elements / Checkboxes / 01_normal'],
  ['D1', 'Dropdown List / 01_Normal / 1'],
]);

function manifest(components: unknown[], extra: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    brandId: 'dce6',
    source: { componentsHtml: 'components.html', tokensCss: 'tokens.css' },
    libs: [{ id: 'core', name: 'dao-style' }],
    components,
    ...extra,
  };
}

describe('sketch-link name helpers', () => {
  it('spells the extraction schema the CLI checks exactly as the extractor writes it', () => {
    // The CLI keeps its own copy so `od --help` loads no sketch module (#26a).
    expect(SKETCH_EXTRACT_SCHEMA).toBe(EXTRACTOR_SCHEMA);
  });

  it('takes the first name segment as the family and normalises it', () => {
    expect(sketchSymbolFamily('Button / 01_Big / x@1_normal')).toBe('Button');
    expect(normalizeSketchName('Key-Value-Editor')).toBe('key-value-editor');
    expect(normalizeSketchName('Action Icon')).toBe('action-icon');
    expect(normalizeSketchName('01_Primary @hover')).toBe('primary');
    expect(foldPlural('tabs')).toBe('tab');
    expect(foldPlural('entries')).toBe('entry');
    expect(foldPlural('checkboxes')).toBe('checkbox');
    expect(foldPlural('class')).toBe('class');
  });
});

describe('linkSketchToManifest', () => {
  it('matches families by name, tag and plural folding, and lists both unmatched sides sorted', () => {
    const report = linkSketchToManifest(manifest([
      { name: 'button', tag: 'dao-button', lib: 'core' },
      { name: 'tabs', tag: 'dao-tabs', lib: 'core' },
      { name: 'kv', tag: 'dao-key-value-editor', lib: 'core' },
      { name: 'drawer', tag: 'dao-drawer', lib: 'core' },
      { name: 'radio', tag: 'dao-radio', lib: 'core' },
      { name: 'checkbox', tag: 'dao-checkbox', lib: 'core' },
    ]), EXTRACT);
    expect(report.matched.map((entry) => [entry.name, entry.matches.map((match) => `${match.family}:${match.method}:${match.confidence}`), entry.proposedSymbolIds])).toEqual([
      ['button', ['Button:name:0.9'], ['B1', 'B2']],
      ['tabs', ['Tab:plural:0.8'], ['T1']],
      ['kv', ['Key-Value-Editor:tag:0.85'], ['K1']],
    ]);
    // Second segments are suggestions, never links.
    expect(report.suggestions).toEqual([
      { index: 4, name: 'radio', family: 'Form Elements / Radio', method: 'name', confidence: 0.8, symbolCount: 1 },
      { index: 5, name: 'checkbox', family: 'Form Elements / Checkboxes', method: 'plural', confidence: 0.7, symbolCount: 1 },
    ]);
    expect(report.unmatchedComponents.map((entry) => entry.name)).toEqual(['drawer', 'radio', 'checkbox']);
    expect(report.unmatchedComponents[0]).toEqual({ index: 3, name: 'drawer', lib: 'core', missingSymbolIds: [], missingFamilies: [] });
    expect(report.unmatchedFamilies.map((entry) => [entry.family, entry.symbolIds])).toEqual([
      ['Chart', ['C1', 'C2']],
      ['Dropdown List', ['D1']],
      ['Form Elements', ['R1', 'X1']],
      ['Input', ['I1']],
      ['Tag', ['G1']],
    ]);
    expect(report.source).toEqual({ kind: 'sketch', label: 'dce6-20261112', sha256: SHA, bytes: 1234, extractorVersion: '1.1.0' });
    expect(report.summary).toMatchObject({ components: 6, componentsMatched: 3, familiesMatched: 3, familiesUnmatched: 5, symbolsMatched: 4, symbolsUnmatched: 7, symbolIdsToAdd: 4 });
    expect(report.changes).toBe(true);
  });

  it('lets a declared family win over name matching, longest prefix first, and keeps recorded ids', () => {
    const report = linkSketchToManifest(manifest([
      { name: 'button', tag: 'dao-button', lib: 'core' },
      { name: 'primary-action', lib: 'core', sketch: { families: ['Button'], symbolIds: ['B1', 'GONE'] } },
      { name: 'select', lib: 'core', sketch: { families: ['Dropdown List', 'Removed Family'], symbolIds: [] } },
      { name: 'form', lib: 'core', sketch: { families: ['Form Elements'], symbolIds: [] } },
      { name: 'radio', lib: 'core', sketch: { families: ['Form Elements/Radio'], symbolIds: [] } },
    ]), EXTRACT);
    const byName = Object.fromEntries(report.matched.map((entry) => [entry.name, entry]));
    expect(byName['primary-action']).toMatchObject({
      recordedSymbolIds: ['B1', 'GONE'],
      missingSymbolIds: ['GONE'],
      matches: [{ family: 'Button', method: 'declared', confidence: 1, symbolIds: ['B1', 'B2'], newSymbolIds: ['B2'] }],
      proposedSymbolIds: ['B1', 'B2', 'GONE'],
      proposedFamilies: ['Button'],
    });
    expect(byName.select).toMatchObject({ missingFamilies: ['Removed Family'], proposedSymbolIds: ['D1'] });
    expect(byName.form!.proposedSymbolIds).toEqual(['X1']);
    expect(byName.radio!.proposedSymbolIds).toEqual(['R1']);
    expect(report.unmatchedComponents.map((entry) => entry.name)).toEqual(['button']);
    expect(report.summary).toMatchObject({ missingRecordedSymbolIds: 1, missingDeclaredFamilies: 1 });
  });

  it('keeps families in sketchIgnoredFamilies out of matching and of the unmatched list', () => {
    const report = linkSketchToManifest(manifest([
      { name: 'chart', lib: 'core' },
      { name: 'select', lib: 'core', sketch: { families: ['Dropdown List'], symbolIds: [] } },
    ], { sketchIgnoredFamilies: [{ family: 'Chart', reason: 'page mock-ups' }, { family: 'Dropdown List', reason: 'clash: the declared family wins' }] }), EXTRACT);
    // `Chart` would match the `chart` component by name; ignoring it keeps it unlinked.
    expect(report.matched.map((entry) => entry.name)).toEqual(['select']);
    expect(report.unmatchedFamilies.map((entry) => entry.family)).not.toContain('Chart');
    expect(report.ignoredFamilies).toEqual([{ family: 'Chart', symbolCount: 2 }]);
    expect(report.summary.symbolsIgnored).toBe(2);
  });

  it('does not hand a symbol recorded on one component to another', () => {
    const report = linkSketchToManifest(manifest([
      { name: 'button', tag: 'dao-button', lib: 'core' },
      { name: 'special', lib: 'core', sketch: { symbolIds: ['B2'] } },
    ]), EXTRACT);
    expect(report.matched.map((entry) => [entry.name, entry.proposedSymbolIds])).toEqual([['button', ['B1']]]);
  });

  it('reports a family that matches two components at the same confidence as ambiguous and links neither', () => {
    const report = linkSketchToManifest(manifest([
      { name: 'button', tag: 'dao-button', lib: 'core' },
      { name: 'button', tag: 'dao-button-extend', lib: 'extend' },
      { name: 'tag', tag: 'dao-tag', lib: 'core' },
    ]), EXTRACT);
    expect(report.ambiguous).toEqual([{
      family: 'Button',
      symbolCount: 2,
      confidence: 0.9,
      method: 'name',
      candidates: [{ index: 0, name: 'button', method: 'name' }, { index: 1, name: 'button', method: 'name' }],
    }]);
    expect(report.matched.map((entry) => entry.name)).toEqual(['tag']);
    const applied = applyLinkSketchReport(manifest([
      { name: 'button', tag: 'dao-button', lib: 'core' },
      { name: 'button', tag: 'dao-button-extend', lib: 'extend' },
      { name: 'tag', tag: 'dao-tag', lib: 'core' },
    ]), report) as { components: Array<{ sketch?: unknown }> };
    expect(applied.components.map((component) => component.sketch)).toEqual([undefined, undefined, { families: ['Tag'], symbolIds: ['G1'] }]);
  });

  it('prefers the more exact match when one component matches by name and another only by plural folding', () => {
    const report = linkSketchToManifest(manifest([
      { name: 'tab', lib: 'core' },
      { name: 'tabs', lib: 'core' },
    ]), EXTRACT);
    expect(report.ambiguous).toEqual([]);
    expect(report.matched.map((entry) => [entry.name, entry.matches[0]!.method])).toEqual([['tab', 'name']]);
  });

  it('never adds or removes components and is stable for the same input', () => {
    const input = manifest([{ name: 'chart', implementation: 'design-only' }, { name: 'input', lib: 'core' }]);
    const a = linkSketchToManifest(input, EXTRACT);
    const b = linkSketchToManifest(structuredClone(input), extract([...EXTRACT.symbols].reverse().map((symbol) => [symbol.id, symbol.name])));
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    const applied = applyLinkSketchReport(input, a) as { components: unknown[] };
    expect(applied.components).toHaveLength(2);
    expect(input.components[0]).toEqual({ name: 'chart', implementation: 'design-only' });
  });
});

describe('od tools design-systems link-sketch / lint --extract', () => {
  const dirs: string[] = [];
  afterEach(async () => { while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true }); });

  async function setup(components: unknown[]) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'od-ds-link-'));
    dirs.push(dir);
    await writeFile(path.join(dir, 'components.manifest.json'), `${JSON.stringify(manifest(components), null, 2)}\n`);
    const extractFile = path.join(dir, 'x.sketch-extract.json');
    await writeFile(extractFile, JSON.stringify(EXTRACT));
    return { dir, extractFile };
  }
  function capture() {
    let stdout = '';
    let stderr = '';
    return { io: { stdout: (t: string) => { stdout += t; }, stderr: (t: string) => { stderr += t; } }, out: () => stdout, err: () => stderr };
  }

  it('is a dry run without --write and leaves the manifest untouched', async () => {
    const { dir, extractFile } = await setup([{ name: 'button', tag: 'dao-button', lib: 'core' }]);
    const before = await readFile(path.join(dir, 'components.manifest.json'), 'utf8');
    const c = capture();
    expect((await linkSketchFile({ ds: dir, extract: extractFile, write: false, json: true }, c.io)).exitCode).toBe(0);
    const body = JSON.parse(c.out());
    expect(body).toMatchObject({ ok: true, write: false, written: false, changes: true, summary: { componentsMatched: 1, symbolIdsToAdd: 2 } });
    expect(await readFile(path.join(dir, 'components.manifest.json'), 'utf8')).toBe(before);
  });

  it('records source.sketch and symbolIds with --write, and a second --write changes nothing', async () => {
    const { dir, extractFile } = await setup([{ name: 'button', tag: 'dao-button', lib: 'core' }, { name: 'drawer', lib: 'core' }]);
    const file = path.join(dir, 'components.manifest.json');
    const first = capture();
    await linkSketchFile({ ds: dir, extract: extractFile, write: true, json: true }, first.io);
    expect(JSON.parse(first.out())).toMatchObject({ written: true });
    const written = await readFile(file, 'utf8');
    const parsed = JSON.parse(written);
    expect(parsed.source).toEqual({
      componentsHtml: 'components.html',
      tokensCss: 'tokens.css',
      sketch: { kind: 'sketch', label: 'dce6-20261112', sha256: SHA, bytes: 1234, extractorVersion: '1.1.0' },
    });
    expect(parsed.components).toEqual([
      { name: 'button', tag: 'dao-button', lib: 'core', sketch: { families: ['Button'], symbolIds: ['B1', 'B2'] } },
      { name: 'drawer', lib: 'core' },
    ]);
    expect(written).not.toMatch(/\/tmp|od-ds-link-/u);

    const second = capture();
    await linkSketchFile({ ds: dir, extract: extractFile, write: true, json: true }, second.io);
    expect(JSON.parse(second.out())).toMatchObject({ written: false, changes: false, summary: { symbolIdsToAdd: 0 } });
    expect(await readFile(file, 'utf8')).toBe(written);

    const lint = capture();
    expect((await lintManifestFile(dir, true, lint.io, extractFile)).exitCode).toBe(0);
    expect(JSON.parse(lint.out())).toMatchObject({ warnings: 0, provenance: { linkedToSketch: 1, symbolIds: 2, missingSymbolIds: 0, sketchSource: { label: 'dce6-20261112' } } });
  });

  it('lint --extract warns on recorded ids the extraction lacks and on a different file', async () => {
    const { dir } = await setup([{ name: 'button', tag: 'dao-button', lib: 'core', sketch: { symbolIds: ['B1', 'GONE'] } }]);
    const other = path.join(dir, 'other.json');
    await writeFile(other, JSON.stringify(extract([['B1', 'Button / x']], 'd'.repeat(64))));
    const file = path.join(dir, 'components.manifest.json');
    const m = JSON.parse(await readFile(file, 'utf8'));
    m.source.sketch = { kind: 'sketch', label: 'old', sha256: SHA, bytes: 1, extractorVersion: '1.1.0' };
    await writeFile(file, JSON.stringify(m));
    const c = capture();
    expect((await lintManifestFile(dir, true, c.io, other)).exitCode).toBe(0);
    expect(JSON.parse(c.out()).findings.map((finding: { code: string }) => finding.code)).toEqual(['sketch-source-mismatch', 'component-symbol-missing']);
  });

  it('refuses a file that is not an extraction', async () => {
    const { dir } = await setup([]);
    const bogus = path.join(dir, 'bogus.json');
    await writeFile(bogus, '{"schemaVersion":"nope"}');
    const c = capture();
    expect((await linkSketchFile({ ds: dir, extract: bogus, write: true, json: true }, c.io)).exitCode).toBe(1);
    expect(JSON.parse(c.out()).error.message).toMatch(/not an od-sketch-extract\/v1 extraction/u);
  });
});

describe('sketch-link: non-ASCII names and plural folding', () => {
  it('normalises CJK and full-width names instead of dropping them', () => {
    expect(normalizeSketchName('按钮')).toBe('按钮');
    expect(normalizeSketchName('01_按钮 @悬停')).toBe('按钮');
    expect(normalizeSketchName('数据 表格')).toBe('数据-表格');
    expect(normalizeSketchName('Ｂｕｔｔｏｎ')).toBe('button');
    expect(normalizeSketchName('※ / ——')).toBe('');
  });

  it('matches Chinese component names to Chinese symbol families, and an empty key to nothing', () => {
    const report = linkSketchToManifest(manifest([
      { name: 'button', displayName: '按钮', lib: 'core' },
      { name: 'empty-name', displayName: '※', lib: 'core' },
      { name: '表格', lib: 'core' },
    ]), extract([
      ['Z1', '按钮 / 01_主要 @默认'],
      ['Z2', '表格 / 基础'],
      ['Z3', '— / 分隔'],
      ['Z4', '※ / 符号'],
    ]));
    expect(report.matched.map((entry) => [entry.name, entry.matches.map((match) => `${match.family}:${match.method}`), entry.proposedSymbolIds])).toEqual([
      ['button', ['按钮:display-name'], ['Z1']],
      ['表格', ['表格:name'], ['Z2']],
    ]);
    expect(report.unmatchedFamilies.map((entry) => entry.family)).toEqual(['—', '※']);
    expect(report.unmatchedComponents.map((entry) => entry.name)).toEqual(['empty-name']);
  });

  it('folds plurals without over-folding us / is / ws / ss endings', () => {
    expect(foldPlural('tabs')).toBe('tab');
    expect(foldPlural('entries')).toBe('entry');
    expect(foldPlural('boxes')).toBe('box');
    expect(foldPlural('status')).toBe('status');
    expect(foldPlural('news')).toBe('news');
    expect(foldPlural('analysis')).toBe('analysis');
    expect(foldPlural('class')).toBe('class');
    expect(foldPlural('按钮')).toBe('按钮');
    const report = linkSketchToManifest(manifest([{ name: 'statu', lib: 'core' }, { name: 'new', lib: 'core' }]), extract([['S1', 'Status / x'], ['N1', 'News / y']]));
    expect(report.matched).toEqual([]);
  });
});

describe('link-sketch --write: file handling and hand-written fields', () => {
  const dirs: string[] = [];
  afterEach(async () => { while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true }); });
  const silent = { stdout: () => {}, stderr: () => {} };

  async function write(manifestText: string) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'od-ds-link-write-'));
    dirs.push(dir);
    const file = path.join(dir, 'components.manifest.json');
    await writeFile(file, manifestText);
    const extractFile = path.join(dir, 'x.sketch-extract.json');
    await writeFile(extractFile, JSON.stringify(EXTRACT));
    await linkSketchFile({ ds: dir, extract: extractFile, write: true, json: true }, silent);
    return { dir, file, text: await readFile(file, 'utf8') };
  }

  it('keeps CRLF line endings, tab indentation and a missing trailing newline', async () => {
    const original = JSON.stringify(manifest([{ name: 'button', lib: 'core' }]), null, '\t').replace(/\n/gu, '\r\n');
    const { text } = await write(original);
    expect(text).toContain('\r\n\t"');
    expect(text.replace(/\r\n/gu, '')).not.toContain('\n');
    expect(text.endsWith('}')).toBe(true);
    expect(JSON.parse(text).components[0].sketch.symbolIds).toEqual(['B1', 'B2']);
  });

  it('replaces the file through a rename and leaves no temp file behind', async () => {
    const { dir } = await write(`${JSON.stringify(manifest([{ name: 'button', lib: 'core' }]), null, 2)}\n`);
    const { readdir } = await import('node:fs/promises');
    expect((await readdir(dir)).sort()).toEqual(['components.manifest.json', 'x.sketch-extract.json']);
  });

  it('formats like the original: LF + trailing newline by default', () => {
    expect(formatJsonLike({ a: 1 }, '{\n    "a": 0\n}\n')).toBe('{\n    "a": 1\n}\n');
    expect(formatJsonLike({ a: 1 }, '{\r\n  "a": 0\r\n}')).toBe('{\r\n  "a": 1\r\n}');
  });

  it('does not invent a source object, and keeps hand-written family spelling', async () => {
    const { source: _omit, ...withoutSource } = manifest([
      { name: 'button', lib: 'core', sketch: { families: ['Form Elements/Radio ', 'Button'], symbolIds: ['B1'] } },
      { name: 'tag', lib: 'core' },
    ]);
    void _omit;
    const { text } = await write(JSON.stringify(withoutSource, null, 2));
    const parsed = JSON.parse(text);
    expect(parsed.source).toBeUndefined();
    expect(parsed.components[0].sketch).toEqual({ families: ['Form Elements/Radio ', 'Button'], symbolIds: ['B1', 'B2', 'R1'] });
    expect(parsed.components[1].sketch).toEqual({ families: ['Tag'], symbolIds: ['G1'] });
  });
});

