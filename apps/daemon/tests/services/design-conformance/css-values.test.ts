import { describe, expect, it } from 'vitest';

import {
  colorDistance,
  extractColorLiterals,
  extractVarReferences,
  formatColor,
  parseColor,
  parseLengthPx,
  splitCssTerms,
} from '../../../src/services/design-conformance/css-values.js';
import { buildTokenTable, tokenScopeKind } from '../../../src/services/design-conformance/tokens.js';

describe('design-conformance css values', () => {
  it('treats hex / rgb / hsl spellings of one colour as equivalent', () => {
    const forms = ['#226BDB', '#226bdb', 'rgb(34, 107, 219)', 'rgb(34 107 219)', 'rgb(13.3% 42% 85.9%)'];
    const keys = forms.map((f) => formatColor(parseColor(f)!));
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).toBe('#226bdb');
    const reds = ['#F00', '#ff0000', 'red', 'hsl(0, 100%, 50%)', 'hsl(0deg 100% 50%)'].map((f) => formatColor(parseColor(f)!));
    expect(new Set(reds)).toEqual(new Set(['#ff0000']));
    expect(formatColor(parseColor('#fff')!)).toBe('#ffffff');
    expect(formatColor(parseColor('#FFFFFF80')!)).toBe('rgba(255, 255, 255, 0.5)');
    expect(formatColor(parseColor('rgba(0,0,0,.5)')!)).toBe('rgba(0, 0, 0, 0.5)');
    expect(formatColor(parseColor('white')!)).toBe('#ffffff');
  });

  it('parses modern colour functions and hwb', () => {
    expect(formatColor(parseColor('hwb(0 0% 0%)')!)).toBe('#ff0000');
    expect(formatColor(parseColor('hwb(120 50% 50%)')!)).toBe('#808080');
    // oklch(62.8% 0.258 29.23) is sRGB red to within rounding.
    const red = parseColor('oklch(62.8% 0.258 29.23)')!;
    expect(colorDistance(red, parseColor('#ff0000')!)).toBeLessThanOrEqual(2);
    const white = parseColor('oklab(1 0 0)')!;
    expect(colorDistance(white, parseColor('#ffffff')!)).toBeLessThanOrEqual(2);
    const labRed = parseColor('lab(54.29% 80.8 69.9)')!;
    expect(colorDistance(labRed, parseColor('#ff0000')!)).toBeLessThanOrEqual(6);
    expect(parseColor('lch(54.29% 106.84 40.86 / 50%)')?.a).toBeCloseTo(0.5, 2);
  });

  it('refuses values it cannot judge', () => {
    expect(parseColor('var(--accent)')).toBeNull();
    expect(parseColor('color-mix(in oklab, red, blue)')).toBeNull();
    expect(parseColor('#12')).toBeNull();
    expect(parseColor('notacolor')).toBeNull();
  });

  it('measures colour distance symmetrically with alpha weight', () => {
    const a = parseColor('#226bdb')!;
    const b = parseColor('#3a7bd5')!;
    expect(colorDistance(a, a)).toBe(0);
    expect(colorDistance(a, b)).toBe(colorDistance(b, a));
    expect(colorDistance(a, { ...a, a: 0.5 })).toBeGreaterThan(0);
  });

  it('extracts colour literals out of shorthands and gradients but not var()', () => {
    expect(extractColorLiterals('1px solid #E4E7ED')).toEqual(['#E4E7ED']);
    expect(extractColorLiterals('linear-gradient(90deg, rgba(0,0,0,.1), var(--accent))')).toEqual(['rgba(0,0,0,.1)']);
    expect(extractColorLiterals('var(--fg)')).toEqual([]);
    // The fallback of a var() is a literal the page may render.
    expect(extractColorLiterals('var(--fg, #ff0000)')).toEqual(['#ff0000']);
    expect(extractColorLiterals('oklch(70% 0.1 200)')).toEqual(['oklch(70% 0.1 200)']);
    expect(splitCssTerms('0 var(--space-2) rgb(1, 2, 3)')).toEqual(['0', 'var(--space-2)', 'rgb(1, 2, 3)']);
  });

  it('parses lengths to px and lists var() references', () => {
    expect(parseLengthPx('16px')).toEqual({ px: 16, raw: '16px' });
    expect(parseLengthPx('1rem')).toEqual({ px: 16, raw: '1rem' });
    // `em` depends on the element's own font size, so it is never judged.
    expect(parseLengthPx('0.5em')).toBeNull();
    expect(parseLengthPx('1.6rem', 10)).toEqual({ px: 16, raw: '1.6rem' });
    expect(parseLengthPx('0')).toEqual({ px: 0, raw: '0' });
    expect(parseLengthPx('50%')).toBeNull();
    expect(parseLengthPx('auto')).toBeNull();
    expect(extractVarReferences('0 var(--space-2) var(--space-3, 12px)')).toEqual(['--space-2', '--space-3']);
  });
});

describe('design-conformance token table', () => {
  const css = `
    :root {
      --bg: #fafafa;
      --surface: #ffffff;
      --surface-warm: var(--surface);
      --accent: #226BDB;
      --text-muted: #666666;
      --space-4: 1rem;
      --space-2: 8px;
      --radius-md: 6px;
      --text-sm: 13px;
      --font-body: "Nunito", "PingFang SC", sans-serif;
      --leading-body: 1.5;
      --motion-fast: 120ms;
    }
    :root[lang="ja"] { --font-body: "Yu Mincho", serif; --accent: #1a5fc8; }
  `;

  it('resolves aliases and classifies by name then by value shape', () => {
    const table = buildTokenTable(css);
    expect(table.tokens.get('--surface-warm')?.resolved).toBe('#ffffff');
    expect(table.tokens.get('--surface-warm')?.category).toBe('color');
    expect(table.tokens.get('--text-muted')?.category).toBe('color');
    expect(table.tokens.get('--space-4')?.px).toBe(16);
    expect(table.tokens.get('--text-sm')?.category).toBe('font-size');
    expect(table.tokens.get('--radius-md')?.category).toBe('radius');
    expect(table.tokens.get('--font-body')?.families).toEqual(['nunito', 'pingfang sc', 'sans-serif']);
    expect(table.tokens.get('--leading-body')?.category).toBe('line-height');
    expect(table.tokens.get('--motion-fast')?.category).toBe('other');
    expect(table.colorsByKey.get('#ffffff')?.map((t) => t.name).sort()).toEqual(['--surface', '--surface-warm']);
  });

  it('keeps language/theme-scoped values as variants, not canonical values', () => {
    const table = buildTokenTable(css);
    expect(table.tokens.get('--accent')?.resolved).toBe('#226BDB');
    expect(table.variants.get('--accent')).toEqual(new Set(['#1a5fc8']));
    // A variant colour is still part of the palette.
    expect(table.colorsByKey.has('#1a5fc8')).toBe(true);
    expect(tokenScopeKind(':root')).toBe('canonical');
    expect(tokenScopeKind(':root[lang="ja"]')).toBe('variant');
    expect(tokenScopeKind('html[data-theme="dark"]')).toBe('variant');
    expect(tokenScopeKind('.card')).toBeNull();
  });

  it('prefers the design-tokens.json type hint over the name heuristic', () => {
    const hinted = buildTokenTable(':root { --size-pad: 12px; }', JSON.stringify({ tokens: [{ name: '--size-pad', type: 'spacing' }] }));
    expect(hinted.tokens.get('--size-pad')?.category).toBe('spacing');
  });
});
