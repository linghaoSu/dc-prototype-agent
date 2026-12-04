/**
 * Page model for the conformance checker: parses an HTML page with source
 * positions, exposes its `<style>` blocks, inline `style=""` declarations,
 * SVG presentation attributes, and an element reference builder that prefers
 * `data-od-id` and otherwise yields a structural selector + source position.
 */

import { load as loadHtml, type CheerioAPI } from 'cheerio';
import type { DesignConformanceElementRef, DesignConformanceSourcePosition } from '@open-design/contracts';

// Cheerio 1.x does not re-export `domhandler`'s node types and importing the
// package directly would punch through the daemon's dependency boundary, so
// the element type is derived from the API surface (same as qa/cta-hierarchy).
type CheerioCollection = ReturnType<CheerioAPI>;
type AnyNode = CheerioCollection extends ArrayLike<infer N> ? N : never;
/** A tag node: has `name`, `attribs`, `children`, `parent`. */
export type PageElement = Extract<AnyNode, { name: string; attribs: Record<string, string> }>;
type Element = PageElement;

export interface StyleBlock {
  css: string;
  /** Absolute offset of the CSS text inside the page. */
  offset: number;
}

export interface InlineStyle {
  element: Element;
  css: string;
  /** Absolute offset of the attribute value inside the page (best effort). */
  offset: number | null;
}

export interface PresentationAttribute {
  element: Element;
  name: string;
  value: string;
  position: DesignConformanceSourcePosition | undefined;
}

export interface PageModel {
  $: CheerioAPI;
  html: string;
  styleBlocks: StyleBlock[];
  inlineStyles: InlineStyle[];
  presentationAttributes: PresentationAttribute[];
  positionAt(offset: number): DesignConformanceSourcePosition;
  elementRef(element: Element): DesignConformanceElementRef;
  /** Elements a rule selector applies to; pseudo-classes/elements are stripped first. */
  select(selector: string): Element[];
  /**
   * One top-down walk over the document's elements (head content and
   * script/style skipped), calling `visit` with the element and the class
   * names of all its ancestors. This is the only per-element traversal the
   * checker does, so a deeply nested page costs O(N), not O(N × depth).
   */
  walkElements(visit: (element: Element, ancestorClasses: ReadonlySet<string>, depth: number) => void): void;
  /** Element count and deepest nesting (for the size caps), from one walk. */
  stats(): { elements: number; maxDepth: number };
  /** Start-tag position only — cheap, unlike `elementRef`'s selector. */
  elementSource(element: Element): DesignConformanceSourcePosition | undefined;
  /** The page's root font size in px from `html { font-size }` / `:root`, default 16. */
  remBase: number;
}

type SourceLocation = {
  startOffset?: number;
  startTag?: { startOffset?: number; endOffset?: number };
  attrs?: Record<string, { startOffset?: number; endOffset?: number }>;
};

const PRESENTATION_COLOR_ATTRS = ['fill', 'stroke', 'stop-color', 'flood-color', 'lighting-color'];
const SKIPPED_ELEMENTS = new Set(['script', 'style', 'head', 'meta', 'link', 'title', 'noscript', 'template']);

function buildLineIndex(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

function positionFor(lineStarts: number[], offset: number): DesignConformanceSourcePosition {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, column: offset - lineStarts[lo]! + 1 };
}

/**
 * Flatten a CSS-nesting selector against its ancestors: `& .y` under `.x`
 * becomes `.x .y`; a nested selector without `&` is a descendant of its parent.
 * `parents` is ordered outermost first.
 */
export function resolveNestedSelector(selector: string, parents: readonly string[]): string {
  let resolved = selector;
  for (let i = parents.length - 1; i >= 0; i -= 1) {
    const parent = parents[i]!;
    const parentList = parent.split(',').map((p) => p.trim()).filter(Boolean);
    const own = resolved.split(',').map((p) => p.trim()).filter(Boolean);
    const combined: string[] = [];
    for (const parentPart of parentList) {
      for (const part of own) {
        combined.push(part.includes('&') ? part.replace(/&/g, parentPart) : `${parentPart} ${part}`);
      }
    }
    resolved = combined.join(', ');
  }
  return resolved.replace(/&/g, '');
}

/** Strip pseudo-classes/elements the static matcher cannot evaluate (`:hover`, `::after`). */
export function matchableSelector(selector: string): string | null {
  const parts = selector
    .split(',')
    .map((part) =>
      part
        .replace(/::[a-zA-Z-]+(\([^)]*\))?/g, '')
        .replace(/:(hover|focus|focus-visible|focus-within|active|visited|link|checked|disabled|enabled|placeholder-shown|target|empty|indeterminate|invalid|valid|required|optional|read-only|read-write|default|fullscreen|host|defined|before|after)\b(\([^)]*\))?/g, '')
        .trim()
        .replace(/[\s>+~]+$/, '')
        .trim(),
    )
    .filter((part) => part.length > 0 && !/^[>+~]/.test(part));
  if (parts.length === 0) return null;
  return parts.join(', ');
}

// Element → index among its element siblings, computed once per parent so
// locating N elements under one parent is O(N), not O(N²).
const siblingIndexCache = new WeakMap<object, Map<Element, number>>();

function siblingIndex(parent: Element, child: Element): { index: number; count: number } {
  let indexes = siblingIndexCache.get(parent);
  if (!indexes) {
    indexes = new Map<Element, number>();
    let i = 0;
    for (const node of parent.children as AnyNode[]) {
      if (node.type === 'tag') indexes.set(node as Element, i++);
    }
    siblingIndexCache.set(parent, indexes);
  }
  return { index: indexes.get(child) ?? -1, count: indexes.size };
}

// Each element's structural selector is derived from its parent's, so a page
// of N elements costs O(N) total instead of O(N × depth).
const structuralSelectorCache = new WeakMap<object, string>();

function structuralSelector(_$: CheerioAPI, element: Element): string {
  const cached = structuralSelectorCache.get(element);
  if (cached !== undefined) return cached;
  const tag = element.name.toLowerCase();
  let own: string;
  let terminal = false;
  const id = element.attribs?.id;
  if (tag === 'html' || tag === 'body') {
    own = tag;
    terminal = true;
  } else if (id && /^[A-Za-z][\w-]*$/.test(id)) {
    own = `${tag}#${id}`;
    terminal = true;
  } else {
    const parent = element.parent as Element | null;
    const { index, count } = parent && parent.type === 'tag' ? siblingIndex(parent, element) : { index: -1, count: 0 };
    own = count > 1 && index >= 0 ? `${tag}:nth-child(${index + 1})` : tag;
  }
  const parent = element.parent as Element | null;
  const selector = terminal || !parent || parent.type !== 'tag'
    ? own
    : `${structuralSelector(_$, parent)} > ${own}`;
  structuralSelectorCache.set(element, selector);
  return selector;
}

export function parsePage(html: string): PageModel {
  const $ = loadHtml(html, { sourceCodeLocationInfo: true });
  const lineStarts = buildLineIndex(html);
  const positionAt = (offset: number) => positionFor(lineStarts, offset);

  const styleBlocks: StyleBlock[] = [];
  $('style').each((_, el) => {
    const text = $(el).text();
    if (!text.trim()) return;
    const child = (el.children as AnyNode[])[0] as (AnyNode & { sourceCodeLocation?: SourceLocation }) | undefined;
    const loc = (el as Element & { sourceCodeLocation?: SourceLocation }).sourceCodeLocation;
    const offset = child?.sourceCodeLocation?.startOffset ?? loc?.startTag?.endOffset ?? 0;
    styleBlocks.push({ css: text, offset });
  });

  const inlineStyles: InlineStyle[] = [];
  const presentationAttributes: PresentationAttribute[] = [];
  $('[style], [fill], [stroke], [stop-color], [flood-color], [lighting-color]').each((_, el) => {
    const loc = (el as Element & { sourceCodeLocation?: SourceLocation }).sourceCodeLocation;
    const style = el.attribs?.style;
    if (style && style.trim()) {
      const attrStart = loc?.attrs?.style?.startOffset;
      let offset: number | null = null;
      if (attrStart !== undefined) {
        const slice = html.slice(attrStart, loc?.attrs?.style?.endOffset ?? attrStart);
        const quote = slice.search(/["']/);
        offset = quote >= 0 ? attrStart + quote + 1 : attrStart;
      }
      inlineStyles.push({ element: el, css: style, offset });
    }
    for (const name of PRESENTATION_COLOR_ATTRS) {
      const value = el.attribs?.[name];
      if (!value) continue;
      const attrStart = loc?.attrs?.[name]?.startOffset;
      presentationAttributes.push({ element: el, name, value, position: attrStart !== undefined ? positionAt(attrStart) : undefined });
    }
  });

  const refCache = new WeakMap<Element, DesignConformanceElementRef>();
  const elementRef = (element: Element): DesignConformanceElementRef => {
    const cached = refCache.get(element);
    if (cached) return cached;
    const loc = (element as Element & { sourceCodeLocation?: SourceLocation }).sourceCodeLocation;
    const odId = element.attribs?.['data-od-id'];
    const component = element.attribs?.['data-od-component'];
    const ref: DesignConformanceElementRef = {
      tag: element.name.toLowerCase(),
      selector: odId ? `[data-od-id="${odId.replace(/"/g, '\\"')}"]` : structuralSelector($, element),
      ...(odId ? { odId } : {}),
      ...(component ? { component } : {}),
      ...(loc?.startOffset !== undefined ? { source: positionAt(loc.startOffset) } : {}),
    };
    refCache.set(element, ref);
    return ref;
  };

  const select = (selector: string): Element[] => {
    const matchable = matchableSelector(selector);
    if (!matchable) return [];
    try {
      return $(matchable).toArray().filter((el): el is Element => el.type === 'tag' && !SKIPPED_ELEMENTS.has((el as Element).name.toLowerCase()));
    } catch {
      return [];
    }
  };

  const elementSource = (element: Element): DesignConformanceSourcePosition | undefined => {
    const loc = (element as Element & { sourceCodeLocation?: SourceLocation }).sourceCodeLocation;
    return loc?.startOffset !== undefined ? positionAt(loc.startOffset) : undefined;
  };

  const roots = (): Element[] => $.root().children().toArray().filter((n): n is Element => n.type === 'tag');

  const walkElements: PageModel['walkElements'] = (visit) => {
    // Iterative DFS with an explicit stack: recursion would overflow on the
    // deeply nested pages this guards against.
    const ancestorCounts = new Map<string, number>();
    const ancestorSet = new Set<string>();
    const add = (classes: string[]) => { for (const c of classes) { ancestorCounts.set(c, (ancestorCounts.get(c) ?? 0) + 1); ancestorSet.add(c); } };
    const remove = (classes: string[]) => { for (const c of classes) { const n = (ancestorCounts.get(c) ?? 1) - 1; if (n <= 0) { ancestorCounts.delete(c); ancestorSet.delete(c); } else ancestorCounts.set(c, n); } };
    type Frame = { element: Element; depth: number; classes: string[]; entered: boolean };
    const stack: Frame[] = roots().reverse().map((element) => ({ element, depth: 0, classes: [], entered: false }));
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      if (frame.entered) {
        stack.pop();
        remove(frame.classes);
        continue;
      }
      frame.entered = true;
      const tag = frame.element.name.toLowerCase();
      if (SKIPPED_ELEMENTS.has(tag)) {
        stack.pop();
        continue;
      }
      visit(frame.element, ancestorSet, frame.depth);
      frame.classes = (frame.element.attribs?.class ?? '').split(/\s+/).filter(Boolean);
      add(frame.classes);
      const children = (frame.element.children as AnyNode[]).filter((n): n is Element => n.type === 'tag');
      for (let i = children.length - 1; i >= 0; i -= 1) stack.push({ element: children[i]!, depth: frame.depth + 1, classes: [], entered: false });
    }
  };

  const stats = (): { elements: number; maxDepth: number } => {
    let elements = 0;
    let maxDepth = 0;
    const stack: Array<{ element: Element; depth: number }> = roots().map((element) => ({ element, depth: 0 }));
    while (stack.length > 0) {
      const { element, depth } = stack.pop()!;
      elements += 1;
      if (depth > maxDepth) maxDepth = depth;
      for (const child of element.children as AnyNode[]) if (child.type === 'tag') stack.push({ element: child as Element, depth: depth + 1 });
    }
    return { elements, maxDepth };
  };
  const remBase = rootFontSizePx(styleBlocks);

  return { $, html, styleBlocks, inlineStyles, presentationAttributes, positionAt, elementRef, elementSource, select, walkElements, stats, remBase };
}

/** `html { font-size: 62.5% }` / `html { font-size: 10px }` change what `rem` means on this page. */
function rootFontSizePx(blocks: StyleBlock[]): number {
  let base = 16;
  for (const block of blocks) {
    const re = /(?:^|[}\s,])(?:html|:root)\s*\{([^}]*)\}/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(block.css)) !== null) {
      const decl = /font-size\s*:\s*([^;}]+)/i.exec(m[1]!);
      if (!decl) continue;
      const value = decl[1]!.trim().toLowerCase();
      const px = /^(\d*\.?\d+)px$/.exec(value);
      const pct = /^(\d*\.?\d+)%$/.exec(value);
      if (px) base = Number(px[1]);
      else if (pct) base = (Number(pct[1]) / 100) * 16;
    }
  }
  return Number.isFinite(base) && base > 0 ? base : 16;
}
