/**
 * Component catalogue for the conformance checker.
 *
 * Two manifest dialects feed it:
 *  - the bundled `design-systems/*` shape (`groups[]` with `classes`,
 *    `selectors`, `elements`), and
 *  - the Design Loom organisation shape (`components[]` with `name`, `tag`,
 *    `lib`, `fixture`, `page`, `spec`), where each component's class
 *    vocabulary is mined from the `data-od-id="<fixture>"` subtree of
 *    `components.html`.
 *
 * The catalogue answers two questions about an element: "which design-system
 * component is this?" (by annotation, tag, or a distinctive class) and "is
 * this a component-looking thing that uses none of our vocabulary?".
 */

import { load as loadHtml, type CheerioAPI } from 'cheerio';
import postcss from 'postcss';

export interface CatalogComponent {
  /** `lib/name` when the catalogue names a lib, else `name`. */
  key: string;
  name: string;
  lib?: string;
  /** Custom-element tag or framework tag (`dao-button`). */
  tag?: string;
  page?: string;
  /** Human label from the manifest (`Buttons and calls to action`). */
  label?: string;
  /** Class names that identify an instance of this component. */
  classes: Set<string>;
  /** HTML element names the component is rendered with (`button`, `input`). */
  elements: Set<string>;
}

export interface ComponentCatalog {
  components: CatalogComponent[];
  byKey: Map<string, CatalogComponent>;
  byName: Map<string, CatalogComponent[]>;
  byTag: Map<string, CatalogComponent>;
  /** Classes that belong to exactly one component. */
  distinctiveClasses: Map<string, CatalogComponent>;
  /** Every class the design system's fixture or manifest uses. */
  vocabulary: Set<string>;
  /** Custom-element prefixes (`dao`) derived from the components' tags. */
  tagPrefixes: Set<string>;
  /** Element names that some catalogue component covers (`button`, `input`, `table`). */
  coveredElements: Set<string>;
  /** Control tag → ancestor classes whose descendant rules style it (`input` → {`field`, `search-wrap`}). */
  descendantControls: Map<string, Set<string>>;
  /** Control tags the design system styles bare (`input { … }`), so every instance is covered. */
  bareStyledControls: Set<string>;
  /** True when the design system declares any components at all. */
  hasComponents: boolean;
}

type ManifestGroup = {
  id?: unknown;
  label?: unknown;
  classes?: unknown;
  selectors?: unknown;
  elements?: unknown;
};

type ManifestComponent = {
  name?: unknown;
  tag?: unknown;
  lib?: unknown;
  fixture?: unknown;
  page?: unknown;
  classes?: unknown;
  selectors?: unknown;
};

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.length > 0) : [];

/** `.btn-primary:hover`, `.field input` → `['btn-primary']`, `['field']` (+ element `input`). */
function classesFromSelector(selector: string): { classes: string[]; elements: string[] } {
  const classes = new Set<string>();
  const elements = new Set<string>();
  for (const part of selector.split(/\s*[\s>+~]\s*/)) {
    const compound = part.replace(/::?[a-zA-Z-]+(\([^)]*\))?/g, '');
    const classMatches = compound.match(/\.([A-Za-z_][\w-]*)/g) ?? [];
    for (const m of classMatches) classes.add(m.slice(1));
    const tag = /^([a-zA-Z][\w-]*)/.exec(compound);
    if (tag && !['html', 'body'].includes(tag[1]!.toLowerCase())) elements.add(tag[1]!.toLowerCase());
  }
  return { classes: [...classes], elements: [...elements] };
}

/** Elements `<button>`, `<input>`… that must be a design-system component when the catalogue covers them. */
export const CONTROL_ELEMENTS = new Set(['button', 'input', 'select', 'textarea', 'table', 'dialog', 'progress', 'meter']);

const SVG_HYPHEN_TAGS = new Set(['font-face', 'font-face-src', 'font-face-uri', 'font-face-format', 'font-face-name', 'missing-glyph', 'color-profile', 'annotation-xml']);

export function isCustomElementTag(tag: string): boolean {
  return tag.includes('-') && !SVG_HYPHEN_TAGS.has(tag);
}

function classCountsInFixtureSubtree($: CheerioAPI, anchorId: string): Map<string, number> {
  const out = new Map<string, number>();
  const roots = $(`[data-od-id="${anchorId.replace(/"/g, '\\"')}"]`);
  roots.each((_, root) => {
    for (const el of [root, ...$(root).find('*').toArray()]) {
      const cls = $(el).attr('class');
      if (!cls) continue;
      for (const c of cls.split(/\s+/)) if (c) out.set(c, (out.get(c) ?? 0) + 1);
    }
  });
  return out;
}

function classesInFixtureSubtree($: CheerioAPI, anchorId: string): Set<string> {
  return new Set(classCountsInFixtureSubtree($, anchorId).keys());
}

/**
 * Descendant-selector coverage mined from CSS: `.field input` means an
 * `<input>` under `.field` is styled by the design system even without a
 * class of its own. Returns tag → ancestor classes.
 */
function descendantControlsFromCss(css: string, into: Map<string, Set<string>>, bare: Set<string>): void {
  let root: postcss.Root;
  try {
    root = postcss.parse(css);
  } catch {
    return;
  }
  root.walkRules((rule) => {
    for (const part of rule.selector.split(',')) {
      const compounds = part.trim().split(/\s*[\s>]\s*/).filter(Boolean);
      if (compounds.length === 0) continue;
      if (compounds.length === 1) {
        // `input { … }` / `button:focus { … }`: the design system styles the
        // bare element, so every such element is covered.
        const only = compounds[0]!.replace(/::?[a-zA-Z-]+(\([^)]*\))?/g, '').replace(/\[[^\]]*\]/g, '');
        const bareTag = /^([a-zA-Z][\w-]*)$/.exec(only)?.[1]?.toLowerCase();
        if (bareTag && CONTROL_ELEMENTS.has(bareTag)) bare.add(bareTag);
        continue;
      }
      const last = compounds[compounds.length - 1]!.replace(/::?[a-zA-Z-]+(\([^)]*\))?/g, '').replace(/\[[^\]]*\]/g, '');
      const tag = /^([a-zA-Z][\w-]*)$/.exec(last)?.[1]?.toLowerCase();
      if (!tag || !CONTROL_ELEMENTS.has(tag)) continue;
      for (const ancestor of compounds.slice(0, -1)) {
        for (const m of ancestor.match(/\.([A-Za-z_][\w-]*)/g) ?? []) {
          const set = into.get(tag) ?? new Set<string>();
          set.add(m.slice(1));
          into.set(tag, set);
        }
      }
    }
  });
}

function allFixtureClasses($: CheerioAPI): Set<string> {
  const out = new Set<string>();
  $('[class]').each((_, el) => {
    for (const c of ($(el).attr('class') ?? '').split(/\s+/)) if (c) out.add(c);
  });
  return out;
}

function fixtureChromeClasses($: CheerioAPI, anchors: Set<string>): Set<string> {
  // Classes used by elements outside every fixture anchor: the fixture's own
  // layout chrome (rows, labels, spec notes), never a component identity.
  const inside = new Set<string>();
  for (const anchor of anchors) for (const c of classesInFixtureSubtree($, anchor)) inside.add(c);
  const outside = new Set<string>();
  $('[class]').each((_, el) => {
    if ($(el).closest('[data-od-id]').length > 0 && anchors.size > 0) {
      const id = $(el).closest('[data-od-id]').attr('data-od-id') ?? '';
      if (anchors.has(id)) return;
    }
    for (const c of ($(el).attr('class') ?? '').split(/\s+/)) if (c && !inside.has(c)) outside.add(c);
  });
  return outside;
}

export function buildComponentCatalog(componentsManifestJson: string | undefined, componentsHtml: string | undefined): ComponentCatalog {
  const components: CatalogComponent[] = [];
  let manifest: { groups?: unknown; components?: unknown } = {};
  if (componentsManifestJson) {
    try {
      manifest = JSON.parse(componentsManifestJson) as typeof manifest;
    } catch {
      manifest = {};
    }
  }
  const $ = componentsHtml ? loadHtml(componentsHtml) : null;

  const entries = Array.isArray(manifest.components) ? (manifest.components as ManifestComponent[]) : [];
  const anchors = new Set<string>();
  for (const entry of entries) if (typeof entry.fixture === 'string' && entry.fixture) anchors.add(entry.fixture);
  const chrome = $ ? fixtureChromeClasses($, anchors) : new Set<string>();
  // A class is owned by the fixture anchor holding most of its occurrences,
  // provided that anchor holds at least half of them; `btn` inside a dialog
  // footer still belongs to the button fixture, while a class spread evenly
  // across fixtures (the fixture's `card` wrapper) belongs to nobody.
  const anchorClassCounts = new Map<string, Map<string, number>>();
  const classTotals = new Map<string, number>();
  if ($) {
    for (const anchor of anchors) {
      const counts = classCountsInFixtureSubtree($, anchor);
      anchorClassCounts.set(anchor, counts);
      for (const [c, n] of counts) classTotals.set(c, (classTotals.get(c) ?? 0) + n);
    }
  }
  const ownedByAnchor = (anchor: string, c: string): boolean => {
    const mine = anchorClassCounts.get(anchor)?.get(c) ?? 0;
    const total = classTotals.get(c) ?? 0;
    if (mine === 0 || total === 0) return false;
    if (mine * 2 < total) return false;
    for (const [other, counts] of anchorClassCounts) {
      if (other !== anchor && (counts.get(c) ?? 0) >= mine) return false;
    }
    return true;
  };
  const descendantControls = new Map<string, Set<string>>();
  const bareStyledControls = new Set<string>();
  if ($) $('style').each((_, el) => descendantControlsFromCss($(el).text(), descendantControls, bareStyledControls));

  for (const entry of entries) {
    if (typeof entry.name !== 'string' || entry.name.length === 0) continue;
    const lib = typeof entry.lib === 'string' && entry.lib.length > 0 ? entry.lib : undefined;
    const tag = typeof entry.tag === 'string' && /^[a-z][\w-]*$/i.test(entry.tag) ? entry.tag.toLowerCase() : undefined;
    const component: CatalogComponent = {
      key: lib ? `${lib}/${entry.name}` : entry.name,
      name: entry.name,
      ...(lib ? { lib } : {}),
      ...(tag ? { tag } : {}),
      ...(typeof entry.page === 'string' && entry.page ? { page: entry.page } : {}),
      classes: new Set<string>(),
      elements: new Set<string>(),
    };
    if (tag) component.classes.add(tag);
    for (const c of strings(entry.classes)) component.classes.add(c);
    for (const sel of strings(entry.selectors)) {
      const parsed = classesFromSelector(sel);
      for (const c of parsed.classes) component.classes.add(c);
      for (const e of parsed.elements) component.elements.add(e);
    }
    if ($ && typeof entry.fixture === 'string' && entry.fixture) {
      for (const c of classesInFixtureSubtree($, entry.fixture)) if (!chrome.has(c) && ownedByAnchor(entry.fixture, c)) component.classes.add(c);
    }
    if (CONTROL_ELEMENTS.has(entry.name.toLowerCase())) component.elements.add(entry.name.toLowerCase());
    components.push(component);
  }

  const groups = Array.isArray(manifest.groups) ? (manifest.groups as ManifestGroup[]) : [];
  for (const group of groups) {
    if (typeof group.id !== 'string' || group.id.length === 0) continue;
    const classes = strings(group.classes);
    const selectors = strings(group.selectors);
    const elements = strings(group.elements);
    if (classes.length === 0 && selectors.length === 0 && elements.length === 0) continue;
    const component: CatalogComponent = {
      key: group.id,
      name: group.id,
      ...(typeof group.label === 'string' && group.label ? { label: group.label } : {}),
      classes: new Set(classes),
      elements: new Set(elements.map((e) => e.toLowerCase())),
    };
    for (const sel of selectors) {
      const parsed = classesFromSelector(sel);
      for (const c of parsed.classes) component.classes.add(c);
      for (const e of parsed.elements) component.elements.add(e);
    }
    descendantControlsFromCss(`${selectors.join(',\n')} {}`, descendantControls, bareStyledControls);
    components.push(component);
  }

  const byKey = new Map<string, CatalogComponent>();
  const byName = new Map<string, CatalogComponent[]>();
  const byTag = new Map<string, CatalogComponent>();
  const classOwners = new Map<string, Set<CatalogComponent>>();
  const vocabulary = new Set<string>();
  const tagPrefixes = new Set<string>();
  const coveredElements = new Set<string>();
  for (const component of components) {
    byKey.set(component.key, component);
    const list = byName.get(component.name) ?? [];
    list.push(component);
    byName.set(component.name, list);
    if (component.tag) {
      byTag.set(component.tag, component);
      const prefix = component.tag.split('-')[0];
      if (prefix && component.tag.includes('-')) tagPrefixes.add(prefix);
    }
    for (const c of component.classes) {
      vocabulary.add(c);
      const owners = classOwners.get(c) ?? new Set();
      owners.add(component);
      classOwners.set(c, owners);
    }
    for (const e of component.elements) coveredElements.add(e);
  }
  if ($) for (const c of allFixtureClasses($)) vocabulary.add(c);
  const distinctiveClasses = new Map<string, CatalogComponent>();
  for (const [c, owners] of classOwners) {
    if (owners.size === 1) distinctiveClasses.set(c, [...owners][0]!);
  }
  return {
    components,
    byKey,
    byName,
    byTag,
    distinctiveClasses,
    vocabulary,
    tagPrefixes,
    coveredElements,
    descendantControls,
    bareStyledControls,
    hasComponents: components.length > 0,
  };
}

export type ComponentMatch =
  | { kind: 'recognized'; component: CatalogComponent; via: 'annotation' | 'tag' | 'class' }
  | { kind: 'unknown'; detail: 'custom-element' | 'unregistered-annotation' | 'unstyled-control'; annotation?: string }
  | { kind: 'none' };

/** Classify one element against the catalogue. `classes` are the element's class names. */
export function matchElement(
  catalog: ComponentCatalog,
  input: { tag: string; classes: string[]; ancestorClasses?: Iterable<string>; annotation?: string | undefined; inputType?: string | undefined },
): ComponentMatch {
  if (!catalog.hasComponents) return { kind: 'none' };
  const tag = input.tag.toLowerCase();
  if (input.annotation) {
    const annotation = input.annotation.trim();
    const slash = annotation.indexOf('/');
    const lib = slash > 0 ? annotation.slice(0, slash) : undefined;
    const name = slash > 0 ? annotation.slice(slash + 1) : annotation;
    const byKey = catalog.byKey.get(annotation);
    if (byKey) return { kind: 'recognized', component: byKey, via: 'annotation' };
    const candidates = catalog.byName.get(name) ?? [];
    const match = candidates.find((c) => !lib || c.lib === lib) ?? (lib ? undefined : candidates[0]);
    if (match) return { kind: 'recognized', component: match, via: 'annotation' };
    return { kind: 'unknown', detail: 'unregistered-annotation', annotation };
  }
  if (isCustomElementTag(tag)) {
    const byTag = catalog.byTag.get(tag);
    if (byTag) return { kind: 'recognized', component: byTag, via: 'tag' };
    return { kind: 'unknown', detail: 'custom-element' };
  }
  for (const c of input.classes) {
    const byClass = catalog.distinctiveClasses.get(c);
    if (byClass) return { kind: 'recognized', component: byClass, via: 'class' };
  }
  if (CONTROL_ELEMENTS.has(tag) && catalog.coveredElements.has(tag)) {
    if (tag === 'input' && (input.inputType ?? '').toLowerCase() === 'hidden') return { kind: 'none' };
    if (catalog.bareStyledControls.has(tag)) return { kind: 'none' };
    // A `<input>` inside `.field` is styled by the catalogue's `.field input`
    // rule, so an ancestor named by such a descendant rule covers the control.
    const coveringAncestors = catalog.descendantControls.get(tag);
    const usesVocabulary = input.classes.some((c) => catalog.vocabulary.has(c))
      || (coveringAncestors !== undefined && Array.from(input.ancestorClasses ?? []).some((c) => coveringAncestors.has(c)));
    if (!usesVocabulary) return { kind: 'unknown', detail: 'unstyled-control' };
  }
  return { kind: 'none' };
}

/** Best catalogue suggestion for an unknown element: same element kind, else a name/tag that shares a word. */
export function suggestComponent(catalog: ComponentCatalog, input: { tag: string; classes: string[]; annotation?: string | undefined }): CatalogComponent | null {
  const tag = input.tag.toLowerCase();
  const words = new Set<string>();
  for (const c of input.classes) for (const w of c.toLowerCase().split(/[-_]/)) if (w.length > 2) words.add(w);
  if (input.annotation) for (const w of input.annotation.toLowerCase().split(/[-_/]/)) if (w.length > 2) words.add(w);
  if (isCustomElementTag(tag)) for (const w of tag.split('-').slice(1)) if (w.length > 2) words.add(w);
  let best: CatalogComponent | null = null;
  let bestScore = 0;
  for (const component of catalog.components) {
    let score = 0;
    if (component.elements.has(tag)) score += 3;
    const nameWords = `${component.name} ${component.tag ?? ''} ${component.label ?? ''}`.toLowerCase().split(/[^a-z0-9]+/);
    for (const w of nameWords) if (words.has(w)) score += 2;
    if (score > bestScore) {
      best = component;
      bestScore = score;
    }
  }
  return best;
}
