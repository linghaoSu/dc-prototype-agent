/**
 * Pure CSS value helpers for the design-conformance checker: color parsing
 * with equivalence across hex/rgb/hsl spellings, length parsing to px, and
 * `var()` reference extraction. No DOM, no I/O.
 */

export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

const NAMED_COLORS: Record<string, string> = {
  black: '#000000', white: '#ffffff', red: '#ff0000', lime: '#00ff00', blue: '#0000ff',
  yellow: '#ffff00', cyan: '#00ffff', aqua: '#00ffff', magenta: '#ff00ff', fuchsia: '#ff00ff',
  silver: '#c0c0c0', gray: '#808080', grey: '#808080', maroon: '#800000', olive: '#808000',
  green: '#008000', purple: '#800080', teal: '#008080', navy: '#000080', orange: '#ffa500',
  rebeccapurple: '#663399', whitesmoke: '#f5f5f5', gainsboro: '#dcdcdc', lightgray: '#d3d3d3',
  lightgrey: '#d3d3d3', darkgray: '#a9a9a9', darkgrey: '#a9a9a9', dimgray: '#696969', dimgrey: '#696969',
  crimson: '#dc143c', tomato: '#ff6347', coral: '#ff7f50', gold: '#ffd700', salmon: '#fa8072',
  pink: '#ffc0cb', hotpink: '#ff69b4', indigo: '#4b0082', violet: '#ee82ee', brown: '#a52a2a',
  tan: '#d2b48c', beige: '#f5f5dc', ivory: '#fffff0', snow: '#fffafa', linen: '#faf0e6',
  royalblue: '#4169e1', dodgerblue: '#1e90ff', steelblue: '#4682b4', skyblue: '#87ceeb',
  slategray: '#708090', slategrey: '#708090', seagreen: '#2e8b57', forestgreen: '#228b22',
  darkgreen: '#006400', limegreen: '#32cd32', khaki: '#f0e68c', lavender: '#e6e6fa',
};

/** Values that are never a palette decision and are skipped by the color check. */
export const COLOR_PASSTHROUGH_KEYWORDS = new Set([
  'transparent', 'currentcolor', 'inherit', 'initial', 'unset', 'revert', 'revert-layer', 'none', 'auto',
]);

const clamp255 = (n: number): number => Math.max(0, Math.min(255, Math.round(n)));
const clamp01 = (n: number): number => Math.max(0, Math.min(1, n));

function parseChannel(raw: string, max = 255): number | null {
  const s = raw.trim();
  if (s.length === 0) return null;
  if (s.endsWith('%')) {
    const pct = Number(s.slice(0, -1));
    return Number.isFinite(pct) ? (pct / 100) * max : null;
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function parseAlpha(raw: string | undefined): number | null {
  if (raw === undefined) return 1;
  const s = raw.trim();
  if (s.endsWith('%')) {
    const pct = Number(s.slice(0, -1));
    return Number.isFinite(pct) ? clamp01(pct / 100) : null;
  }
  const n = Number(s);
  return Number.isFinite(n) ? clamp01(n) : null;
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const hue = ((h % 360) + 360) % 360;
  const sat = clamp01(s);
  const light = clamp01(l);
  const c = (1 - Math.abs(2 * light - 1)) * sat;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = light - c / 2;
  let rgb: [number, number, number];
  if (hue < 60) rgb = [c, x, 0];
  else if (hue < 120) rgb = [x, c, 0];
  else if (hue < 180) rgb = [0, c, x];
  else if (hue < 240) rgb = [0, x, c];
  else if (hue < 300) rgb = [x, 0, c];
  else rgb = [c, 0, x];
  return [clamp255((rgb[0] + m) * 255), clamp255((rgb[1] + m) * 255), clamp255((rgb[2] + m) * 255)];
}

/**
 * Parse a single CSS color literal (hex 3/4/6/8, rgb[a](), hsl[a](), named)
 * into an rgba tuple. Returns null for anything else — including `var()`,
 * `color-mix()` and gradients — so callers can skip values they cannot judge.
 */
export function parseColor(raw: string): Rgba | null {
  const value = raw.trim().toLowerCase();
  if (value.length === 0) return null;
  if (value.startsWith('#')) {
    const hex = value.slice(1);
    if (!/^[0-9a-f]+$/.test(hex)) return null;
    if (hex.length === 3 || hex.length === 4) {
      const [r, g, b, a] = hex.split('').map((ch) => parseInt(ch + ch, 16));
      return { r: r!, g: g!, b: b!, a: hex.length === 4 ? a! / 255 : 1 };
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
      return { r, g, b, a };
    }
    return null;
  }
  const named = NAMED_COLORS[value];
  if (named) return parseColor(named);
  const fn = /^(rgba?|hsla?|hwb|oklch|oklab|lab|lch)\(\s*([^)]*)\)$/.exec(value);
  if (!fn) return null;
  const inner = fn[2]!.trim();
  // Both legacy comma syntax and modern space syntax with `/ alpha`.
  let parts: string[];
  let alphaRaw: string | undefined;
  if (inner.includes(',')) {
    parts = inner.split(',').map((p) => p.trim());
    if (parts.length === 4) alphaRaw = parts.pop();
  } else {
    const [channels, alpha] = inner.split('/').map((p) => p.trim());
    parts = (channels ?? '').split(/\s+/).filter(Boolean);
    alphaRaw = alpha;
  }
  if (parts.length !== 3) return null;
  const a = parseAlpha(alphaRaw);
  if (a === null) return null;
  const name = fn[1]!;
  if (name.startsWith('rgb')) {
    const r = parseChannel(parts[0]!);
    const g = parseChannel(parts[1]!);
    const b = parseChannel(parts[2]!);
    if (r === null || g === null || b === null) return null;
    return { r: clamp255(r), g: clamp255(g), b: clamp255(b), a };
  }
  if (name.startsWith('hsl')) {
    const h = parseHue(parts[0]!);
    const sat = parseChannel(parts[1]!, 1);
    const l = parseChannel(parts[2]!, 1);
    if (h === null || sat === null || l === null) return null;
    const [r, g, b] = hslToRgb(h, sat, l);
    return { r, g, b, a };
  }
  if (name === 'hwb') {
    const h = parseHue(parts[0]!);
    const w = parseChannel(parts[1]!, 1);
    const bl = parseChannel(parts[2]!, 1);
    if (h === null || w === null || bl === null) return null;
    const [r, g, b] = hwbToRgb(h, w, bl);
    return { r, g, b, a };
  }
  // oklch / oklab / lab / lch: percentages map to the reference ranges of each
  // channel (L 0–1 for ok*, 0–100 for CIE; a/b ±0.4 for ok*, ±125 for CIE; C 0.4 / 150).
  if (name === 'oklch' || name === 'oklab') {
    const l = parseChannel(parts[0]!, 1);
    if (l === null) return null;
    let A: number; let B: number;
    if (name === 'oklch') {
      const c = parseChannel(parts[1]!, 0.4);
      const h = parseHue(parts[2]!);
      if (c === null || h === null) return null;
      A = c * Math.cos((h * Math.PI) / 180);
      B = c * Math.sin((h * Math.PI) / 180);
    } else {
      const aa = parseChannel(parts[1]!, 0.4);
      const bb = parseChannel(parts[2]!, 0.4);
      if (aa === null || bb === null) return null;
      A = aa; B = bb;
    }
    const [r, g, b] = oklabToRgb(l, A, B);
    return { r, g, b, a };
  }
  if (name === 'lab' || name === 'lch') {
    const l = parseChannel(parts[0]!, 100);
    if (l === null) return null;
    let A: number; let B: number;
    if (name === 'lch') {
      const c = parseChannel(parts[1]!, 150);
      const h = parseHue(parts[2]!);
      if (c === null || h === null) return null;
      A = c * Math.cos((h * Math.PI) / 180);
      B = c * Math.sin((h * Math.PI) / 180);
    } else {
      const aa = parseChannel(parts[1]!, 125);
      const bb = parseChannel(parts[2]!, 125);
      if (aa === null || bb === null) return null;
      A = aa; B = bb;
    }
    const [r, g, b] = labToRgb(l, A, B);
    return { r, g, b, a };
  }
  return null;
}

function parseHue(raw: string): number | null {
  const s = raw.trim().toLowerCase();
  if (s === 'none') return 0;
  const m = /^(-?\d*\.?\d+)(deg|rad|grad|turn)?$/.exec(s);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return null;
  switch (m[2]) {
    case 'rad': return (n * 180) / Math.PI;
    case 'grad': return n * 0.9;
    case 'turn': return n * 360;
    default: return n;
  }
}

function hwbToRgb(h: number, w: number, bl: number): [number, number, number] {
  const white = clamp01(w);
  const black = clamp01(bl);
  if (white + black >= 1) {
    const grey = clamp255((white / (white + black)) * 255);
    return [grey, grey, grey];
  }
  const [r, g, b] = hslToRgb(h, 1, 0.5).map((c) => c / 255) as [number, number, number];
  const mix = (c: number) => clamp255((c * (1 - white - black) + white) * 255);
  return [mix(r), mix(g), mix(b)];
}

function linearToSrgb(c: number): number {
  const v = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(Math.max(c, 0), 1 / 2.4) - 0.055;
  return clamp255(v * 255);
}

function oklabToRgb(L: number, a: number, b: number): [number, number, number] {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.2914855480 * b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s3 = s_ * s_ * s_;
  const r = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s3;
  const g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s3;
  const bb = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s3;
  return [linearToSrgb(r), linearToSrgb(g), linearToSrgb(bb)];
}

function labToRgb(L: number, a: number, b: number): [number, number, number] {
  // CIELAB (D50) → XYZ → Bradford to D65 → linear sRGB.
  const fy = (L + 16) / 116;
  const fx = fy + a / 500;
  const fz = fy - b / 200;
  const inv = (t: number) => (t > 6 / 29 ? t * t * t : 3 * (6 / 29) * (6 / 29) * (t - 4 / 29));
  const X = 0.96422 * inv(fx);
  const Y = 1.0 * inv(fy);
  const Z = 0.82521 * inv(fz);
  const x65 = 0.9554734527042182 * X - 0.023098536874261423 * Y + 0.0632593086610217 * Z;
  const y65 = -0.028369706963208136 * X + 1.0099954580058226 * Y + 0.021041398966943008 * Z;
  const z65 = 0.012314001688319899 * X - 0.020507696433477912 * Y + 1.3303659366080753 * Z;
  const r = 3.2404542 * x65 - 1.5371385 * y65 - 0.4985314 * z65;
  const g = -0.9692660 * x65 + 1.8760108 * y65 + 0.0415560 * z65;
  const bb = 0.0556434 * x65 - 0.2040259 * y65 + 1.0572252 * z65;
  return [linearToSrgb(r), linearToSrgb(g), linearToSrgb(bb)];
}

/** Canonical spelling used for equality: `#rrggbb` or `rgba(r, g, b, a)` when translucent. */
export function formatColor(c: Rgba): string {
  const hex = `#${[c.r, c.g, c.b].map((n) => n.toString(16).padStart(2, '0')).join('')}`;
  if (c.a >= 0.995) return hex;
  return `rgba(${c.r}, ${c.g}, ${c.b}, ${Math.round(c.a * 100) / 100})`;
}

export function colorKey(c: Rgba): string {
  return formatColor(c);
}

/** Weighted RGB distance (0 identical … ~765 opposite); alpha differences add up to 255. */
export function colorDistance(a: Rgba, b: Rgba): number {
  const rMean = (a.r + b.r) / 2;
  const dr = a.r - b.r;
  const dg = a.g - b.g;
  const db = a.b - b.b;
  const weighted = Math.sqrt(
    (2 + rMean / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rMean) / 256) * db * db,
  );
  return Math.round(weighted / Math.sqrt(3) + Math.abs(a.a - b.a) * 255);
}

/**
 * Split a CSS value into top-level comma/space separated terms without
 * breaking inside parentheses or quotes, so `rgb(1, 2, 3) 4px` yields two terms.
 */
export function splitCssTerms(value: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let current = '';
  for (const ch of value) {
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '(') depth += 1;
    if (ch === ')') depth = Math.max(0, depth - 1);
    if (depth === 0 && (ch === ' ' || ch === ',' || ch === '\t' || ch === '\n')) {
      if (current.trim()) out.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

/** Every color literal inside a value (shorthands, gradients, lists). */
export function extractColorLiterals(value: string): string[] {
  const out: string[] = [];
  const visit = (term: string): void => {
    const lower = term.toLowerCase();
    if (lower.startsWith('color-mix(') || lower.startsWith('url(')) return;
    if (lower.startsWith('var(')) {
      // `var(--x, #ff0000)`: the fallback is a literal the page may well render.
      const comma = term.indexOf(',');
      if (comma > 0) for (const inner of splitCssTerms(term.slice(comma + 1, term.lastIndexOf(')')))) visit(inner);
      return;
    }
    const fn = /^([a-z-]+)\((.*)\)$/s.exec(lower);
    if (fn && !/^(rgba?|hsla?|hwb|oklch|oklab|lab|lch)$/.test(fn[1]!)) {
      for (const inner of splitCssTerms(fn[2]!)) visit(inner);
      return;
    }
    if (parseColor(term) !== null) out.push(term);
  };
  for (const term of splitCssTerms(value)) visit(term);
  return out;
}

/** `var(--name)` / `var(--name, fallback)` references, in order of appearance. */
export function extractVarReferences(value: string): string[] {
  const refs: string[] = [];
  const re = /var\(\s*(--[A-Za-z0-9_-]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(value)) !== null) refs.push(m[1]!);
  return refs;
}

export interface CssLength {
  px: number;
  raw: string;
}

/**
 * Parse an absolute length to px. `rem` uses `remBase` (the page's root font
 * size, default 16); `em` depends on the element's own font size, which a
 * static check cannot know, so it is not judged. `0` is 0px.
 */
export function parseLengthPx(raw: string, remBase = 16): CssLength | null {
  const value = raw.trim().toLowerCase();
  if (value === '0') return { px: 0, raw };
  const m = /^(-?\d*\.?\d+)(px|rem|pt)$/.exec(value);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return null;
  const unit = m[2];
  const px = unit === 'px' ? n : unit === 'pt' ? n * (4 / 3) : n * remBase;
  return { px: Math.round(px * 100) / 100, raw };
}

/** Colours this close (weighted RGB distance) are the same colour written with rounding differences. */
export const COLOR_EQUIVALENCE_DISTANCE = 2;

export function colorsEquivalent(a: Rgba, b: Rgba): boolean {
  return colorDistance(a, b) <= COLOR_EQUIVALENCE_DISTANCE;
}

/** `"PingFang SC", Roboto, sans-serif` → `['pingfang sc', 'roboto', 'sans-serif']`. */
export function parseFontFamilies(value: string): string[] {
  return value
    .split(',')
    .map((f) => f.trim().replace(/^["']|["']$/g, '').trim().toLowerCase())
    .filter((f) => f.length > 0);
}

export const GENERIC_FONT_FAMILIES = new Set([
  'serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui', 'ui-serif', 'ui-sans-serif',
  'ui-monospace', 'ui-rounded', 'emoji', 'math', 'fangsong', 'inherit', 'initial', 'unset', 'revert',
]);
