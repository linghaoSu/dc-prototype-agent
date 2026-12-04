// `od tools design-systems sketch-impact`: mapping an `od tools sketch diff`
// onto a design-system package — components, tokens, pages, unmapped families.

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  classifyToken,
  computeSketchImpact,
  formatSketchImpact,
  countColorLiterals,
  isSketchImpactDiff,
  normalizeColor,
  readPageUses,
  normalizeFontFamily,
  typographyRole,
  parseTokenDeclarations,
  SKETCH_DIFF_SCHEMA_ID,
  type SketchImpactDiff,
  type SketchImpactEntityDiff,
  type SketchImpactInput,
} from '../../src/design-systems/sketch-impact.js';
import { SKETCH_DIFF_SCHEMA } from '../../src/sketch-extract/index.js';
import { collectSketchImpactFiles, sketchImpactFile } from '../../src/tools-design-systems-cli.js';

const FROM_SHA = 'a'.repeat(64);
const TO_SHA = 'b'.repeat(64);

function entity(partial: Partial<SketchImpactEntityDiff> = {}): SketchImpactEntityDiff {
  return { added: [], removed: [], renamed: [], changed: [], ...partial };
}

function diff(entities: SketchImpactDiff['entities'], extra: Partial<SketchImpactDiff> = {}): SketchImpactDiff {
  return {
    schemaVersion: 'od-sketch-diff/v1',
    from: { label: 'dce6-20261104', sha256: FROM_SHA, extractVersion: '1.1.0' },
    to: { label: 'dce6-20261112', sha256: TO_SHA, extractVersion: '1.1.0' },
    extractorMismatch: false,
    entities,
    ...extra,
  };
}

const MANIFEST = {
  schemaVersion: 1,
  brandId: 'dce6',
  source: {
    componentsHtml: 'components.html',
    tokensCss: 'tokens.css',
    sketch: { kind: 'sketch', label: 'dce6-20261104', sha256: FROM_SHA, bytes: 10, extractorVersion: '1.1.0' },
  },
  libs: [{ id: 'core', name: 'dao-style' }],
  components: [
    { name: 'button', tag: 'dao-button', lib: 'core', implementation: 'dao-style', page: 'preview/components/core/button.html', fixture: 'fx-buttons', spec: 'primary #226BDB → hover #4E89E4', sketch: { symbolIds: ['BTN1'], families: ['Button'] } },
    { name: 'select', tag: 'dao-select', lib: 'core', implementation: 'dao-style', page: 'preview/components/core/select.html', sketch: { symbolIds: [], families: ['Dropdown List'] } },
    { name: 'card', tag: 'dao-card', lib: 'core', implementation: 'dao-style', page: 'preview/components/core/card.html' },
    { name: 'tag', tag: 'dao-tag', lib: 'core', spec: 'bg #F1F3F6' },
  ],
};

const TOKENS_CSS = `:root {
  /* brand */
  --accent: #226BDB;   /* primary */
  --accent-hover: #4e89e4;
  --bg: #F1F3F6;
  --radius-md: 6px;
  --font-size-base: 13px;
  --line-height-base: 20px;
  --font-body: "PingFang SC", system-ui, sans-serif;
  --shadow-card: 0 2px 8px rgba(0, 0, 0, 0.08);
  --space-4: 16px;
}
:root[data-theme="dark"] {
  --accent: #226bdb;
  --gone: #E8E8E8;
}`;

function files(): SketchImpactInput['files'] {
  return [
    { path: 'components.html', text: '<section data-od-id="fx-buttons"><dao-button>Go</dao-button></section>' },
    { path: 'preview/app-create.html', text: '<link rel="stylesheet" href="app-shell.css"><body><dao-select></dao-select><dao-input></dao-input></body>' },
    { path: 'preview/app-detail.html', text: '<body><dao-card></dao-card><div style="color: var(--bg)"></div></body>' },
    { path: 'preview/app.html', text: '<body><div class="x" style="color:#226bdb"></div></body>' },
    { path: 'preview/app-shell.css', text: '.topbar { background: var(--accent); }' },
    { path: 'preview/app-steps.html', text: '<body><p>nothing</p></body>' },
    { path: 'preview/components/core/button.html', text: '<dao-button></dao-button>' },
    { path: 'preview/components/core/select.html', text: '<dao-select></dao-select>' },
    { path: 'preview/pasted.html', text: '<style>:root { --accent: #226BDB; }</style>' },
  ];
}

const BASE_DIFF = diff({
  symbols: entity({
    changed: [
      { id: 'BTN1', name: 'Button / 01_Big / 01_Primary@1_normal', changes: [{ path: 'layers[L1].style.fills[0].color', from: '#226bdb', to: '#1f66d1' }] },
      { id: 'DD1', name: 'Dropdown List / 01_Normal / 1', changes: [{ path: 'layers[L2].style.text.size', from: 13, to: 14 }] },
      { id: 'CV1', name: 'Card View / 01_Base', changes: [{ path: 'frame.h', from: 100, to: 120 }] },
    ],
    added: [
      { id: 'BTN9', name: 'Button / 03_Small / 01_Primary' },
      { id: 'CH1', name: 'Chart / Line / 01_Base' },
      { id: 'CH2', name: 'Chart / Bar / 01_Base' },
    ],
    removed: [{ id: 'CV2', name: 'Card View / 02_Old' }],
    renamed: [{ id: 'BTN2', from: 'Button / Ghost', to: 'Button / 04_Ghost', changes: [] }],
  }),
  swatches: entity({
    changed: [{ id: 'SW1', name: 'Blue / 06', changes: [{ path: 'color', from: '#226bdb', to: '#1f66d1' }] }],
    renamed: [{ id: 'SW2', from: 'Blue / hover', to: 'Blue / 05', changes: [{ path: 'color', from: '#4e89e4', to: '#4a86e0' }] }],
  }),
  layerStyles: entity({
    changed: [{ id: 'LS1', name: 'Card / shadow', changes: [
      { path: 'style.radius', from: [6], to: [8] },
      { path: 'style.shadows[0].blur', from: 8, to: 12 },
      { path: 'style.opacity', from: 1, to: 0.9 },
    ] }],
  }),
  textStyles: entity({
    changed: [{ id: 'TS1', name: 'Body / 13', changes: [
      { path: 'style.text.size', from: 13, to: 14 },
      { path: 'style.text.lineHeight', from: 13, to: 20 },
      { path: 'style.text.font', from: 'PingFangSC-Regular', to: 'Nunito-Regular' },
    ] }],
  }),
}, { tokens: { defined: { colors: { added: ['#1f66d1'], removed: ['#226bdb', '#e8e8e8'] } } } });

function run(extra: Partial<SketchImpactInput> = {}) {
  return computeSketchImpact({ manifest: MANIFEST, diff: BASE_DIFF, tokensCss: TOKENS_CSS, files: files(), ...extra });
}

describe('sketch-impact helpers', () => {
  it('spells the diff schema the CLI checks exactly as the differ writes it', () => {
    expect(SKETCH_DIFF_SCHEMA_ID).toBe(SKETCH_DIFF_SCHEMA);
  });

  it('normalises colours to the Sketch spelling', () => {
    expect(normalizeColor('#226BDB')).toBe('#226bdb');
    expect(normalizeColor('#abc')).toBe('#aabbcc');
    expect(normalizeColor('#226bdbff')).toBe('#226bdb');
    expect(normalizeColor('rgba(0, 0, 0, 0.5)')).toBe('#00000080');
    expect(normalizeColor('rgb(34 107 219)')).toBe('#226bdb');
    expect(normalizeColor('rgb(0 0 0 / 50%)')).toBe('#00000080');
    expect(normalizeColor('0 2px 8px #000')).toBeNull();
    expect(normalizeColor('var(--x)')).toBeNull();
  });

  it('parses custom properties per block, without comments', () => {
    const decls = parseTokenDeclarations(TOKENS_CSS);
    expect(decls.find((d) => d.name === '--accent' && d.selector === ':root')?.value).toBe('#226BDB');
    expect(decls.find((d) => d.name === '--accent' && d.selector === ':root[data-theme="dark"]')?.value).toBe('#226bdb');
    expect(decls.some((d) => d.name.includes('brand'))).toBe(false);
  });

  it('reads the text property of a typography token and compares font families loosely', () => {
    expect(typographyRole('--text-sm', '13px')).toBe('size');
    expect(typographyRole('--line-height-base', '20px')).toBe('lineHeight');
    expect(typographyRole('--leading-tight', '1.2')).toBe('lineHeight');
    expect(typographyRole('--letter-spacing', '0.5px')).toBe('letterSpacing');
    expect(typographyRole('--font-body', '"Inter", sans-serif')).toBe('font');
    expect(typographyRole('--font-weight-bold', '600')).toBe('weight');
    expect(normalizeFontFamily('PingFangSC-Regular')).toBe(normalizeFontFamily('"PingFang SC"'));
  });

  it('classifies tokens by value first, then by name', () => {
    expect(classifyToken('--shadow-card', '0 2px 8px rgba(0,0,0,.1)')).toBe('shadow');
    expect(classifyToken('--accent', '#fff')).toBe('color');
    expect(classifyToken('--radius-md', '6px')).toBe('radius');
    expect(classifyToken('--font-size-base', '13px')).toBe('typography');
    expect(classifyToken('--space-4', '16px')).toBe('spacing');
    expect(classifyToken('--z-modal', '100')).toBe('other');
  });

  it('accepts only an od-sketch-diff/v1 document', () => {
    expect(isSketchImpactDiff(BASE_DIFF)).toBe(true);
    expect(isSketchImpactDiff({ ...BASE_DIFF, schemaVersion: 'od-sketch-extract/v1' })).toBe(false);
    expect(isSketchImpactDiff(null)).toBe(false);
  });
});

describe('computeSketchImpact', () => {
  it('assigns changed symbols to components by recorded id, declared family and name rule', () => {
    const report = run();
    const button = report.components.find((c) => c.name === 'button')!;
    expect(button.impact).toBe('direct');
    expect(button.linkedBy).toEqual(['family', 'recorded']);
    expect(button.symbols.changed.map((s) => s.id)).toEqual(['BTN1']);
    expect(button.symbols.added.map((s) => s.id)).toEqual(['BTN9']);
    expect(button.symbols.renamed).toEqual([{ id: 'BTN2', from: 'Button / Ghost', to: 'Button / 04_Ghost', changes: 0 }]);
    const select = report.components.find((c) => c.name === 'select')!;
    expect(select.linkedBy).toEqual(['family']);
    expect(select.families).toEqual(['Dropdown List']);
    // "Card View" is not "card" by any A2 rule: no owner, a mapping decision.
    expect(report.components.find((c) => c.name === 'card')).toBeUndefined();
  });

  it('lists families no component owns, flagging the wholly new ones', () => {
    const report = run();
    const families = Object.fromEntries(report.unmappedFamilies.map((f) => [f.family, f]));
    expect(Object.keys(families)).toEqual(['Card View', 'Chart']);
    expect(families.Chart).toMatchObject({ isNew: true, counts: { added: 2, removed: 0, renamed: 0, changed: 0 }, totalSymbols: null, symbolIds: ['CH1', 'CH2'] });
    expect(families['Card View']).toMatchObject({ isNew: false, counts: { added: 0, removed: 1, renamed: 0, changed: 1 } });
    expect(report.summary.unownedSymbols).toBe(4);
  });

  it('counts families in sketchIgnoredFamilies instead of asking about them', () => {
    const report = run({ manifest: { ...MANIFEST, sketchIgnoredFamilies: [{ family: 'Card View', reason: 'resource cards are page patterns' }] } });
    expect(report.unmappedFamilies.map((f) => f.family)).toEqual(['Chart']);
    expect(report.ignoredFamilies).toEqual([{ family: 'Card View', symbols: 2 }]);
    expect(report.summary).toMatchObject({ unownedSymbols: 2, ignoredSymbols: 2 });
  });

  it('marks components whose spec only spells an old colour', () => {
    const report = run();
    const tag = report.components.find((c) => c.name === 'tag');
    expect(tag).toBeUndefined();
    const button = report.components.find((c) => c.name === 'button')!;
    expect(button.specLiterals).toEqual([{ from: '#226bdb', to: '#1f66d1', kept: false }, { from: '#4e89e4', to: '#4a86e0', kept: false }]);
    const onlySpec = computeSketchImpact({ manifest: MANIFEST, diff: diff({ swatches: entity({ changed: [{ id: 'S', name: 'Gray', changes: [{ path: 'color', from: '#f1f3f6', to: '#f0f2f5' }] }] }) }), tokensCss: TOKENS_CSS, files: [] });
    expect(onlySpec.components.map((c) => [c.name, c.impact])).toEqual([['tag', 'spec']]);
  });

  it('collects value changes with sources and matches tokens by value and kind', () => {
    const report = run();
    const colors = report.valueChanges.filter((c) => c.category === 'colors');
    expect(colors.map((c) => [c.from, c.to, c.count, c.sources])).toEqual([
      ['#226bdb', '#1f66d1', 2, { swatch: 1, symbol: 1 }],
      ['#4e89e4', '#4a86e0', 1, { swatch: 1 }],
    ]);
    expect(colors[0]!.tokens).toEqual(['--accent']);
    expect(report.valueChanges.some((c) => c.property === 'opacity')).toBe(false);
    const byName = (name: string, selector = ':root') => report.tokens.find((t) => t.name === name && t.selector === selector);
    expect(byName('--accent')!.candidates[0]).toMatchObject({ from: '#226bdb', to: '#1f66d1', match: 'exact', count: 2 });
    expect(byName('--accent', ':root[data-theme="dark"]')).toBeDefined();
    expect(byName('--accent-hover')!.candidates[0]!.to).toBe('#4a86e0');
    expect(byName('--radius-md')!.candidates[0]).toMatchObject({ category: 'radii', from: '6', to: '8', match: 'exact' });
    // A line-height change from the same number is not a font-size candidate.
    expect(byName('--font-size-base')!.candidates).toEqual([{ category: 'typography', property: 'size', from: '13', to: '14', count: 2, match: 'exact' }]);
    expect(byName('--line-height-base')).toBeUndefined();
    expect(byName('--font-body')!.candidates).toEqual([{ category: 'typography', property: 'font', from: 'PingFangSC-Regular', to: 'Nunito-Regular', count: 1, match: 'exact' }]);
    expect(byName('--shadow-card')!.candidates[0]).toMatchObject({ category: 'shadows', property: 'blur', match: 'loose' });
    expect(byName('--gone', ':root[data-theme="dark"]')).toMatchObject({ candidates: [], removedFromSketch: true });
    expect(byName('--bg')).toBeUndefined();
    expect(byName('--space-4')).toBeUndefined();
  });

  it('keeps a colour changed inside one symbol local: no token, literal or spec match', () => {
    const report = computeSketchImpact({
      manifest: MANIFEST,
      diff: diff({ symbols: entity({ changed: [{ id: 'BTN1', name: 'Button / 01_Big / 01_Primary@1_normal', changes: [{ path: 'layers[L1].style.text.color', from: '#226bdb', to: '#ffffff' }] }] }) }),
      tokensCss: TOKENS_CSS,
      files: files(),
    });
    expect(report.valueChanges).toMatchObject([{ category: 'colors', from: '#226bdb', to: '#ffffff', global: false, tokens: [], kept: false }]);
    // Listed as a local hint on the token, never applied to pages.
    expect(report.tokens.map((t) => [t.name, t.selector, t.candidates.length, t.localCandidates.map((c) => c.to), t.decision])).toEqual([
      ['--accent', ':root', 0, ['#ffffff'], null],
      ['--accent', ':root[data-theme="dark"]', 0, ['#ffffff'], null],
    ]);
    expect(report.summary).toMatchObject({ tokens: 0, tokensLocalOnly: 2 });
    expect(report.components.map((c) => [c.name, c.impact, c.specLiterals])).toEqual([['button', 'direct', []]]);
    expect(report.pages.every((page) => page.literals.length === 0)).toBe(true);
  });

  it('classifies pages: template, component preview, fixture, stylesheet; regenerate vs review', () => {
    const report = run();
    const pages = Object.fromEntries(report.pages.map((p) => [p.path, p]));
    expect(pages['components.html']).toMatchObject({ role: 'fixture', action: 'regenerate', components: [{ name: 'button', impact: 'direct' }] });
    expect(pages['preview/app-create.html']).toMatchObject({ role: 'template', templateId: 'app-create', action: 'regenerate', tokens: ['--accent'], via: ['preview/app-shell.css'] });
    expect(pages['preview/app-create.html']!.components.map((c) => c.name)).toEqual(['select']);
    expect(pages['preview/app.html']).toMatchObject({ role: 'template', action: 'regenerate', literals: [{ from: '#226bdb', to: '#1f66d1', count: 1 }] });
    expect(pages['preview/pasted.html']).toMatchObject({ role: 'preview', action: 'regenerate', declaresTokens: ['--accent'] });
    expect(pages['preview/components/core/button.html']).toMatchObject({ role: 'component-preview', action: 'regenerate' });
    // Card is unaffected and --bg did not change: nothing to do.
    expect(pages['preview/app-detail.html']).toBeUndefined();
    expect(pages['preview/app-steps.html']).toBeUndefined();
    // A stylesheet that only reads tokens re-renders by itself; it is listed through `via` instead.
    expect(pages['preview/app-shell.css']).toBeUndefined();
    expect(report.summary.pages.templates).toBe(2);
  });

  it('reports kept changes (code wins) as reviewed-unchanged instead of regenerate', () => {
    const report = run({ kept: { tokens: ['--accent'] } });
    const tokens = report.tokens.filter((t) => t.name === '--accent');
    expect(tokens.map((t) => t.decision)).toEqual(['kept', 'kept']);
    expect(report.valueChanges.find((c) => c.from === '#226bdb')!.kept).toBe(true);
    expect(report.valueChanges.find((c) => c.from === '#4e89e4')!.kept).toBe(false);
    const pages = Object.fromEntries(report.pages.map((p) => [p.path, p]));
    expect(pages['preview/app.html']).toMatchObject({ action: 'reviewed-unchanged', literals: [{ from: '#226bdb', kept: true }] });
    expect(pages['preview/pasted.html']).toMatchObject({ action: 'reviewed-unchanged', declaresTokens: [], keptTokens: ['--accent'] });
    // Still regenerated for its own reason (a directly changed component); the kept token is reported apart.
    expect(pages['preview/app-create.html']).toMatchObject({ action: 'regenerate', tokens: [], keptTokens: ['--accent'] });
    expect(report.components.find((c) => c.name === 'button')!.specLiterals).toEqual([{ from: '#226bdb', to: '#1f66d1', kept: true }, { from: '#4e89e4', to: '#4a86e0', kept: false }]);
    expect(report.summary).toMatchObject({ tokensKept: 2 });
    expect(report.summary.pages.reviewedUnchanged).toBeGreaterThanOrEqual(2);
  });

  it('keeps every global change with { all: true } and old → new pairs by value', () => {
    const all = run({ kept: { all: true } });
    expect(all.valueChanges.filter((c) => c.global).every((c) => c.kept)).toBe(true);
    expect(all.tokens.filter((t) => t.candidates.length > 0).every((t) => t.decision === 'kept')).toBe(true);
    expect(all.pages.filter((p) => p.role === 'template').map((p) => [p.path, p.action])).toEqual([
      ['preview/app-create.html', 'regenerate'],
      ['preview/app.html', 'reviewed-unchanged'],
    ]);
    const byValue = run({ kept: { values: [{ from: '#4E89E4' }] } });
    expect(byValue.valueChanges.filter((c) => c.kept).map((c) => c.from)).toEqual(['#4e89e4']);
    // A token whose every candidate change is kept by value is kept too.
    expect(byValue.tokens.find((t) => t.name === '--accent-hover')!.decision).toBe('kept');
    expect(byValue.tokens.find((t) => t.name === '--accent')!.decision).toBe('open');
  });

  it('reads the data-od-uses / od-uses page marker', () => {
    expect(readPageUses('<body data-od-uses="select, card">')).toEqual(['card', 'select']);
    expect(readPageUses('<meta name="od-uses" content="button core/table">')).toEqual(['button', 'core/table']);
    expect(readPageUses('<body data-od-uses="">')).toEqual([]);
    expect(readPageUses('<body>')).toBeNull();
    const report = run({ files: [
      { path: 'preview/app-list.html', text: '<body data-od-template-page="app-list" data-od-uses="select"><div class="toolbar"></div></body>' },
      { path: 'preview/app-plain.html', text: '<body><div class="toolbar"></div></body>' },
    ] });
    const pages = Object.fromEntries(report.pages.map((p) => [p.path, p]));
    expect(pages['preview/app-list.html']).toMatchObject({ action: 'regenerate', components: [{ name: 'select', impact: 'direct' }], uses: ['select'] });
    expect(pages['preview/app-plain.html']).toBeUndefined();
  });

  it('ranks a colour hard-coded on most pages as common: on its own the page is review', () => {
    const plain = (n: number) => ({ path: `preview/p${n}.html`, text: '<body><p>x</p></body>' });
    const literal = (n: number) => ({ path: `preview/l${n}.html`, text: '<body><p style="color: rgb(34, 107, 219)">x</p></body>' });
    const report = computeSketchImpact({
      manifest: { ...MANIFEST, components: [] },
      diff: diff({ swatches: entity({ changed: [{ id: 'S', name: 'Blue', changes: [{ path: 'color', from: '#226bdb', to: '#1f66d1' }] }] }) }),
      tokensCss: TOKENS_CSS,
      files: [literal(1), literal(2), literal(3), literal(4), plain(1), plain(2)],
    });
    expect(report.pages.map((p) => [p.path, p.action, p.literals.map((l) => [l.count, l.common])])).toEqual([
      ['preview/l1.html', 'review', [[1, true]]],
      ['preview/l2.html', 'review', [[1, true]]],
      ['preview/l3.html', 'review', [[1, true]]],
      ['preview/l4.html', 'review', [[1, true]]],
    ]);
    // Below the share it is not common: the same literal makes a page regenerate.
    const rare = computeSketchImpact({
      manifest: { ...MANIFEST, components: [] },
      diff: diff({ swatches: entity({ changed: [{ id: 'S', name: 'Blue', changes: [{ path: 'color', from: '#226bdb', to: '#1f66d1' }] }] }) }),
      files: [literal(1), plain(1), plain(2), plain(3)],
    });
    expect(rare.pages.map((p) => [p.path, p.action])).toEqual([['preview/l1.html', 'regenerate']]);
  });

  it('counts rgb() literals as the colour they spell', () => {
    expect(countColorLiterals('a { color: rgb(34, 107, 219); b: rgba(34,107,219,1); c: #226BDB; d: rgb(0 0 0) }', '#226bdb')).toBe(3);
    expect(countColorLiterals('#aaaaaa #aaa', '#aaaaaa')).toBe(2);
  });

  it('flags a component whose every recorded symbol is gone, and surfaces truncated diffs', () => {
    const manifest = { ...MANIFEST, components: [...MANIFEST.components.slice(0, 2), { name: 'card', tag: 'dao-card', lib: 'core', sketch: { symbolIds: ['CV2'] } }] };
    const truncated = diff({ symbols: entity({
      removed: [{ id: 'CV2', name: 'Card View / 02_Old' }],
      changed: [{ id: 'BTN1', name: 'Button / 01_Big / 01_Primary@1_normal', changes: [{ path: 'frame.h', from: 30, to: 32 }], truncated: 7 }],
    }) }, { symbolsByDigest: true });
    const report = computeSketchImpact({ manifest, diff: truncated, files: [] });
    const card = report.components.find((c) => c.name === 'card')!;
    expect(card).toMatchObject({ impact: 'direct', allSymbolsRemoved: true });
    const button = report.components.find((c) => c.name === 'button')!;
    expect(button).toMatchObject({ allSymbolsRemoved: false, truncatedChanges: 7 });
    expect(button.symbols.changed[0]!.changes).toBe(8);
    expect(report.summary.truncatedChanges).toBe(7);
    expect(report.symbolsByDigest).toBe(true);
    expect(formatSketchImpact(report)).toContain('ALL SYMBOLS REMOVED');
  });

  it('lists a page reached only through var() as review', () => {
    const report = computeSketchImpact({
      manifest: { ...MANIFEST, components: [] },
      diff: diff({ swatches: entity({ changed: [{ id: 'S', name: 'Gray', changes: [{ path: 'color', from: '#f1f3f6', to: '#f0f2f5' }] }] }) }),
      tokensCss: TOKENS_CSS,
      files: files(),
    });
    expect(report.pages.map((p) => [p.path, p.action, p.tokens])).toEqual([['preview/app-detail.html', 'review', ['--bg']]]);
  });

  it('follows nesting with the new extraction: components whose symbols instance a changed one', () => {
    const extract = {
      file: { sha256: TO_SHA },
      symbols: [
        { id: 'BTN1', name: 'Button / 01_Big / 01_Primary@1_normal', childSymbolIds: [] },
        { id: 'BTN9', name: 'Button / 03_Small / 01_Primary', childSymbolIds: [] },
        { id: 'BTN2', name: 'Button / 04_Ghost', childSymbolIds: [] },
        { id: 'DD1', name: 'Dropdown List / 01_Normal / 1', childSymbolIds: [] },
        { id: 'DLG1', name: 'Dialog / 01_Base', childSymbolIds: ['FTR1'] },
        { id: 'FTR1', name: 'Dialog / Footer', childSymbolIds: ['BTN1'] },
        { id: 'CV1', name: 'Card View / 01_Base', childSymbolIds: [] },
        { id: 'CV3', name: 'Card View / 03_Grid', childSymbolIds: [] },
        { id: 'CH1', name: 'Chart / Line / 01_Base', childSymbolIds: [] },
        { id: 'CH2', name: 'Chart / Bar / 01_Base', childSymbolIds: [] },
      ],
    };
    const manifest = { ...MANIFEST, components: [...MANIFEST.components, { name: 'dialog', tag: 'dao-dialog', lib: 'core' }] };
    const report = computeSketchImpact({ manifest, diff: BASE_DIFF, tokensCss: TOKENS_CSS, files: files(), extract });
    expect(report.withExtract).toBe(true);
    const dialog = report.components.find((c) => c.name === 'dialog')!;
    expect(dialog.impact).toBe('nested');
    expect(dialog.linkedBy).toEqual([]);
    expect(dialog.symbols.nested.sample.map((s) => [s.id, s.via])).toEqual([['DLG1', 'BTN1'], ['FTR1', 'BTN1']]);
    const families = Object.fromEntries(report.unmappedFamilies.map((f) => [f.family, f]));
    expect(families.Chart).toMatchObject({ isNew: true, totalSymbols: 2 });
    expect(families['Card View']).toMatchObject({ isNew: false, totalSymbols: 2 });
  });

  it('reports provenance against both sides of the diff', () => {
    expect(run().provenance).toMatchObject({ matchesFrom: true, matchesTo: false });
    const none = computeSketchImpact({ manifest: { ...MANIFEST, source: { componentsHtml: 'components.html' } }, diff: BASE_DIFF, files: [] });
    expect(none.provenance).toEqual({ previous: null, matchesFrom: null, matchesTo: null });
  });

  it('is deterministic: input order does not change the bytes', () => {
    const a = run();
    const shuffled = computeSketchImpact({
      manifest: MANIFEST,
      diff: { ...BASE_DIFF, entities: { ...BASE_DIFF.entities, symbols: entity({ ...BASE_DIFF.entities.symbols!, changed: [...BASE_DIFF.entities.symbols!.changed].reverse(), added: [...BASE_DIFF.entities.symbols!.added].reverse() }) } },
      tokensCss: TOKENS_CSS,
      files: files().reverse(),
    });
    expect(JSON.stringify(shuffled)).toBe(JSON.stringify(a));
  });

  it('prints a text summary', () => {
    const text = formatSketchImpact(run());
    expect(text).toContain('dce6-20261104 → dce6-20261112');
    expect(text).toMatch(/regenerate\s+preview\/app-create\.html \(template app-create\)/);
    expect(text).toContain('Chart [new]');
  });
});

describe('od tools design-systems sketch-impact (CLI)', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function pkg(): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'od-sketch-impact-'));
    dirs.push(dir);
    await writeFile(path.join(dir, 'components.manifest.json'), JSON.stringify(MANIFEST));
    await writeFile(path.join(dir, 'tokens.css'), TOKENS_CSS);
    await writeFile(path.join(dir, 'design-tokens.json'), '{}');
    for (const file of files()) {
      await mkdir(path.dirname(path.join(dir, file.path)), { recursive: true });
      await writeFile(path.join(dir, file.path), file.text);
    }
    await mkdir(path.join(dir, 'source'), { recursive: true });
    await writeFile(path.join(dir, 'source', 'old.html'), '<dao-button>');
    await mkdir(path.join(dir, 'preview', '.cache'), { recursive: true });
    await writeFile(path.join(dir, 'preview', '.cache', 'x.html'), '<dao-button>');
    await writeFile(path.join(dir, 'diff.json'), JSON.stringify(BASE_DIFF));
    return dir;
  }

  it('collects root html/css (not tokens.css) and preview/, skipping dot and source folders', async () => {
    const dir = await pkg();
    const { files: found, rootFileNames } = await collectSketchImpactFiles(dir);
    const paths = found.map((file) => file.path);
    expect(paths).toContain('components.html');
    expect(paths).toContain('preview/components/core/button.html');
    expect(paths).not.toContain('tokens.css');
    expect(paths.some((p) => p.includes('.cache') || p.startsWith('source/'))).toBe(false);
    expect(rootFileNames).toContain('design-tokens.json');
  });

  it('prints the report as JSON and never writes', async () => {
    const dir = await pkg();
    let out = '';
    const result = await sketchImpactFile({ ds: dir, diff: path.join(dir, 'diff.json'), json: true }, { stdout: (t) => { out += t; } });
    expect(result.exitCode).toBe(0);
    const report = JSON.parse(out);
    expect(report).toMatchObject({ ok: true, file: 'components.manifest.json', schemaVersion: 'od-ds-sketch-impact/v1', derivedTokenFiles: ['design-tokens.json'], scanned: { dirs: ['preview', 'system'] } });
    expect(out).not.toContain(dir);
    expect(report.pages.map((p: { path: string }) => p.path)).toContain('preview/app-create.html');
  });

  it('scans the directories --scan names, and refuses a malformed --kept file', async () => {
    const dir = await pkg();
    await mkdir(path.join(dir, 'system'), { recursive: true });
    await writeFile(path.join(dir, 'system', 'kit.html'), '<dao-button></dao-button>');
    const { files: all } = await collectSketchImpactFiles(dir);
    expect(all.map((f) => f.path)).toContain('system/kit.html');
    const { files: onlySystem } = await collectSketchImpactFiles(dir, ['system']);
    expect(onlySystem.some((f) => f.path.startsWith('preview/'))).toBe(false);
    let out = '';
    const scanned = await sketchImpactFile({ ds: dir, diff: path.join(dir, 'diff.json'), scan: ['system'], json: true }, { stdout: (t) => { out += t; } });
    expect(scanned.exitCode).toBe(0);
    expect(JSON.parse(out).pages.map((p: { path: string }) => p.path)).toEqual(['components.html', 'system/kit.html']);
    await writeFile(path.join(dir, 'kept.json'), JSON.stringify({ tokens: '--accent' }));
    out = '';
    const bad = await sketchImpactFile({ ds: dir, diff: path.join(dir, 'diff.json'), kept: path.join(dir, 'kept.json'), json: true }, { stdout: (t) => { out += t; } });
    expect(bad.exitCode).toBe(1);
    expect(JSON.parse(out).file).toBe('components.manifest.json');
  });

  it('refuses a file that is not a diff, and an extraction of another file', async () => {
    const dir = await pkg();
    await writeFile(path.join(dir, 'x.json'), JSON.stringify({ schemaVersion: 'od-sketch-extract/v1' }));
    let out = '';
    const notDiff = await sketchImpactFile({ ds: dir, diff: path.join(dir, 'x.json'), json: true }, { stdout: (t) => { out += t; } });
    expect(notDiff.exitCode).toBe(1);
    expect(JSON.parse(out).error.message).toContain('od-sketch-diff/v1');
    await writeFile(path.join(dir, 'other.json'), JSON.stringify({
      schemaVersion: 'od-sketch-extract/v1',
      generator: { version: '1.1.0' },
      file: { label: 'x', sha256: 'c'.repeat(64), sizeBytes: 1 },
      symbols: [],
    }));
    out = '';
    const wrong = await sketchImpactFile({ ds: dir, diff: path.join(dir, 'diff.json'), extract: path.join(dir, 'other.json'), json: true }, { stdout: (t) => { out += t; } });
    expect(wrong.exitCode).toBe(1);
    expect(JSON.parse(out).error.message).toContain("diff's new file");
  });
});
