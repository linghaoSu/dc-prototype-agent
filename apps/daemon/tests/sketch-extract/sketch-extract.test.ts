import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import JSZip from 'jszip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  SKETCH_EXTRACT_VERSION,
  SketchExtractError,
  assertSketchExtract,
  diffSketchExtracts,
  digestSketchExtract,
  extractSketch,
  extractSketchFile,
  formatSketchDiffText,
  matchesSymbolFamily,
  stableStringify,
  type SketchExtract,
} from '../../src/sketch-extract/index.js';
import { resolveExtractOutPath, runSketchToolCli } from '../../src/tools-sketch-cli.js';
import { BASE, PAGE_ID, buildSketch, rawSymbol, type FixtureSpec } from './fixtures.js';

async function extract(spec: FixtureSpec, label = 'design'): Promise<SketchExtract> {
  return extractSketch(await buildSketch(spec), { label });
}

/** Everything but the archive's own bytes (hash, size). */
function content(extract: SketchExtract): string {
  return stableStringify({ ...extract, file: { ...extract.file, sha256: '', sizeBytes: 0 } });
}

describe('extractSketch determinism', () => {
  it('produces byte-identical output for the same file', async () => {
    const bytes = await buildSketch(BASE);
    const first = stableStringify(await extractSketch(bytes, { label: 'design' }));
    const second = stableStringify(await extractSketch(bytes, { label: 'design' }));
    expect(second).toBe(first);
  });

  it('does not depend on JSON key order, symbol order within a page, zip entry order or compression', async () => {
    const reference = content(await extract(BASE));
    for (const seed of [1, 2, 3, 42]) expect(content(await extract({ ...BASE, shuffleSeed: seed }))).toBe(reference);
    expect(content(await extract({ ...BASE, reverseEntries: true }))).toBe(reference);
    // JSZip writes stored (uncompressed) entries for STORE: the reader takes both paths.
    expect(content(await extract({ ...BASE, compression: 'STORE' }))).toBe(reference);
  });

  it('pins its output to the extractor version (golden)', async () => {
    // If this fails, the extraction changed for the same input: bump
    // SKETCH_EXTRACT_VERSION in types.ts, then update both values here.
    const digest = createHash('sha256').update(content(await extract(BASE))).digest('hex');
    expect({ version: SKETCH_EXTRACT_VERSION, digest }).toEqual({
      version: '1.1.0',
      digest: '7db447fc9a0700c15b894d0a1636aacebebb53b7f142bc2be4babf54b0880a01',
    });
  });

  it('records no paths or timestamps', async () => {
    const json = stableStringify(await extract(BASE));
    expect(json).not.toContain('saveHistory');
    expect(json).not.toContain('sketch.123');
  });
});

describe('extractSketchFile', () => {
  it('reads a file by path without recording the path, matching the in-memory result', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'od-sketch-path-'));
    try {
      const bytes = await buildSketch(BASE);
      const file = path.join(dir, 'nested', 'design.sketch');
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, bytes);
      const fromFile = await extractSketchFile(file, { label: 'dce6-20261112' });
      const fromBytes = await extractSketch(bytes, { label: 'dce6-20261112' });
      expect(stableStringify(fromFile)).toBe(stableStringify(fromBytes));
      expect(fromFile.file).toMatchObject({ label: 'dce6-20261112', sizeBytes: bytes.byteLength });
      expect(fromFile.file.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
      expect(stableStringify(fromFile)).not.toContain(dir);
      expect(stableStringify(fromFile)).not.toContain('design.sketch');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects a label that carries a path', async () => {
    const bytes = await buildSketch(BASE);
    for (const label of ['/mnt/store/dce6', 'a/b', 'a\\b', '', '..']) {
      await expect(extractSketch(bytes, { label })).rejects.toMatchObject({ code: 'invalid-label' });
    }
  });
});

describe('extractSketch content', () => {
  it('records the file hash, sketch version and extractor version', async () => {
    const bytes = await buildSketch(BASE);
    const result = await extractSketch(bytes, { label: 'design' });
    expect(result.file.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(result.file).toMatchObject({ label: 'design', sketchVersion: 196, compatibilityVersion: 99, appVersion: '2026.3.1', documentId: 'DOC-0001' });
    expect(result.schemaVersion).toBe('od-sketch-extract/v1');
    expect(result.generator).toEqual({ name: 'od-sketch-extract', version: SKETCH_EXTRACT_VERSION });
    expect(result.warnings).toEqual([]);
  });

  it('keys symbols by symbolID with frame, style, layers, overrides and nested ids', async () => {
    const result = await extract(BASE);
    expect(result.symbols.map((s) => s.id)).toEqual(['SYM-BUTTON', 'SYM-ICON']);
    const button = result.symbols[0]!;
    expect(button).toMatchObject({
      objectId: 'SYM-BUTTON-master',
      name: 'Button / Primary',
      page: PAGE_ID,
      frame: { w: 80, h: 32 },
      layout: { direction: 'horizontal', gap: 8 },
      padding: { top: 0, right: 12, bottom: 0, left: 12 },
      childSymbolIds: ['SYM-ICON'],
      overrideProperties: [{ name: 'SYM-BUTTON-label_stringValue', canOverride: true }],
    });
    const [bg, label, icon] = button.layers;
    expect(bg).toMatchObject({ class: 'rectangle', radius: [4], style: { fills: [{ color: '#216bdb', swatchId: 'SW-BLUE' }] } });
    expect(label).toMatchObject({ class: 'text', text: 'OK', frame: { x: 12 }, style: { text: { font: 'PingFangSC-Regular', size: 14, lineHeight: 22 } } });
    expect(icon).toMatchObject({ class: 'symbolInstance', symbolId: 'SYM-ICON', overrides: [{ name: 'X_stringValue', value: 'hi' }] });
  });

  it('collects shared styles and swatches, keeping defined values apart from values layers use', async () => {
    const result = await extract(BASE);
    expect(result.layerStyles).toEqual([
      { id: 'LS-PRIMARY', name: 'PrimaryBlue', style: { fills: [{ color: '#216bdb' }], shadows: [{ x: 0, y: 2, blur: 4, spread: 0, color: '#00000026' }] } },
    ]);
    expect(result.textStyles[0]).toMatchObject({ id: 'TS-BODY', style: { text: { font: 'PingFangSC-Regular', size: 14, lineHeight: 22, color: '#666666', align: 'left' } } });
    expect(result.swatches).toEqual([{ id: 'SW-BLUE', name: 'Blue 06', color: '#216bdb' }]);

    const used = result.tokens.usedByLayers;
    expect(used.colors.map((t) => t.value)).toEqual(['#000000', '#216bdb', '#666666']);
    expect(used.typography.map((t) => t.key)).toEqual(['PingFangSC-Regular/14/22/0']);
    expect(used.radii).toEqual([{ value: 4, count: 2 }]);
    expect(used.spacing.map((t) => t.value)).toEqual([8, 12]);
    // Only the shared styles carry a shadow: no layer uses one.
    expect(used.shadows).toEqual([]);

    const defined = result.tokens.defined;
    expect(defined.colors.map((t) => t.value)).toEqual(['#00000026', '#216bdb', '#666666']);
    expect(defined.shadows.map((t) => t.value)).toEqual(['0 2 4 0 #00000026']);
    expect(defined.spacing).toEqual([]);
  });

  it('drops excluded symbol families on a / boundary, with or without spaces', async () => {
    const spec: FixtureSpec = {
      ...BASE,
      symbols: [
        ...BASE.symbols!,
        { symbolID: 'SYM-ICONOGRAPHY', name: 'Iconography / sheet', fill: { red: 1, green: 1, blue: 1 } },
        { symbolID: 'SYM-ICON-ROOT', name: 'Icon', fill: { red: 1, green: 1, blue: 1 } },
      ],
    };
    const bytes = await buildSketch(spec);
    for (const prefix of ['Icon', 'Icon/', 'Icon /']) {
      const result = await extractSketch(bytes, { label: 'd', excludeSymbolPrefixes: [prefix] });
      expect(result.symbols.map((s) => s.id)).toEqual(['SYM-BUTTON', 'SYM-ICONOGRAPHY']);
      expect(result.filters.excludedSymbolCount).toBe(2);
    }
    expect(matchesSymbolFamily('Icon / 00_Action / add', 'Icon / 00_Action')).toBe(true);
    expect(matchesSymbolFamily('Icon / 00_Actions / add', 'Icon/00_Action')).toBe(false);
    expect(matchesSymbolFamily('Anything', '')).toBe(false);
  });
});

describe('duplicate and empty ids', () => {
  it('keeps two masters that share a symbolID, keyed by object id, with a warning', async () => {
    const twin = { ...BASE.symbols![1]!, name: 'Icon / add copy', objectId: 'OBJ-TWIN' };
    const result = await extract({ ...BASE, symbols: [...BASE.symbols!, twin] });
    expect(result.symbols.map((s) => s.id)).toEqual(['SYM-BUTTON', 'SYM-ICON@OBJ-TWIN', 'SYM-ICON@SYM-ICON-master']);
    expect(result.warnings).toEqual([
      { code: 'duplicate-id', kind: 'symbols', id: 'SYM-ICON', keys: ['SYM-ICON@SYM-ICON-master', 'SYM-ICON@OBJ-TWIN'] },
    ]);
  });

  it('keeps a master with no id at all and an id-less shared style', async () => {
    const page = {
      id: PAGE_ID,
      name: 'Symbols',
      symbols: BASE.symbols!,
      raw: [{ ...rawSymbol({ symbolID: '', name: 'Orphan', fill: { red: 1, green: 0, blue: 0 } }, 9), do_objectID: undefined, symbolID: undefined }],
    };
    const bytes = await buildSketch({ ...BASE, pages: [page] });
    // Patch an id-less shared style into document.json.
    const zip = await JSZip.loadAsync(bytes);
    const document = JSON.parse(await zip.file('document.json')!.async('string'));
    document.layerStyles.objects.push({ _class: 'sharedStyle', name: 'Nameless', value: { fills: [] } });
    zip.file('document.json', JSON.stringify(document));
    const result = await extractSketch(await zip.generateAsync({ type: 'uint8array' }), { label: 'd' });
    expect(result.symbols.find((s) => s.name === 'Orphan')?.id).toBe('#1');
    expect(result.layerStyles.map((s) => [s.id, s.name])).toEqual([
      ['#1', 'Nameless'],
      ['LS-PRIMARY', 'PrimaryBlue'],
    ]);
    expect(result.warnings.map((w) => [w.kind, w.code, w.keys])).toEqual([
      ['layerStyles', 'empty-id', ['#1']],
      ['symbols', 'empty-id', ['#1']],
    ]);
  });

  it('warns about repeated layer ids and diffs that tree by position instead of dropping a layer', async () => {
    const withDuplicateLayer = async (text: string) => {
      const master = rawSymbol(BASE.symbols![1]!, 0);
      master.layers.push({ ...(master.layers[1] as Record<string, unknown>), attributedString: { string: text, attributes: [] } });
      return extract({ ...BASE, pages: [{ id: PAGE_ID, name: 'Symbols', symbols: [BASE.symbols![0]!], raw: [master] }] });
    };
    const before = await withDuplicateLayer('first');
    const after = await withDuplicateLayer('second');
    expect(before.warnings).toEqual([{ code: 'duplicate-layer-id', kind: 'symbols', id: 'SYM-ICON-label', symbolId: 'SYM-ICON' }]);
    const diff = diffSketchExtracts(before, after);
    expect(diff.entities.symbols.changed).toEqual([
      { id: 'SYM-ICON', name: 'Icon / add', changes: [{ path: 'layers[2].text', from: 'first', to: 'second' }] },
    ]);
    expect(diff.summary.warnings).toEqual({ from: 1, to: 1 });
  });

  it('surfaces ids an extraction repeats instead of letting one entity shadow another', async () => {
    const a = await extract(BASE);
    const broken = structuredClone(a);
    broken.swatches.push({ id: 'SW-BLUE', name: 'Blue 06 again', color: '#ff0000' });
    const diff = diffSketchExtracts(a, broken);
    expect(diff.entities.swatches.added).toEqual([
      { id: 'SW-BLUE#1', name: 'Blue 06' },
      { id: 'SW-BLUE#2', name: 'Blue 06 again' },
    ]);
    expect(diff.entities.swatches.removed).toEqual([{ id: 'SW-BLUE', name: 'Blue 06' }]);
    expect(diff.warnings.to).toEqual([{ code: 'duplicate-id', kind: 'swatches', id: 'SW-BLUE', keys: ['SW-BLUE#1', 'SW-BLUE#2'] }]);
    expect(formatSketchDiffText(diff)).toContain('1 id problem in design');
  });
});

describe('malformed archives', () => {
  it('rejects them with a coded error', async () => {
    await expect(extractSketch(new TextEncoder().encode('not a zip'), { label: 'x' })).rejects.toMatchObject({
      name: 'SketchExtractError',
      code: 'not-a-zip',
    });

    const whole = await buildSketch(BASE);
    await expect(extractSketch(whole.subarray(0, whole.byteLength - 30), { label: 'x' })).rejects.toMatchObject({ code: 'not-a-zip' });

    const noDocument = new JSZip();
    noDocument.file('meta.json', '{}');
    await expect(extractSketch(await noDocument.generateAsync({ type: 'uint8array' }), { label: 'x' })).rejects.toMatchObject({
      code: 'missing-entry',
    });

    const badPage = new JSZip();
    badPage.file('document.json', JSON.stringify({ do_objectID: 'D', pages: [{ _ref: 'pages/P' }] }));
    badPage.file('pages/P.json', '{ truncated');
    const error = await extractSketch(await badPage.generateAsync({ type: 'uint8array' }), { label: 'x' }).catch((e) => e);
    expect(error).toBeInstanceOf(SketchExtractError);
    expect(error.code).toBe('invalid-json');
    expect(error.message).toContain('pages/P.json');

    const missingPage = new JSZip();
    missingPage.file('document.json', JSON.stringify({ do_objectID: 'D', pages: [{ _ref: 'pages/GONE' }] }));
    await expect(extractSketch(await missingPage.generateAsync({ type: 'uint8array' }), { label: 'x' })).rejects.toMatchObject({
      code: 'missing-entry',
    });
  });
});

describe('diffSketchExtracts', () => {
  it('reports identical extractions as identical', async () => {
    const a = await extract(BASE);
    const diff = diffSketchExtracts(a, a);
    expect(diff.identical).toBe(true);
    expect(diff.extractorMismatch).toBe(false);
    expect(formatSketchDiffText(diff)).toContain('No differences.');
  });

  it('detects a symbol rename as a rename, not an add and a remove', async () => {
    const before = await extract(BASE);
    const after = await extract({ ...BASE, symbols: [{ ...BASE.symbols![0]!, name: 'Button / Main' }, BASE.symbols![1]!] });
    const diff = diffSketchExtracts(before, after);
    expect(diff.entities.symbols).toEqual({
      added: [],
      removed: [],
      renamed: [{ id: 'SYM-BUTTON', from: 'Button / Primary', to: 'Button / Main', changes: [] }],
      changed: [],
    });
    expect(formatSketchDiffText(diff)).toContain('Button / Primary -> Button / Main  [SYM-BUTTON]');
  });

  it('reports a swatch value change on the swatch and in the defined values', async () => {
    const before = await extract(BASE);
    const after = await extract({ ...BASE, swatches: [{ id: 'SW-BLUE', name: 'Blue 06', red: 0.1, green: 0.4, blue: 0.9 }] });
    const diff = diffSketchExtracts(before, after);
    expect(diff.entities.swatches.changed).toEqual([
      { id: 'SW-BLUE', name: 'Blue 06', changes: [{ path: 'color', from: '#216bdb', to: '#1a66e6' }] },
    ]);
    expect(diff.tokens.defined.colors).toEqual({ added: ['#1a66e6'], removed: [] });
    expect(diff.tokens.usedByLayers.colors).toEqual({ added: [], removed: [] });
    expect(formatSketchDiffText(diff)).toContain('Values defined by shared styles, swatches and colour assets:');
  });

  it('reports a changed symbol with field paths keyed by layer id', async () => {
    const before = await extract(BASE);
    const after = await extract({ ...BASE, symbols: [{ ...BASE.symbols![0]!, radius: 6, text: 'Submit' }, BASE.symbols![1]!] });
    const diff = diffSketchExtracts(before, after);
    expect(diff.entities.symbols.changed).toHaveLength(1);
    expect(diff.entities.symbols.changed[0]!.changes).toEqual([
      { path: 'layers[SYM-BUTTON-bg].radius', from: [4], to: [6] },
      { path: 'layers[SYM-BUTTON-label].text', from: 'OK', to: 'Submit' },
    ]);
    expect(diff.tokens.usedByLayers.radii).toEqual({ added: ['6'], removed: [] });
  });

  it('diffs against a digest: symbol content by hash, styles and swatches in full', async () => {
    const before = await extract(BASE);
    const digest = digestSketchExtract(before);
    expect(digest.index).toEqual({ kind: 'symbol-digest', version: 1 });
    const symbol = digest.symbols[0] as unknown as Record<string, unknown>;
    expect(Object.keys(symbol).sort()).toEqual(['childSymbolIds', 'contentSha256', 'frame', 'id', 'name', 'objectId', 'page']);
    expect(digestSketchExtract(digest)).toEqual(digest);
    expect(stableStringify(digest).length).toBeLessThan(stableStringify(before).length);
    // Same content: identical, with the digest note.
    const same = diffSketchExtracts(digest, before);
    expect(same.identical).toBe(true);
    expect(same.symbolsByDigest).toBe(true);
    const after = await extract({
      ...BASE,
      symbols: [{ ...BASE.symbols![0]!, radius: 6 }, BASE.symbols![1]!],
      swatches: [{ id: 'SW-BLUE', name: 'Blue 06', red: 0.1, green: 0.4, blue: 0.9 }],
    });
    const diff = diffSketchExtracts(digest, after);
    expect(diff.entities.symbols.changed).toHaveLength(1);
    expect(diff.entities.symbols.changed[0]!.changes.map((change) => change.path)).toEqual(['contentSha256']);
    expect(diff.entities.swatches.changed[0]!.changes).toEqual([{ path: 'color', from: '#216bdb', to: '#1a66e6' }]);
    expect(formatSketchDiffText(diff)).toContain('compared against a digest');
    // Two full extractions are still diffed field by field.
    expect(diffSketchExtracts(before, after).symbolsByDigest).toBeUndefined();
  });

  it('matches overrides by name, so an added override does not shift the others', async () => {
    const before = await extract(BASE);
    const after = await extract({ ...BASE, symbols: [{ ...BASE.symbols![0]!, overrides: { A_stringValue: 'new' } }, BASE.symbols![1]!] });
    const diff = diffSketchExtracts(before, after);
    expect(diff.entities.symbols.changed[0]!.changes).toEqual([
      { path: 'layers[SYM-BUTTON-icon].overrides[A_stringValue]', to: { name: 'A_stringValue', value: 'new' } },
    ]);
  });

  it('reports a symbol moving to another page as a page change, and ignores page reordering', async () => {
    const pages = (onFirst: boolean, order: 'ab' | 'ba') => {
      const list = [
        { id: 'PAGE-A', name: 'A', symbols: onFirst ? BASE.symbols! : [BASE.symbols![1]!] },
        { id: 'PAGE-B', name: 'B', symbols: onFirst ? [] : [BASE.symbols![0]!] },
      ];
      return order === 'ab' ? list : [...list].reverse();
    };
    const before = await extract({ ...BASE, pages: pages(true, 'ab') });
    const after = await extract({ ...BASE, pages: pages(false, 'ba') });
    const diff = diffSketchExtracts(before, after);
    expect(diff.entities.symbols.changed).toEqual([
      { id: 'SYM-BUTTON', name: 'Button / Primary', changes: [{ path: 'page', from: 'PAGE-A', to: 'PAGE-B' }] },
    ]);
    expect(diff.entities.pages).toEqual({ added: [], removed: [], renamed: [], changed: [] });
  });

  it('reports added and removed shared styles', async () => {
    const before = await extract(BASE);
    const after = await extract({
      ...BASE,
      layerStyles: [...BASE.layerStyles!, { id: 'LS-DANGER', name: 'Danger', fill: { red: 0.9, green: 0.2, blue: 0.2 } }],
      textStyles: [],
    });
    const diff = diffSketchExtracts(before, after);
    expect(diff.entities.layerStyles.added).toEqual([{ id: 'LS-DANGER', name: 'Danger' }]);
    expect(diff.entities.textStyles.removed).toEqual([{ id: 'TS-BODY', name: 'Body / 14' }]);
    expect(diff.summary.entities.layerStyles).toEqual({ added: 1, removed: 0, renamed: 0, changed: 0 });
    const text = formatSketchDiffText(diff);
    expect(text).toContain('Layer styles: +1 -0');
    expect(text).toContain('Text styles: +0 -1');
  });

  it('flags extractions from different extractor versions', async () => {
    const a = await extract(BASE);
    const older = structuredClone(a);
    older.generator.version = '1.0.9';
    const diff = diffSketchExtracts(older, a);
    expect(diff.extractorMismatch).toBe(true);
    expect(diff.from.extractVersion).toBe('1.0.9');
    expect(diff.to.extractVersion).toBe(SKETCH_EXTRACT_VERSION);
    expect(formatSketchDiffText(diff)).toContain('extractor versions differ (1.0.9 vs');
  });

  it('refuses an extraction written by the 1.0 extractor', async () => {
    const a = await extract(BASE);
    const legacy = { ...a, tokens: a.tokens.usedByLayers } as unknown;
    expect(() => assertSketchExtract(legacy, '--from')).toThrow(/older extractor/);
  });
});

describe('override values', () => {
  it('serialises object override values with sorted keys so key order in the file is not a change', async () => {
    const withOverride = (value: Record<string, number>) => {
      const zip = new JSZip();
      zip.file('document.json', JSON.stringify({ do_objectID: 'D', pages: [{ _ref: 'pages/P' }] }));
      zip.file(
        'pages/P.json',
        JSON.stringify({
          do_objectID: 'P',
          name: 'Symbols',
          layers: [
            {
              _class: 'symbolMaster',
              do_objectID: 'M',
              symbolID: 'S',
              name: 'Field',
              frame: { width: 10, height: 10 },
              layers: [
                {
                  _class: 'symbolInstance',
                  do_objectID: 'I',
                  name: 'Label',
                  symbolID: 'T',
                  frame: { x: 0, y: 0, width: 10, height: 10 },
                  overrideValues: [{ overrideName: 'X_textStyle', value }],
                },
              ],
            },
          ],
        }),
      );
      return zip.generateAsync({ type: 'uint8array' });
    };
    const a = await extractSketch(await withOverride({ NSCTFontWeightTrait: 0.3, NSCTFontSlantTrait: 0 }), { label: 'a' });
    const b = await extractSketch(await withOverride({ NSCTFontSlantTrait: 0, NSCTFontWeightTrait: 0.3 }), { label: 'b' });
    expect(a.symbols[0]!.layers[0]!.overrides).toEqual([{ name: 'X_textStyle', value: '{"NSCTFontSlantTrait":0,"NSCTFontWeightTrait":0.3}' }]);
    expect(diffSketchExtracts(a, b).entities.symbols.changed).toEqual([]);
  });
});

describe('od tools sketch', () => {
  let dir: string;
  let stdout: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'od-sketch-cli-'));
    stdout = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      stdout += String(chunk);
      return true;
    });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  it('resolves --out: an existing directory or a trailing separator names a directory, anything else a file', async () => {
    expect(await resolveExtractOutPath(dir, 'dce6-1112')).toBe(path.join(dir, 'dce6-1112.sketch-extract.json'));
    expect(await resolveExtractOutPath(`${dir}/new-dir/`, 'v1')).toBe(path.join(dir, 'new-dir', 'v1.sketch-extract.json'));
    expect(await resolveExtractOutPath(path.join(dir, 'out.json'), 'v1')).toBe(path.join(dir, 'out.json'));
  });

  it('extract and diff both support --json', async () => {
    await writeFile(path.join(dir, 'old.sketch'), await buildSketch(BASE));
    await writeFile(
      path.join(dir, 'new.sketch'),
      await buildSketch({ ...BASE, symbols: [{ ...BASE.symbols![0]!, name: 'Button / Main' }, BASE.symbols![1]!] }),
    );

    expect(await runSketchToolCli(['extract', '--file', path.join(dir, 'old.sketch'), '--out', `${dir}/`, '--json'])).toEqual({ exitCode: 0 });
    expect(JSON.parse(stdout)).toMatchObject({ ok: true, out: path.join(dir, 'old.sketch-extract.json'), counts: { symbols: 2, warnings: 0 } });

    stdout = '';
    await runSketchToolCli(['extract', '--file', path.join(dir, 'new.sketch'), '--label', 'dce6-new', '--out', path.join(dir, 'new.json'), '--json']);
    expect(JSON.parse(stdout)).toMatchObject({ file: { label: 'dce6-new' } });

    stdout = '';
    expect(
      await runSketchToolCli(['diff', '--from', path.join(dir, 'old.sketch-extract.json'), '--to', path.join(dir, 'new.json'), '--json']),
    ).toEqual({ exitCode: 0 });
    const diff = JSON.parse(stdout);
    expect(diff.schemaVersion).toBe('od-sketch-diff/v1');
    expect(diff.from.label).toBe('old');
    expect(diff.to.label).toBe('dce6-new');
    expect(diff.extractorMismatch).toBe(false);
    expect(diff.summary.entities.symbols).toEqual({ added: 0, removed: 0, renamed: 1, changed: 0 });

    stdout = '';
    await runSketchToolCli(['diff', '--from', path.join(dir, 'old.sketch-extract.json'), '--to', path.join(dir, 'new.json')]);
    expect(stdout).toContain('Symbols: +0 -0 renamed 1 changed 0');

    const written = await readFile(path.join(dir, 'old.sketch-extract.json'), 'utf8');
    expect(JSON.parse(written).schemaVersion).toBe('od-sketch-extract/v1');
  });

  it('fails with a JSON error on a malformed archive', async () => {
    let stderr = '';
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      stderr += String(chunk);
      return true;
    });
    await writeFile(path.join(dir, 'broken.sketch'), 'nope');
    expect(await runSketchToolCli(['extract', '--file', path.join(dir, 'broken.sketch'), '--json'])).toEqual({ exitCode: 1 });
    expect(JSON.parse(stderr)).toMatchObject({ ok: false, error: { details: { code: 'not-a-zip' } } });
  });
});
