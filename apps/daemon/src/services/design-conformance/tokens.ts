/**
 * Design-system token table for the conformance checker.
 *
 * Reads `tokens.css` (canonical) and, when present, `design-tokens.json`
 * (for `type` hints), resolves `var()` aliases, and classifies every token
 * into the categories the checker compares against: color, spacing,
 * font-size, font-family, radius. Classification uses the DTCG-ish `type`
 * first, then the token name prefix, then the value's shape.
 */

import postcss from 'postcss';

import {
  colorKey,
  parseColor,
  parseFontFamilies,
  parseLengthPx,
  type Rgba,
} from './css-values.js';

export type TokenCategory =
  | 'color'
  | 'spacing'
  | 'font-size'
  | 'font-family'
  | 'line-height'
  | 'radius'
  | 'other';

export interface DesignToken {
  name: string;
  /** Raw declared value (`#226BDB`, `var(--fg)`, `16px`). */
  raw: string;
  /** Alias chain fully resolved; `undefined` when a reference cannot be resolved. */
  resolved: string | undefined;
  category: TokenCategory;
  color?: Rgba;
  px?: number;
  families?: string[];
}

export interface TokenTable {
  tokens: Map<string, DesignToken>;
  /** Color key (`#rrggbb` / `rgba(...)`) → tokens with that value. */
  colorsByKey: Map<string, DesignToken[]>;
  colorTokens: DesignToken[];
  /** Variant-scope values per token (theme/lang overrides); a page value equal to one is not an override. */
  variants: Map<string, Set<string>>;
  spacingTokens: DesignToken[];
  fontSizeTokens: DesignToken[];
  radiusTokens: DesignToken[];
  /** Lower-cased font family names any `--font-*` token lists. */
  fontFamilies: Set<string>;
  fontFamilyTokens: DesignToken[];
}

const SPACING_NAME = /^--(space|spacing|gap|gutter|inset|section-y|container-gutter|pad|padding|margin)(-|$)/;
const RADIUS_NAME = /^--radius(-|$)|^--(rounded|corner)(-|$)|-radius(-|$)/;
const FONT_SIZE_NAME = /^--(text|font-size|fs|type|size)(-|$)|-size$/;
const FONT_FAMILY_NAME = /^--font(-|$)|^--(family|typeface)(-|$)/;
const LINE_HEIGHT_NAME = /^--(leading|line-height|lh)(-|$)/;

function categoryFromTypeHint(type: string | undefined): TokenCategory | null {
  switch ((type ?? '').toLowerCase()) {
    case 'color': return 'color';
    case 'fontfamily': case 'font-family': return 'font-family';
    case 'fontsize': case 'font-size': return 'font-size';
    case 'lineheight': case 'line-height': return 'line-height';
    case 'spacing': case 'space': return 'spacing';
    case 'radius': case 'borderradius': case 'border-radius': return 'radius';
    default: return null;
  }
}

export function categoryFromName(name: string): TokenCategory | null {
  if (FONT_FAMILY_NAME.test(name)) return 'font-family';
  if (LINE_HEIGHT_NAME.test(name)) return 'line-height';
  if (RADIUS_NAME.test(name)) return 'radius';
  if (SPACING_NAME.test(name)) return 'spacing';
  if (FONT_SIZE_NAME.test(name)) return 'font-size';
  return null;
}

function readTypeHints(designTokensJson: string | undefined): Map<string, string> {
  const hints = new Map<string, string>();
  if (!designTokensJson) return hints;
  try {
    const parsed = JSON.parse(designTokensJson) as { tokens?: unknown };
    if (Array.isArray(parsed.tokens)) {
      for (const entry of parsed.tokens) {
        if (entry && typeof entry === 'object') {
          const { name, type } = entry as { name?: unknown; type?: unknown };
          if (typeof name === 'string' && typeof type === 'string') hints.set(name, type);
        }
      }
    }
  } catch {
    // design-tokens.json is an optional derived file; a broken one only loses hints.
  }
  return hints;
}

export interface RootTokenDeclarations {
  /** Canonical values: declared on a bare `:root` / `html` / `:host` scope (last wins). */
  canonical: Map<string, string>;
  /** Theme/language variants: declared on a qualified scope (`:root[lang="ja"]`, `[data-theme="dark"]`). */
  variants: Map<string, Set<string>>;
}

/** Declarations of `--*` custom properties in token scope rules, split by canonical vs. variant scope. */
export function readRootTokenDeclarations(css: string): RootTokenDeclarations {
  const canonical = new Map<string, string>();
  const variants = new Map<string, Set<string>>();
  let root: postcss.Root;
  try {
    root = postcss.parse(css);
  } catch {
    return { canonical, variants };
  }
  root.walkRules((rule) => {
    const scope = tokenScopeKind(rule.selector);
    if (scope === null) return;
    const conditional = insideConditionalAtRule(rule);
    rule.walkDecls((decl) => {
      if (!decl.prop.startsWith('--')) return;
      const value = decl.value.trim();
      if (scope === 'canonical' && !conditional) {
        canonical.set(decl.prop, value);
      } else {
        const set = variants.get(decl.prop) ?? new Set<string>();
        set.add(value);
        variants.set(decl.prop, set);
      }
    });
  });
  return { canonical, variants };
}

/**
 * A rule nested in `@media` / `@container` applies only under a condition,
 * so its token values are variants. `@layer` and `@supports` wrap the normal
 * cascade (a `@supports (color: oklch(0 0 0))` block is the page's real
 * contract on any current browser) and keep the canonical reading.
 */
export function insideConditionalAtRule(rule: postcss.Rule): boolean {
  let parent: postcss.Container | postcss.Document | undefined = rule.parent;
  while (parent && parent.type !== 'root') {
    if (parent.type === 'atrule' && /^(media|container)$/i.test((parent as postcss.AtRule).name)) return true;
    parent = parent.parent as postcss.Container | undefined;
  }
  return false;
}

/**
 * `canonical` for the bare document scopes, `variant` for a qualified scope
 * (`:root[lang="ja"]`, `html[data-theme="dark"]`, `.dark`), null for anything else.
 */
export function tokenScopeKind(selector: string): 'canonical' | 'variant' | null {
  let kind: 'canonical' | 'variant' | null = null;
  for (const raw of selector.split(',')) {
    const s = raw.trim();
    if (s === ':root' || s === 'html' || s === '*' || s === ':host' || s === 'body') {
      kind = 'canonical';
    } else if (/^(:root|html|body|:host)[.[:]/.test(s) || /^\[data-theme/.test(s) || /^\.(dark|light|theme-[\w-]+)$/.test(s)) {
      if (kind === null) kind = 'variant';
    }
  }
  return kind;
}

export function isTokenScopeSelector(selector: string): boolean {
  return tokenScopeKind(selector) !== null;
}

function resolveAlias(name: string, declared: Map<string, string>, seen = new Set<string>()): string | undefined {
  const raw = declared.get(name);
  if (raw === undefined || seen.has(name)) return undefined;
  seen.add(name);
  const m = /^var\(\s*(--[A-Za-z0-9_-]+)\s*(?:,\s*(.*))?\)$/s.exec(raw.trim());
  if (!m) return raw.trim();
  const target = resolveAlias(m[1]!, declared, seen);
  if (target !== undefined) return target;
  return m[2]?.trim() || undefined;
}

export function buildTokenTable(tokensCss: string, designTokensJson?: string): TokenTable {
  const { canonical: declared, variants } = readRootTokenDeclarations(tokensCss);
  const hints = readTypeHints(designTokensJson);
  const tokens = new Map<string, DesignToken>();
  for (const [name, raw] of declared) {
    const resolved = resolveAlias(name, declared);
    const color = resolved !== undefined ? parseColor(resolved) ?? undefined : undefined;
    const length = resolved !== undefined ? parseLengthPx(resolved) : null;
    let category: TokenCategory =
      categoryFromTypeHint(hints.get(name))
      ?? categoryFromName(name)
      ?? (color ? 'color' : 'other');
    // A name-based guess must agree with the value shape; a `--text-muted`
    // that holds a color is a color token, not a font size.
    if (category !== 'color' && color && category !== 'font-family') category = 'color';
    if ((category === 'spacing' || category === 'font-size' || category === 'radius') && !length) {
      if (!(category === 'radius' && resolved && /%$/.test(resolved))) category = 'other';
    }
    const token: DesignToken = { name, raw, resolved, category };
    if (color) token.color = color;
    if (length) token.px = length.px;
    if (category === 'font-family' && resolved) token.families = parseFontFamilies(resolved);
    tokens.set(name, token);
  }
  const colorsByKey = new Map<string, DesignToken[]>();
  const colorTokens: DesignToken[] = [];
  const spacingTokens: DesignToken[] = [];
  const fontSizeTokens: DesignToken[] = [];
  const radiusTokens: DesignToken[] = [];
  const fontFamilyTokens: DesignToken[] = [];
  const fontFamilies = new Set<string>();
  // Theme/language variants are part of the palette too: a dark-mode surface
  // colour pasted literally is still a design-system colour.
  for (const [name, values] of variants) {
    for (const value of values) {
      const color = parseColor(value);
      if (!color) continue;
      const key = colorKey(color);
      const list = colorsByKey.get(key) ?? [];
      if (!list.some((t) => t.name === name)) {
        const base = tokens.get(name);
        list.push({ name, raw: value, resolved: value, category: 'color', color, ...(base && base.px !== undefined ? { px: base.px } : {}) });
      }
      colorsByKey.set(key, list);
    }
  }
  for (const token of tokens.values()) {
    if (token.color) {
      // Any token holding a color is a palette entry — even an "other" one
      // like `--topbar-bg` — so a page reusing its value is conformant.
      const key = colorKey(token.color);
      const list = colorsByKey.get(key) ?? [];
      list.push(token);
      colorsByKey.set(key, list);
      colorTokens.push(token);
    }
    if (token.category === 'spacing' && token.px !== undefined) spacingTokens.push(token);
    if (token.category === 'font-size' && token.px !== undefined) fontSizeTokens.push(token);
    if (token.category === 'radius' && token.px !== undefined) radiusTokens.push(token);
    if (token.category === 'font-family') {
      fontFamilyTokens.push(token);
      for (const f of token.families ?? []) fontFamilies.add(f);
    }
  }
  return { tokens, colorsByKey, colorTokens, variants, spacingTokens, fontSizeTokens, radiusTokens, fontFamilies, fontFamilyTokens };
}

/** Prefer the shortest/most semantic token name when several share a value. */
export function preferredToken(list: DesignToken[]): DesignToken {
  return [...list].sort((a, b) => a.name.length - b.name.length || a.name.localeCompare(b.name))[0]!;
}

export function nearestColorToken(table: TokenTable, color: Rgba, distance: (a: Rgba, b: Rgba) => number): { token: DesignToken; distance: number } | null {
  let best: { token: DesignToken; distance: number } | null = null;
  for (const token of table.colorTokens) {
    if (!token.color) continue;
    const d = distance(color, token.color);
    if (!best || d < best.distance) best = { token, distance: d };
  }
  return best;
}

export function nearestLengthToken(list: DesignToken[], px: number): { token: DesignToken; distance: number } | null {
  let best: { token: DesignToken; distance: number } | null = null;
  for (const token of list) {
    if (token.px === undefined) continue;
    const d = Math.abs(token.px - px);
    if (!best || d < best.distance || (d === best.distance && token.name.length < best.token.name.length)) {
      best = { token, distance: Math.round(d * 100) / 100 };
    }
  }
  return best;
}
