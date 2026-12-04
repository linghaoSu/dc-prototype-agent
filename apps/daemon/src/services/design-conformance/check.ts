/**
 * Design-conformance checker (H1): a pure function from page HTML + design
 * system package files to a `DesignConformanceReport`.
 *
 * What is checked (first phase: tokens + components only):
 *  - colours, spacing, font size / family and radii in page CSS (`<style>`
 *    rules, inline `style`, SVG presentation attributes) must come from the
 *    design system — through `var(--token)` or a value equal to a token.
 *    Values the design system's own `components.html` uses literally are
 *    treated as sanctioned by the design system.
 *  - the page must carry the `:root` token contract for every token it
 *    references, and must not redefine a token with another value.
 *  - elements that look like components (custom elements, annotated
 *    `data-od-component`, bare `<button>`/`<input>`…) must map to a catalogue
 *    component.
 *
 * Layout and accessibility are deliberately out of scope.
 */

import { createHash } from 'node:crypto';

import postcss, { type Declaration, type Rule } from 'postcss';
import type {
  DesignConformanceCoverage,
  DesignConformanceElementRef,
  DesignConformanceIssue,
  DesignConformanceIssueDetail,
  DesignConformanceIssueKind,
  DesignConformanceLocation,
  DesignConformanceReport,
  DesignConformanceSeverity,
  DesignConformanceSources,
  DesignConformanceSuggestion,
} from '@open-design/contracts';

import {
  buildComponentCatalog,
  matchElement,
  suggestComponent,
  type CatalogComponent,
  type ComponentCatalog,
} from './catalog.js';
import {
  COLOR_EQUIVALENCE_DISTANCE,
  COLOR_PASSTHROUGH_KEYWORDS,
  GENERIC_FONT_FAMILIES,
  colorDistance,
  colorKey,
  colorsEquivalent,
  extractColorLiterals,
  extractVarReferences,
  formatColor,
  parseColor,
  parseFontFamilies,
  parseLengthPx,
  splitCssTerms,
} from './css-values.js';
import { parsePage, resolveNestedSelector, type PageElement, type PageModel } from './page.js';
import {
  buildTokenTable,
  categoryFromName,
  insideConditionalAtRule,
  tokenScopeKind,
  nearestColorToken,
  nearestLengthToken,
  preferredToken,
  readRootTokenDeclarations,
  type TokenTable,
} from './tokens.js';
import type { Rgba } from './css-values.js';

export interface CheckDesignConformanceInput {
  html: string;
  sources: DesignConformanceSources;
  designSystem: { id: string; title?: string | null };
  file?: string;
  /** Issue list cap; the summary always counts everything. Default 300. */
  maxIssues?: number;
  /** Size caps; pages beyond them are reported as `skipped`. */
  maxBytes?: number;
  maxElements?: number;
  maxDepth?: number;
  now?: () => Date;
  /**
   * Token table, component catalog and fixture allowances already derived
   * from `sources` (see `prepareDesignConformanceSources`). A caller checking
   * many pages against one design system passes this so the 100 kB fixture is
   * parsed once, not once per page. Must come from the same `sources`.
   */
  prepared?: PreparedDesignConformanceSources;
}

/** The per-design-system part of a check, computed once for many pages. */
export interface PreparedDesignConformanceSources {
  tokens: TokenTable;
  catalog: ComponentCatalog;
  allowances: FixtureAllowances;
}

export function prepareDesignConformanceSources(sources: DesignConformanceSources): PreparedDesignConformanceSources {
  const tokens = buildTokenTable(sources.tokensCss, sources.designTokensJson);
  const catalog = buildComponentCatalog(sources.componentsManifestJson, sources.componentsHtml);
  return { tokens, catalog, allowances: fixtureAllowancesFrom(sources.componentsHtml, tokens) };
}

/** Spacing values below this are hairline adjustments, not spacing decisions. */
export const SPACING_MIN_PX = 2;
/** Radii at or above this are the "pill" convention and never flagged. */
export const PILL_RADIUS_PX = 999;
const MAX_ELEMENTS_PER_ISSUE = 20;
const DEFAULT_MAX_ISSUES = 300;
/**
 * Element lookups are the expensive part (one css-select pass over the whole
 * document per distinct rule selector). Only the issues that make it into the
 * capped list are located, and no more than this many distinct selectors are
 * queried per report; later issues keep their selector and source position
 * but list no elements.
 */
const MAX_LOCATED_SELECTORS = 150;
/**
 * Pages beyond these are not checked: the run-end hook and the lint endpoint
 * run this synchronously, and a multi-megabyte page would hold the event loop.
 * A generated design page is tens of kB; 1.5 MB / 15k elements is far above it.
 */
export const DEFAULT_MAX_BYTES = 1_500_000;
export const DEFAULT_MAX_ELEMENTS = 15_000;
/** Real pages nest a few dozen levels deep; hundreds is adversarial input. */
export const DEFAULT_MAX_DEPTH = 256;

const COLOR_PROPERTIES = /^(color|background|background-color|background-image|border|border-(top|right|bottom|left|inline|block|inline-start|inline-end|block-start|block-end)|border(-(top|right|bottom|left|inline|block|inline-start|inline-end|block-start|block-end))?-color|outline|outline-color|fill|stroke|text-decoration-color|caret-color|accent-color|column-rule|column-rule-color)$/;
const SPACING_PROPERTIES = /^(padding|margin)(-(top|right|bottom|left|inline|block|inline-start|inline-end|block-start|block-end))?$|^(gap|row-gap|column-gap|grid-gap|grid-row-gap|grid-column-gap)$/;
const RADIUS_PROPERTIES = /^border(-(top|bottom)-(left|right)|-(start|end)-(start|end))?-radius$/;

type ValueCategory = 'color' | 'spacing' | 'font-size' | 'font-family' | 'radius';

export interface FixtureAllowances {
  /** Colour keys the fixture uses, per CSS property (`background` → {…}). */
  colors: Map<string, Set<string>>;
  spacingPx: Set<number>;
  fontSizePx: Set<number>;
  radiusPx: Set<number>;
  families: Set<string>;
}

interface Pending {
  kind: DesignConformanceIssueKind;
  detail: DesignConformanceIssueDetail;
  severity: DesignConformanceSeverity;
  actual: string;
  message: string;
  suggestion?: DesignConformanceSuggestion;
  site: Site;
  property?: string;
}

/**
 * Where a declaration lives, with the (expensive) element lookup deferred:
 * only declarations that produce an issue ever query the DOM.
 */
interface Site {
  location: Omit<DesignConformanceLocation, 'elements' | 'elementCount'>;
  locate: () => { elements: DesignConformanceElementRef[]; elementCount: number };
}

const SEVERITY_ORDER: Record<DesignConformanceSeverity, number> = { error: 0, warning: 1, info: 2 };

function emptyCoverage(): DesignConformanceCoverage {
  return {
    declarations: { checked: 0, tokenized: 0, ratio: 0 },
    components: { recognized: 0, unknown: 0, byLib: {}, byComponent: {} },
  };
}

function issueId(p: Pending, location: DesignConformanceLocation): string {
  const anchor = location.elements[0];
  const payload = [
    p.kind, p.detail, location.kind, location.property ?? '', location.selector ?? '', p.actual,
    location.source ? `${location.source.line}:${location.source.column}` : '',
    anchor?.odId ?? anchor?.selector ?? '',
  ].join('\u0000');
  return createHash('sha1').update(payload).digest('hex').slice(0, 12);
}

function classify(property: string): ValueCategory | 'other' {
  const prop = property.toLowerCase();
  if (prop.startsWith('--')) return 'other';
  if (COLOR_PROPERTIES.test(prop)) return 'color';
  if (SPACING_PROPERTIES.test(prop)) return 'spacing';
  if (RADIUS_PROPERTIES.test(prop)) return 'radius';
  if (prop === 'font-size') return 'font-size';
  if (prop === 'font-family') return 'font-family';
  return 'other';
}

function lengthTerms(value: string, remBase = 16): Array<{ px: number; raw: string }> {
  const out: Array<{ px: number; raw: string }> = [];
  for (const term of splitCssTerms(value)) {
    const lower = term.toLowerCase();
    if (lower.startsWith('var(') || lower.startsWith('calc(') || lower.startsWith('min(') || lower.startsWith('max(') || lower.startsWith('clamp(')) continue;
    const length = parseLengthPx(term, remBase);
    if (length) out.push(length);
  }
  return out;
}

function fontShorthandSizes(value: string, remBase = 16): Array<{ px: number; raw: string }> {
  // `font: 500 14px/1.4 "Inter"` — the size is the term before the slash.
  const out: Array<{ px: number; raw: string }> = [];
  for (const term of splitCssTerms(value)) {
    const sizePart = term.split('/')[0]!;
    const length = parseLengthPx(sizePart, remBase);
    if (length) out.push(length);
  }
  return out;
}

/** A nested rule's selector flattened against its ancestor rules (CSS nesting). */
function flattenedSelector(rule: Rule): string {
  const parents: string[] = [];
  let parent = rule.parent;
  while (parent && parent.type !== 'root') {
    if (parent.type === 'rule') parents.unshift((parent as Rule).selector);
    parent = parent.parent;
  }
  return parents.length === 0 ? rule.selector : resolveNestedSelector(rule.selector, parents);
}

/** Identity of the design-system inputs a report was computed against. */
export function digestSources(sources: DesignConformanceSources): string {
  return createHash('sha256')
    .update(JSON.stringify([sources.tokensCss, sources.designTokensJson ?? null, sources.componentsManifestJson ?? null, sources.componentsHtml ?? null]))
    .digest('hex');
}

/** The family list of a `font` shorthand: everything after the size (and optional `/line-height`). */
function fontShorthandFamilyText(value: string): string {
  const m = /(?:^|\s)-?\d*\.?\d+(?:px|rem|em|pt|%)(?:\s*\/\s*[\w.%]+)?\s+/.exec(value);
  return m ? value.slice(m.index + m[0].length) : '';
}

function fixtureAllowancesFrom(componentsHtml: string | undefined, tokens: TokenTable): FixtureAllowances {
  const out: FixtureAllowances = { colors: new Map(), spacingPx: new Set(), fontSizePx: new Set(), radiusPx: new Set(), families: new Set() };
  if (!componentsHtml) return out;
  let page: PageModel;
  try {
    page = parsePage(componentsHtml);
  } catch {
    return out;
  }
  const visit = (prop: string, value: string): void => {
    const category = classify(prop);
    if (category === 'color') {
      const set = out.colors.get(prop.toLowerCase()) ?? new Set<string>();
      for (const literal of extractColorLiterals(value)) {
        const color = parseColor(literal);
        if (color) set.add(colorKey(color));
      }
      out.colors.set(prop.toLowerCase(), set);
    } else if (category === 'spacing') {
      for (const { px } of lengthTerms(value)) out.spacingPx.add(Math.abs(px));
    } else if (category === 'radius') {
      for (const { px } of lengthTerms(value)) out.radiusPx.add(px);
    } else if (category === 'font-size') {
      for (const { px } of lengthTerms(value)) out.fontSizePx.add(px);
    } else if (category === 'font-family') {
      for (const f of parseFontFamilies(value)) out.families.add(f);
    } else if (prop.toLowerCase() === 'font') {
      for (const { px } of fontShorthandSizes(value)) out.fontSizePx.add(px);
    }
  };
  for (const block of page.styleBlocks) {
    let root: postcss.Root;
    try {
      root = postcss.parse(block.css);
    } catch {
      continue;
    }
    root.walkDecls((decl) => {
      if (decl.prop.startsWith('--')) return;
      visit(decl.prop, decl.value);
    });
  }
  for (const inline of page.inlineStyles) {
    try {
      postcss.parse(`a{${inline.css}}`).walkDecls((decl) => visit(decl.prop, decl.value));
    } catch {
      // ignore unparsable inline style
    }
  }
  for (const attr of page.presentationAttributes) visit(attr.name, attr.value);
  void tokens;
  return out;
}

function suggestionForToken(token: { name: string; resolved: string | undefined; px?: number; color?: { r: number; g: number; b: number; a: number } }, distance?: number): DesignConformanceSuggestion {
  const value = token.color ? formatColor(token.color) : token.px !== undefined ? `${token.px}px` : token.resolved;
  return { token: token.name, ...(value ? { value } : {}), ...(distance !== undefined ? { distance } : {}) };
}

function componentRef(component: CatalogComponent) {
  return {
    name: component.name,
    ...(component.lib ? { lib: component.lib } : {}),
    ...(component.tag ? { tag: component.tag } : {}),
    ...(component.page ? { page: component.page } : {}),
  };
}

export function checkDesignConformance(input: CheckDesignConformanceInput): DesignConformanceReport {
  const now = input.now ?? (() => new Date());
  const maxIssues = input.maxIssues ?? DEFAULT_MAX_ISSUES;
  const maxBytes = input.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxElements = input.maxElements ?? DEFAULT_MAX_ELEMENTS;
  const maxDepth = input.maxDepth ?? DEFAULT_MAX_DEPTH;
  const sourceSha256 = createHash('sha256').update(input.html, 'utf8').digest('hex');
  const designSystem = {
    id: input.designSystem.id,
    ...(input.designSystem.title !== undefined ? { title: input.designSystem.title } : {}),
    digest: digestSources(input.sources),
  };
  const bytes = Buffer.byteLength(input.html, 'utf8');
  const skipped = (reason: 'too-large' | 'too-deep', facts: { elements?: number; depth?: number } = {}): DesignConformanceReport => ({
    version: 1,
    designSystem,
    ...(input.file ? { file: input.file } : {}),
    checkedAt: now().toISOString(),
    sourceSha256,
    summary: { ok: true, issueCount: 0, bySeverity: { error: 0, warning: 0, info: 0 }, byKind: {}, coverage: emptyCoverage() },
    issues: [],
    skipped: { reason, bytes, ...facts, maxBytes, maxElements, maxDepth },
  });
  if (bytes > maxBytes) return skipped('too-large');

  const { tokens, catalog, allowances } = input.prepared ?? prepareDesignConformanceSources(input.sources);
  const page = parsePage(input.html);
  const pageStats = page.stats();
  if (pageStats.elements > maxElements) return skipped('too-large', { elements: pageStats.elements, depth: pageStats.maxDepth });
  if (pageStats.maxDepth > maxDepth) return skipped('too-deep', { elements: pageStats.elements, depth: pageStats.maxDepth });
  const remBase = page.remBase;

  const pending: Pending[] = [];
  const coverage = emptyCoverage();
  const pageTokenDeclarations = new Map<string, { value: string; site: Site }>();
  const referencedTokens = new Map<string, Site>();
  // Where each custom property is consumed, so an issue on a `:root`
  // declaration can point at the elements that actually render it.
  const tokenUsages = new Map<string, Array<{ selector?: string; element?: PageElement }>>();
  const noteUsage = (ref: string, usage: { selector?: string; element?: PageElement }) => {
    const list = tokenUsages.get(ref) ?? [];
    if (list.length < MAX_ELEMENTS_PER_ISSUE) list.push(usage);
    tokenUsages.set(ref, list);
  };
  let sawAnyDeclaration = false;

  // One DOM query per distinct selector, and only for selectors that end up
  // in an issue — never per declaration.
  const selectorCache = new Map<string, { elements: DesignConformanceElementRef[]; elementCount: number }>();
  const locateSelector = (selector: string) => {
    const cached = selectorCache.get(selector);
    if (cached) return cached;
    if (selectorCache.size >= MAX_LOCATED_SELECTORS) return { elements: [], elementCount: 0 };
    const matched = page.select(selector);
    const located = { elements: matched.slice(0, MAX_ELEMENTS_PER_ISSUE).map((el) => page.elementRef(el)), elementCount: matched.length };
    selectorCache.set(selector, located);
    return located;
  };
  const ruleSite = (selector: string, source: DesignConformanceLocation['source'], property?: string): Site => ({
    location: { kind: 'rule', selector, ...(property ? { property } : {}), ...(source ? { source } : {}) },
    locate: () => locateSelector(selector),
  });
  // The element's selector is only built when the issue is reported.
  const elementSite = (kind: 'inline' | 'attribute' | 'element', element: PageElement, source: DesignConformanceLocation['source']): Site => ({
    location: { kind, ...(source ? { source } : {}) },
    locate: () => ({ elements: [page.elementRef(element)], elementCount: 1 }),
  });
  // Locating happens after sort + cap, so only reported issues touch the DOM.
  const push = (p: Pending): void => { pending.push(p); };
  /**
   * Elements that consume a custom property declared on `:root`: the rules
   * and inline styles that reference it, located lazily. With no consumer the
   * document element stands in, so the viewer still has something to outline.
   */
  const locateUsages = (name: string): { elements: DesignConformanceElementRef[]; elementCount: number } => {
    const usages = tokenUsages.get(name) ?? [];
    const elements: DesignConformanceElementRef[] = [];
    let count = 0;
    const seen = new Set<string>();
    for (const usage of usages) {
      const located = usage.selector ? locateSelector(usage.selector) : usage.element ? { elements: [page.elementRef(usage.element)], elementCount: 1 } : { elements: [], elementCount: 0 };
      count += located.elementCount;
      for (const ref of located.elements) {
        if (elements.length >= MAX_ELEMENTS_PER_ISSUE) break;
        if (seen.has(ref.selector)) continue;
        seen.add(ref.selector);
        elements.push(ref);
      }
    }
    if (elements.length === 0) {
      const html = locateSelector('html');
      return { elements: html.elements, elementCount: html.elementCount };
    }
    return { elements, elementCount: count };
  };
  const materialize = (p: Pending): DesignConformanceLocation => ({
    ...p.site.location,
    ...(p.property ? { property: p.property } : {}),
    ...p.site.locate(),
  });

  const lengths = (value: string) => lengthTerms(value, remBase);

  const colorIsSanctioned = (color: Rgba, key: string, prop: string): boolean => {
    if (tokens.colorsByKey.has(key) || allowances.colors.get(prop)?.has(key)) return true;
    // Rounding differences between hex and functional notations are not deviations.
    const nearest = nearestColorToken(tokens, color, colorDistance);
    if (nearest && nearest.distance <= COLOR_EQUIVALENCE_DISTANCE) return true;
    // A translucent tint of a palette colour derives from the palette, and
    // translucent black/white is a scrim or hairline, not a palette choice.
    if (color.a < 0.995) {
      const opaque = { ...color, a: 1 };
      if (tokens.colorsByKey.has(colorKey(opaque)) || isNeutralOverlay(color)) return true;
      const nearestOpaque = nearestColorToken(tokens, opaque, colorDistance);
      if (nearestOpaque && nearestOpaque.distance <= COLOR_EQUIVALENCE_DISTANCE) return true;
    }
    return false;
  };

  const checkColors = (prop: string, value: string, site: Site): void => {
    const seen = new Set<string>();
    for (const literal of extractColorLiterals(value)) {
      if (COLOR_PASSTHROUGH_KEYWORDS.has(literal.toLowerCase())) continue;
      const color = parseColor(literal);
      if (!color) continue;
      const key = colorKey(color);
      if (seen.has(key)) continue;
      seen.add(key);
      if (colorIsSanctioned(color, key, prop)) continue;
      const nearest = nearestColorToken(tokens, color, colorDistance);
      push({
        kind: 'token.color',
        detail: 'literal',
        severity: 'error',
        actual: literal,
        message: `Colour ${literal} is not in the design system${nearest ? `; closest token is ${nearest.token.name} (${formatColor(nearest.token.color!)})` : ''}.`,
        ...(nearest ? { suggestion: suggestionForToken(nearest.token, nearest.distance) } : {}),
        site,
        property: prop,
      });
    }
  };

  const checkLengths = (category: 'spacing' | 'radius' | 'font-size', prop: string, terms: Array<{ px: number; raw: string }>, site: Site): void => {
    const list = category === 'spacing' ? tokens.spacingTokens : category === 'radius' ? tokens.radiusTokens : tokens.fontSizeTokens;
    if (list.length === 0) return;
    const allowed = category === 'spacing' ? allowances.spacingPx : category === 'radius' ? allowances.radiusPx : allowances.fontSizePx;
    const seen = new Set<number>();
    for (const { px, raw } of terms) {
      const measured = category === 'spacing' ? Math.abs(px) : px;
      if (category === 'spacing' && measured < SPACING_MIN_PX) continue;
      if (category === 'radius' && (px <= 0 || px >= PILL_RADIUS_PX)) continue;
      if (seen.has(measured)) continue;
      seen.add(measured);
      if (list.some((t) => t.px === measured) || allowed.has(measured)) continue;
      const nearest = nearestLengthToken(list, measured);
      const kind: DesignConformanceIssueKind = category === 'spacing' ? 'token.spacing' : category === 'radius' ? 'token.radius' : 'token.typography';
      const noun = category === 'spacing' ? 'Spacing' : category === 'radius' ? 'Radius' : 'Font size';
      const scale = category === 'spacing' ? 'spacing token' : category === 'radius' ? 'radius token' : 'type-scale token';
      push({
        kind,
        detail: 'literal',
        severity: 'warning',
        actual: raw,
        message: `${noun} ${raw} matches no ${scale}${nearest ? `; closest is ${nearest.token.name} (${nearest.token.px}px)` : ''}.`,
        ...(nearest ? { suggestion: suggestionForToken(nearest.token, nearest.distance) } : {}),
        site,
        property: prop,
      });
    }
  };

  const checkFamily = (prop: string, value: string, refs: string[], isFontShorthand: boolean, site: Site): void => {
    if (tokens.fontFamilyTokens.length === 0) return;
    if (refs.some((ref) => tokens.tokens.get(ref)?.category === 'font-family')) return;
    const familyValue = isFontShorthand ? fontShorthandFamilyText(value) : value;
    const families = parseFontFamilies(familyValue).filter((f) => !GENERIC_FONT_FAMILIES.has(f) && !f.startsWith('var('));
    const primary = families[0];
    if (!primary) return;
    if (tokens.fontFamilies.has(primary) || allowances.families.has(primary)) return;
    const suggestion = preferredToken(tokens.fontFamilyTokens);
    push({
      kind: 'token.typography',
      detail: 'family',
      severity: 'warning',
      actual: primary,
      message: `Font family "${primary}" is not one of the design system's fonts; use ${suggestion.name}.`,
      suggestion: suggestionForToken(suggestion),
      site,
      property: prop,
    });
  };

  const checkValue = (property: string, value: string, site: Site, usage?: { selector?: string; element?: PageElement }): void => {
    const prop = property.toLowerCase();
    const category = classify(prop);
    const isFontShorthand = prop === 'font';
    const refs = extractVarReferences(value);
    for (const ref of refs) {
      if (!referencedTokens.has(ref)) referencedTokens.set(ref, site);
      if (usage) noteUsage(ref, usage);
    }
    if (category === 'other' && !isFontShorthand) return;
    sawAnyDeclaration = true;
    coverage.declarations.checked += 1;
    if (refs.some((ref) => tokens.tokens.has(ref))) coverage.declarations.tokenized += 1;

    if (category === 'color') checkColors(prop, value, site);
    else if (category === 'spacing' || category === 'radius' || category === 'font-size') checkLengths(category, prop, lengths(value), site);
    else if (isFontShorthand) {
      checkLengths('font-size', prop, fontShorthandSizes(value, remBase), site);
      checkFamily(prop, value, refs, true, site);
    } else if (category === 'font-family') checkFamily(prop, value, refs, false, site);
  };

  /**
   * A custom property the page defines itself (`--brand: #ff0000`,
   * `.card { --pad: 14px }`) is the main escape hatch from the palette:
   * `color: var(--brand)` would otherwise pass unexamined. Its value is judged
   * by shape — a colour as a colour, a length by what its name suggests.
   */
  const checkPageCustomProperty = (name: string, value: string, site: Site): void => {
    for (const ref of extractVarReferences(value)) if (!referencedTokens.has(ref)) referencedTokens.set(ref, site);
    if (tokens.tokens.has(name)) return;
    if (extractColorLiterals(value).length > 0) {
      sawAnyDeclaration = true;
      checkColors(name, value, site);
      return;
    }
    const category = categoryFromName(name);
    if (category === 'spacing' || category === 'radius' || category === 'font-size') checkLengths(category, name, lengths(value), site);
    else if (category === 'font-family') checkFamily(name, value, [], false, site);
  };

  // 1. <style> blocks.
  for (const block of page.styleBlocks) {
    let root: postcss.Root;
    try {
      root = postcss.parse(block.css);
    } catch {
      continue;
    }
    root.walkDecls((decl: Declaration) => {
      const rule = decl.parent;
      if (!rule || rule.type !== 'rule') return;
      const atRule = rule.parent;
      if (atRule && atRule.type === 'atrule' && /^(keyframes|-webkit-keyframes|font-face|page|counter-style)$/i.test((atRule as postcss.AtRule).name)) return;
      const selector = flattenedSelector(rule as Rule);
      const source = decl.source?.start ? page.positionAt(block.offset + decl.source.start.offset) : undefined;
      const scope = tokenScopeKind(selector);
      if (decl.prop.startsWith('--')) {
        const site: Site = scope !== null
          ? { location: { kind: 'rule' as const, selector, property: decl.prop, ...(source ? { source } : {}) }, locate: () => locateUsages(decl.prop) }
          : ruleSite(selector, source, decl.prop);
        if (scope === 'canonical' && !insideConditionalAtRule(rule as Rule)) {
          // The cascade's last declaration wins, so a `:root { --bg: red }`
          // appended after the pasted contract is what the page renders.
          pageTokenDeclarations.set(decl.prop, { value: decl.value.trim(), site });
        }
        // Variant scopes (`:root[lang]`, `@media`) are theme values and are
        // not overrides, but a page-defined custom property is still judged.
        checkPageCustomProperty(decl.prop, decl.value, site);
        return;
      }
      checkValue(decl.prop, decl.value, ruleSite(selector, source), { selector });
    });
  }

  // 2. Inline styles.
  for (const inline of page.inlineStyles) {
    let root: postcss.Root;
    try {
      root = postcss.parse(`a{${inline.css}}`);
    } catch {
      continue;
    }
    root.walkDecls((decl) => {
      // `a{` is two characters before the inline text starts.
      const source = inline.offset !== null && decl.source?.start ? page.positionAt(inline.offset + decl.source.start.offset - 2) : undefined;
      const site = elementSite('inline', inline.element, source);
      if (decl.prop.startsWith('--')) checkPageCustomProperty(decl.prop, decl.value, { ...site, location: { ...site.location, property: decl.prop } });
      else checkValue(decl.prop, decl.value, site, { element: inline.element });
    });
  }

  // 3. SVG presentation attributes.
  for (const attr of page.presentationAttributes) {
    checkValue(attr.name, attr.value, elementSite('attribute', attr.element, attr.position));
  }

  // 4. :root contract.
  if (tokens.tokens.size > 0 && sawAnyDeclaration) {
    const documentSite: Site = { location: { kind: 'document' }, locate: () => ({ elements: [], elementCount: 0 }) };
    const pageDeclaresDesignTokens = [...pageTokenDeclarations.keys()].some((name) => tokens.tokens.has(name));
    const referencedDesignTokens = [...referencedTokens.keys()].filter((name) => tokens.tokens.has(name));
    if (!pageDeclaresDesignTokens) {
      push({
        kind: 'contract.root-missing',
        detail: 'root-absent',
        severity: 'error',
        actual: referencedDesignTokens.join(', '),
        message: 'The page does not declare the design system\'s :root token block.',
        site: documentSite,
      });
    } else {
      const missing = referencedDesignTokens.filter((name) => !pageTokenDeclarations.has(name));
      if (missing.length > 0) {
        push({
          kind: 'contract.root-missing',
          detail: 'root-incomplete',
          severity: 'error',
          actual: missing.join(', '),
          message: `The page references ${missing.length} design token(s) its :root block does not declare: ${missing.join(', ')}.`,
          site: documentSite,
        });
      }
    }
    const declaredAnywhere = pageDeclaredCustomProperties(page);
    const undefinedTokens = [...referencedTokens.keys()].filter((name) => !tokens.tokens.has(name) && !pageTokenDeclarations.has(name) && !declaredAnywhere.has(name));
    if (undefinedTokens.length > 0) {
      push({
        kind: 'contract.root-missing',
        detail: 'undefined-token',
        severity: 'warning',
        actual: undefinedTokens.join(', '),
        message: `The page references ${undefinedTokens.length} custom propert${undefinedTokens.length === 1 ? 'y' : 'ies'} that nothing declares: ${undefinedTokens.join(', ')}.`,
        site: documentSite,
      });
    }
    // Overrides: a design token redefined with a different value.
    const pageDeclared = new Map<string, string>();
    for (const [name, entry] of pageTokenDeclarations) pageDeclared.set(name, entry.value);
    for (const [name, entry] of pageTokenDeclarations) {
      const token = tokens.tokens.get(name);
      if (!token || token.resolved === undefined) continue;
      const pageResolved = resolveWithin(name, pageDeclared, tokens);
      if (pageResolved === undefined || valuesEquivalent(pageResolved, token.resolved)) continue;
      if ([...(tokens.variants.get(name) ?? [])].some((variant) => valuesEquivalent(pageResolved, variant))) continue;
      const kind: DesignConformanceIssueKind | null =
        token.category === 'color' ? 'token.color'
        : token.category === 'spacing' ? 'token.spacing'
        : token.category === 'radius' ? 'token.radius'
        : token.category === 'font-size' || token.category === 'font-family' || token.category === 'line-height' ? 'token.typography'
        : null;
      if (!kind) continue;
      push({
        kind,
        detail: 'overridden',
        severity: 'warning',
        actual: entry.value,
        message: `${name} is redefined as ${entry.value}; the design system sets it to ${token.resolved}.`,
        suggestion: suggestionForToken(token),
        site: entry.site,
      });
    }
  }

  // 5. Components — one walk, ancestor classes carried down.
  if (catalog.hasComponents) {
    page.walkElements((element, ancestorClassSet) => {
      const classes = (element.attribs?.class ?? '').split(/\s+/).filter(Boolean);
      const annotation = element.attribs?.['data-od-component'];
      const match = matchElement(catalog, { tag: element.name, classes, ancestorClasses: ancestorClassSet, annotation, inputType: element.attribs?.type });
      if (match.kind === 'recognized') {
        coverage.components.recognized += 1;
        coverage.components.byComponent[match.component.key] = (coverage.components.byComponent[match.component.key] ?? 0) + 1;
        if (match.component.lib) coverage.components.byLib[match.component.lib] = (coverage.components.byLib[match.component.lib] ?? 0) + 1;
        return;
      }
      if (match.kind !== 'unknown') return;
      coverage.components.unknown += 1;
      const actual = `${element.name.toLowerCase()}${classes.map((c) => `.${c}`).join('')}`;
      const suggested = suggestComponent(catalog, { tag: element.name, classes, annotation });
      const message =
        match.detail === 'unregistered-annotation' ? `data-od-component="${match.annotation ?? ''}" names a component the design system does not declare.`
        : match.detail === 'custom-element' ? `<${element.name.toLowerCase()}> is not a design-system component.`
        : `This <${element.name.toLowerCase()}> uses none of the design system's component styles.`;
      push({
        kind: 'component.unknown',
        detail: match.detail,
        severity: match.detail === 'unstyled-control' ? 'error' : 'warning',
        actual,
        message,
        ...(suggested ? { suggestion: { component: componentRef(suggested) } } : {}),
        site: elementSite('element', element, page.elementSource(element)),
      });
    });
  }

  coverage.declarations.ratio = coverage.declarations.checked === 0 ? 0 : Math.round((coverage.declarations.tokenized / coverage.declarations.checked) * 1000) / 1000;

  pending.sort((a, b) =>
    SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]
    || (a.site.location.source?.line ?? Number.MAX_SAFE_INTEGER) - (b.site.location.source?.line ?? Number.MAX_SAFE_INTEGER)
    || (a.site.location.source?.column ?? 0) - (b.site.location.source?.column ?? 0));

  const bySeverity: Record<DesignConformanceSeverity, number> = { error: 0, warning: 0, info: 0 };
  const byKind: Partial<Record<DesignConformanceIssueKind, number>> = {};
  for (const p of pending) {
    bySeverity[p.severity] += 1;
    byKind[p.kind] = (byKind[p.kind] ?? 0) + 1;
  }
  const issues: DesignConformanceIssue[] = pending.slice(0, maxIssues).map((p) => {
    const { site: _site, property: _property, ...rest } = p;
    const location = materialize(p);
    return { id: issueId(p, location), ...rest, location };
  });

  return {
    version: 1,
    designSystem,
    ...(input.file ? { file: input.file } : {}),
    checkedAt: now().toISOString(),
    sourceSha256,
    summary: {
      ok: bySeverity.error === 0,
      issueCount: pending.length,
      bySeverity,
      byKind,
      coverage,
    },
    issues,
    ...(pending.length > issues.length ? { truncated: true } : {}),
  };
}

function isNeutralOverlay(color: { r: number; g: number; b: number; a: number }): boolean {
  const neutral = (color.r === color.g && color.g === color.b) && (color.r <= 16 || color.r >= 239);
  return neutral && color.a < 0.995;
}

/**
 * Every custom property the page declares anywhere (non-root scopes like
 * `.card { --pad: 8px }`, inline styles), collected in one pass so checking
 * N references costs O(N), not N regex scans of the stylesheet.
 */
function pageDeclaredCustomProperties(page: PageModel): Set<string> {
  const names = new Set<string>();
  const re = /(--[A-Za-z0-9_-]+)\s*:/g;
  const scan = (css: string) => {
    let m: RegExpExecArray | null;
    re.lastIndex = 0;
    while ((m = re.exec(css)) !== null) names.add(m[1]!);
  };
  for (const block of page.styleBlocks) scan(block.css);
  for (const inline of page.inlineStyles) scan(inline.css);
  return names;
}

function resolveWithin(name: string, declared: Map<string, string>, tokens: TokenTable, seen = new Set<string>()): string | undefined {
  const raw = declared.get(name);
  if (raw === undefined || seen.has(name)) return undefined;
  seen.add(name);
  const m = /^var\(\s*(--[A-Za-z0-9_-]+)\s*(?:,\s*(.*))?\)$/s.exec(raw.trim());
  if (!m) return raw.trim();
  return resolveWithin(m[1]!, declared, tokens, seen) ?? tokens.tokens.get(m[1]!)?.resolved ?? m[2]?.trim();
}

function valuesEquivalent(a: string, b: string): boolean {
  const ca = parseColor(a);
  const cb = parseColor(b);
  if (ca && cb) return colorsEquivalent(ca, cb);
  const la = parseLengthPx(a);
  const lb = parseLengthPx(b);
  if (la && lb) return la.px === lb.px;
  return normalizeListValue(a) === normalizeListValue(b);
}

/** `"Inter",sans-serif` and `Inter, sans-serif` are the same font stack. */
function normalizeListValue(value: string): string {
  return value
    .replace(/["']/g, '')
    .split(',')
    .map((part) => part.replace(/\s+/g, ' ').trim().toLowerCase())
    .filter(Boolean)
    .join(', ');
}

export type { ComponentCatalog, TokenTable };
export { readRootTokenDeclarations };
