import type {
  ComponentManifestComponent,
  ComponentManifestGroup,
  ComponentManifestLib,
  ComponentsManifest,
} from './components-manifest.js';
import { isComponentManifestHttpUrl } from './components-manifest-lint.js';

/**
 * The designer-facing view of a design system's components: one entry per
 * component the host can point at with `data-od-component="<lib>/<name>"`.
 *
 * A refined manifest (one that carries `components[]`) yields one entry per
 * component. A derived-only manifest (the bundled catalog) has no component
 * names, so the present groups stand in: `lib` is the brand id and `name` is
 * the group id. Either way the `ref` is what prompts ask the model to write
 * and what the recognizer reads back.
 */
export type DesignComponentCatalogEntry = {
  /** `<lib>/<name>` — the attribute value. */
  ref: string;
  lib: string;
  name: string;
  /** What a designer reads on the badge; never a tag or selector. */
  displayName: string;
  /** Code element name (developer info only). */
  tag?: string;
  /** Package-relative preview page. */
  previewPage?: string;
  /** `data-od-id` of the fixture section. */
  fixture?: string;
  /** CSS selectors (class or element) that identify an instance root: explicit `selectors` and the `tag`. */
  selectors: string[];
  /** Weaker, fixture-derived selectors (the root class of the component's fixture section). */
  hintSelectors: string[];
  source: 'components' | 'groups';
};

export type DesignComponentCatalogLib = {
  id: string;
  displayName: string;
  gitlab?: string;
  docsUrl?: string;
  /** The docs site's `llms.txt`, from the manifest's `llms`. */
  llmsUrl?: string;
};

export type DesignComponentCatalog = {
  brandId: string;
  libs: DesignComponentCatalogLib[];
  entries: DesignComponentCatalogEntry[];
};

export type BuildDesignComponentCatalogOptions = {
  /** `components.html`; used for fixture headings and root-class hints. */
  fixtureHtml?: string;
};

const REF_SEGMENT = /^[a-z0-9][a-z0-9._-]*$/i;

export function formatDesignComponentRef(lib: string, name: string): string {
  return `${lib}/${name}`;
}

export function parseDesignComponentRef(value: string | null | undefined): { lib: string; name: string } | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const slash = trimmed.indexOf('/');
  if (slash <= 0 || slash === trimmed.length - 1) return null;
  const lib = trimmed.slice(0, slash);
  const name = trimmed.slice(slash + 1);
  if (!REF_SEGMENT.test(lib) || !REF_SEGMENT.test(name)) return null;
  return { lib, name };
}

export function buildDesignComponentCatalog(
  manifest: ComponentsManifest,
  options: BuildDesignComponentCatalogOptions = {},
): DesignComponentCatalog {
  const libs = normalizeLibs(manifest.libs);
  const components = Array.isArray(manifest.components) ? manifest.components : [];
  if (components.length > 0) {
    return {
      brandId: manifest.brandId,
      libs,
      entries: entriesFromComponents(manifest.brandId, components, options.fixtureHtml),
    };
  }
  return {
    brandId: manifest.brandId,
    libs,
    entries: entriesFromGroups(manifest.brandId, manifest.groups ?? []),
  };
}

export function designComponentLibDisplayName(catalog: DesignComponentCatalog, libId: string): string {
  return catalog.libs.find((lib) => lib.id === libId)?.displayName ?? libId;
}

export function designComponentLibDocsUrl(catalog: DesignComponentCatalog, libId: string): string | undefined {
  const url = catalog.libs.find((lib) => lib.id === libId)?.docsUrl;
  return typeof url === 'string' && url.trim().length > 0 ? url : undefined;
}

/** The lib's `llms.txt` URL (LLM-oriented docs index), when the manifest names one. */
export function designComponentLibLlmsUrl(catalog: DesignComponentCatalog, libId: string): string | undefined {
  const url = catalog.libs.find((lib) => lib.id === libId)?.llmsUrl;
  return typeof url === 'string' && url.trim().length > 0 ? url : undefined;
}

/** The lib's repository reference (URL or `group/project`), when the manifest names one. */
export function designComponentLibGitLab(catalog: DesignComponentCatalog, libId: string): string | undefined {
  const ref = catalog.libs.find((lib) => lib.id === libId)?.gitlab;
  return typeof ref === 'string' && ref.trim().length > 0 ? ref : undefined;
}

const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined);
/** Docs links end up in `<a href>` and agent prompts, so anything but http(s) (e.g. `javascript:`) is dropped. */
const httpUrl = (value: string | undefined): string | undefined => (value && isComponentManifestHttpUrl(value) ? value : undefined);

/**
 * One manifest lib as the catalogue sees it: `name`/`docs` win over the earlier
 * `displayName`/`docsUrl`. `docsUrl` and `llmsUrl` are only ever http(s) URLs;
 * any other value is dropped here, since the lint is advisory and never runs on render.
 */
export function normalizeComponentManifestLib(lib: ComponentManifestLib | null | undefined): DesignComponentCatalogLib | null {
  const id = text(lib?.id);
  if (!lib || !id) return null;
  const gitlab = text(lib.gitlab);
  const docsUrl = httpUrl(text(lib.docs) ?? text(lib.docsUrl));
  const llmsUrl = httpUrl(text(lib.llms));
  return {
    id,
    displayName: text(lib.name) ?? text(lib.displayName) ?? id,
    ...(gitlab ? { gitlab } : {}),
    ...(docsUrl ? { docsUrl } : {}),
    ...(llmsUrl ? { llmsUrl } : {}),
  };
}

function normalizeLibs(libs: ComponentManifestLib[] | undefined): DesignComponentCatalogLib[] {
  if (!Array.isArray(libs)) return [];
  const out: DesignComponentCatalogLib[] = [];
  for (const lib of libs) {
    const normalized = normalizeComponentManifestLib(lib);
    if (normalized && !out.some((seen) => seen.id === normalized.id)) out.push(normalized);
  }
  return out;
}

function entriesFromComponents(
  brandId: string,
  components: ComponentManifestComponent[],
  fixtureHtml: string | undefined,
): DesignComponentCatalogEntry[] {
  const fixtureIndex = fixtureHtml ? indexFixtureSections(fixtureHtml) : null;
  const seenRefs = new Set<string>();
  const drafts: Array<DesignComponentCatalogEntry & { fixtureClass?: string; explicit: boolean }> = [];

  for (const component of components) {
    if (!component || typeof component.name !== 'string') continue;
    const name = component.name.trim();
    if (!REF_SEGMENT.test(name)) continue;
    const lib = typeof component.lib === 'string' && component.lib.trim() ? component.lib.trim() : brandId;
    if (!REF_SEGMENT.test(lib)) continue;
    const ref = formatDesignComponentRef(lib, name);
    if (seenRefs.has(ref)) continue;
    seenRefs.add(ref);

    const fixture = typeof component.fixture === 'string' && component.fixture.trim() ? component.fixture.trim() : undefined;
    const hints = fixture && fixtureIndex ? fixtureIndex.get(fixture) : undefined;
    const explicitSelectors = Array.isArray(component.selectors)
      ? component.selectors.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).map((s) => s.trim())
      : [];
    const tag = typeof component.tag === 'string' && component.tag.trim() ? component.tag.trim() : undefined;
    const tagSelectors = tag && /^[a-z][a-z0-9-]*$/i.test(tag) ? [tag.toLowerCase(), `.${tag}`] : [];
    const displayName =
      (typeof component.displayName === 'string' && component.displayName.trim()) ||
      hints?.heading ||
      name;

    drafts.push({
      ref,
      lib,
      name,
      displayName,
      ...(tag ? { tag } : {}),
      ...(typeof component.page === 'string' && component.page.trim() ? { previewPage: component.page.trim() } : {}),
      ...(fixture ? { fixture } : {}),
      selectors: uniqueStrings([...explicitSelectors, ...tagSelectors]),
      hintSelectors: [],
      source: 'components',
      explicit: explicitSelectors.length > 0,
      ...(hints?.rootClass ? { fixtureClass: hints.rootClass } : {}),
    });
  }

  // A fixture-derived root class is only trusted when exactly one component
  // claims it; two components sharing a fixture (or a helper class) would
  // otherwise both match the same element.
  const classClaims = new Map<string, number>();
  for (const draft of drafts) {
    if (draft.fixtureClass) classClaims.set(draft.fixtureClass, (classClaims.get(draft.fixtureClass) ?? 0) + 1);
  }
  const explicitlyClaimed = new Set(drafts.flatMap((draft) => draft.selectors));

  return drafts.map(({ fixtureClass, explicit, ...entry }) => {
    if (fixtureClass && !explicit && classClaims.get(fixtureClass) === 1 && !explicitlyClaimed.has(`.${fixtureClass}`)) {
      return { ...entry, hintSelectors: [`.${fixtureClass}`] };
    }
    return entry;
  });
}

function entriesFromGroups(brandId: string, groups: ComponentManifestGroup[]): DesignComponentCatalogEntry[] {
  if (!REF_SEGMENT.test(brandId)) return [];
  const entries: DesignComponentCatalogEntry[] = [];
  for (const group of groups) {
    if (!group?.present) continue;
    // Typography and layout groups describe page structure, not components a
    // designer would point at; marking every heading would bury the badges.
    if (group.id === 'typography' || group.id === 'layout' || group.id === 'icons' || group.id === 'links') continue;
    const classSelectors = (group.classes ?? [])
      .filter((className) => /^[a-z][a-z0-9_-]*$/i.test(className))
      .filter((className) => !isModifierClass(className))
      .map((className) => `.${className}`);
    const elementSelectors = (group.elements ?? []).filter((element) => /^[a-z][a-z0-9-]*$/i.test(element));
    entries.push({
      ref: formatDesignComponentRef(brandId, group.id),
      lib: brandId,
      name: group.id,
      displayName: group.label,
      selectors: uniqueStrings([...classSelectors, ...elementSelectors]),
      hintSelectors: [],
      source: 'groups',
    });
  }
  return entries;
}

type FixtureHints = { heading?: string; rootClass?: string };

const TAG_PATTERN = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^>]*?)(\/?)>/g;
const VOID_ELEMENTS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);
const HELPER_CLASS = /^(?:is-|b-|has-|w\d|hide-|no-|sm$|md$|lg$|auto$|disabled$|active$|row$|lbl$|spec$|card$|g$|y$|r$|compact$|expanded$)/;

function isModifierClass(className: string): boolean {
  return HELPER_CLASS.test(className);
}

/**
 * Best-effort hints read off `components.html`: the heading of each fixture
 * section (its designer-facing name) and the class that most clearly marks the
 * component's instances inside that section. Explicit `displayName` /
 * `selectors` in the manifest always win over these.
 */
export function indexFixtureSections(fixtureHtml: string): Map<string, FixtureHints> {
  const totals = new Map<string, number>();
  for (const classes of iterateClassLists(fixtureHtml)) {
    for (const className of classes) totals.set(className, (totals.get(className) ?? 0) + 1);
  }

  const index = new Map<string, FixtureHints>();
  const anchorPattern = /data-od-id\s*=\s*"((?:fx|fixture)-[^"]+)"/g;
  let anchor: RegExpExecArray | null;
  while ((anchor = anchorPattern.exec(fixtureHtml)) !== null) {
    const id = anchor[1]!;
    if (index.has(id)) continue;
    // Fixture stylesheets scope rules as `[data-od-id="fx-table"] .tbl`; only
    // an attribute inside a start tag names the section itself.
    if (!isInsideStartTag(fixtureHtml, anchor.index)) continue;
    const section = extractElementAt(fixtureHtml, anchor.index);
    if (!section) continue;
    const heading = headingOf(section);
    const counts = new Map<string, number>();
    const depths = new Map<string, number>();
    for (const { classes, depth } of iterateClassListsWithDepth(section)) {
      for (const className of classes) {
        if (isModifierClass(className)) continue;
        counts.set(className, (counts.get(className) ?? 0) + 1);
        if (!depths.has(className)) depths.set(className, depth);
      }
    }
    // The component root is the OUTERMOST class that recurs inside this
    // section and mostly lives here (`.tbl` over the `.dot` status dots in its
    // rows); ties on depth go to the more frequent class.
    let rootClass: string | undefined;
    let bestDepth = Number.POSITIVE_INFINITY;
    let bestCount = 0;
    for (const [className, count] of counts) {
      const total = totals.get(className) ?? count;
      if (count < 2 || count / total < 0.5) continue;
      const depth = depths.get(className) ?? Number.POSITIVE_INFINITY;
      if (depth < bestDepth || (depth === bestDepth && count > bestCount)) {
        bestDepth = depth;
        bestCount = count;
        rootClass = className;
      }
    }
    index.set(id, { ...(heading ? { heading } : {}), ...(rootClass ? { rootClass } : {}) });
  }
  return index;
}

/** Class lists with the element's nesting depth inside `html` (section root = 0). */
function* iterateClassListsWithDepth(html: string): Generator<{ classes: string[]; depth: number }> {
  const pattern = new RegExp(TAG_PATTERN.source, 'g');
  let depth = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) !== null) {
    const closing = match[1] === '/';
    const name = match[2]!.toLowerCase();
    const selfClosing = match[4] === '/' || VOID_ELEMENTS.has(name);
    if (closing) {
      depth = Math.max(0, depth - 1);
      continue;
    }
    const classMatch = /\bclass\s*=\s*(["'])(.*?)\1/is.exec(match[3] ?? '');
    if (classMatch) {
      yield { classes: classMatch[2]!.split(/\s+/).filter((className) => className.length > 0), depth };
    }
    if (!selfClosing) depth += 1;
  }
}

function* iterateClassLists(html: string): Generator<string[]> {
  const pattern = new RegExp(TAG_PATTERN.source, 'g');
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) !== null) {
    if (match[1] === '/') continue;
    const classMatch = /\bclass\s*=\s*(["'])(.*?)\1/is.exec(match[3] ?? '');
    if (!classMatch) continue;
    yield classMatch[2]!.split(/\s+/).filter((className) => className.length > 0);
  }
}

function isInsideStartTag(html: string, offset: number): boolean {
  const open = html.lastIndexOf('<', offset);
  if (open < 0 || !/[A-Za-z]/.test(html[open + 1] ?? '')) return false;
  return !html.slice(open, offset).includes('>');
}

function extractElementAt(html: string, attributeOffset: number): string | null {
  const start = html.lastIndexOf('<', attributeOffset);
  if (start < 0) return null;
  const pattern = new RegExp(TAG_PATTERN.source, 'g');
  pattern.lastIndex = start;
  let depth = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) !== null) {
    const closing = match[1] === '/';
    const name = match[2]!.toLowerCase();
    const selfClosing = match[4] === '/' || VOID_ELEMENTS.has(name);
    if (selfClosing) {
      if (match.index === start) return html.slice(start, match.index + match[0].length);
      continue;
    }
    if (!closing) {
      depth += 1;
    } else {
      depth -= 1;
      if (depth <= 0) return html.slice(start, match.index + match[0].length);
    }
  }
  return null;
}

function headingOf(section: string): string | undefined {
  const match = /<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/i.exec(section);
  if (!match) return undefined;
  const text = match[1]!.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  // Fixture headings read "按钮 Button" — keep the designer-language part.
  const cjk = text.match(/[぀-ヿ㐀-䶿一-鿿가-힯][^A-Za-z/|·]*/);
  if (cjk) return cjk[0].trim().replace(/[\s·|/-]+$/, '');
  return text.split(/\s*[/|·]\s*/)[0]!.trim();
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)];
}
