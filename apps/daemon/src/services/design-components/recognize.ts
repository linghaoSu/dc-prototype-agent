import { load } from 'cheerio';
import {
  DESIGN_COMPONENT_ATTRIBUTE,
  designComponentLibDisplayName,
  designComponentLibDocsUrl,
  designComponentLibLlmsUrl,
  designComponentLibGitLab,
  parseDesignComponentRef,
  type DesignComponentCatalog,
  type DesignComponentCatalogEntry,
  type PageComponentInstance,
  type PageComponentLib,
} from '@open-design/contracts';

/**
 * Recognizes design-system component instances in an HTML artifact and, on
 * request, writes `data-od-component="<lib>/<name>"` onto the roots that lack
 * it. Pure: no filesystem, no daemon state. The route and the run-end hook
 * supply the HTML and the active design system's catalog.
 *
 * Match order per element: an existing attribute always wins, then an entry's
 * explicit/tag selectors, then its fixture-derived hint selectors. A root that
 * sits inside another root of the SAME ref is a part, not an instance, and is
 * neither marked nor counted. Writing splices the attribute into the start tag
 * so every other byte of the file survives untouched.
 */

// cheerio does not re-export domhandler's node types; this is the slice of
// an element the recognizer reads (parse5 source locations included).
type DomNode = {
  type: string;
  parent?: DomNode | null;
  children?: DomNode[];
};
type SourceRange = { startOffset: number; endOffset: number };
export type Element = DomNode & {
  type: 'tag' | 'script' | 'style';
  tagName: string;
  attribs: Record<string, string>;
  sourceCodeLocation?: (SourceRange & { startTag?: SourceRange; endTag?: SourceRange }) | null;
};

export type RecognizedComponentElement = {
  element: Element;
  ref: string;
  /** `true` when the attribute was already in the source. */
  existing: boolean;
};

export type RecognizeDesignComponentsResult = {
  elements: RecognizedComponentElement[];
  /** HTML with the attribute added to every newly recognized root. */
  annotatedHtml: string;
  added: number;
  existing: number;
};

export type PageComponentsSummary = {
  libs: PageComponentLib[];
  components: PageComponentInstance[];
  total: number;
};

export type SummarizeOptions = {
  /** Builds the daemon URL that serves a package-relative preview page. */
  previewUrlFor?: (previewPage: string) => string | undefined;
};

const ELEMENT_ONLY_SELECTOR_EXCLUDE = new Set(['html', 'head', 'body', 'script', 'style', 'template', 'noscript']);

export type RecognizeOptions = {
  /**
   * `declared` (run-end fallback): only components the manifest names, through
   * their declared `selectors` / `tag` — nothing guessed from the fixture and
   * no group-derived stand-ins, so an unattended pass never writes a heuristic
   * into a page. `all` (the user's "recognize components" action) adds the
   * fixture hints and group fallbacks.
   */
  strictness?: 'declared' | 'all';
};

export function recognizeDesignComponents(
  html: string,
  catalog: DesignComponentCatalog | null,
  options: RecognizeOptions = {},
): RecognizeDesignComponentsResult {
  const strictness = options.strictness ?? 'all';
  // Full documents parse in document mode so `body` exists and sibling
  // positions match what the host sees in the preview iframe; a bare fragment
  // stays a fragment and `domPathSelector` anchors it at `body` itself.
  const isDocument = /<(?:!doctype|html|head|body)\b/i.test(html);
  const $ = load(html, { sourceCodeLocationInfo: true }, isDocument);
  const assigned = new Map<Element, { ref: string; existing: boolean }>();

  // 1. Authored marks. An element that already carries the attribute is
  // taken, whatever its value: an empty or malformed value is never a second
  // attribute's worth of guessing, so the pass stays idempotent.
  const malformed = new Set<Element>();
  for (const node of $(`[${DESIGN_COMPONENT_ATTRIBUTE}]`).toArray() as unknown as Element[]) {
    const parsed = parseDesignComponentRef(node.attribs[DESIGN_COMPONENT_ATTRIBUTE]);
    if (!parsed) {
      malformed.add(node);
      continue;
    }
    assigned.set(node, { ref: `${parsed.lib}/${parsed.name}`, existing: true });
  }

  // 2. Catalog selectors, strong before weak.
  if (catalog) {
    const passes: Array<(entry: DesignComponentCatalogEntry) => string[]> = strictness === 'declared'
      ? [(entry) => (entry.source === 'components' ? entry.selectors : [])]
      : [
          (entry) => entry.selectors,
          (entry) => entry.hintSelectors ?? [],
        ];
    for (const selectorsOf of passes) {
      for (const entry of catalog.entries) {
        for (const selector of selectorsOf(entry)) {
          if (!isUsableSelector(selector)) continue;
          let matches: Element[];
          try {
            matches = $(selector).toArray() as unknown as Element[];
          } catch {
            continue;
          }
          for (const node of matches) {
            if (assigned.has(node) || malformed.has(node)) continue;
            if (ELEMENT_ONLY_SELECTOR_EXCLUDE.has(node.tagName?.toLowerCase() ?? '')) continue;
            if (hasAncestorWithRef(node, entry.ref, assigned)) continue;
            assigned.set(node, { ref: entry.ref, existing: false });
          }
        }
      }
    }
  }

  // Parts inside an instance of the same ref are not instances.
  const elements: RecognizedComponentElement[] = [];
  for (const [element, info] of assigned) {
    if (!info.existing && hasAncestorWithRef(element, info.ref, assigned)) continue;
    elements.push({ element, ref: info.ref, existing: info.existing });
  }
  elements.sort((left, right) => startOffset(left.element) - startOffset(right.element));

  const insertions = elements
    .filter((entry) => !entry.existing)
    .map((entry) => ({ offset: insertionOffset(html, entry.element), text: ` ${DESIGN_COMPONENT_ATTRIBUTE}="${escapeAttribute(entry.ref)}"` }))
    .filter((insertion): insertion is { offset: number; text: string } => insertion.offset !== null)
    .sort((left, right) => right.offset - left.offset);
  let annotatedHtml = html;
  for (const insertion of insertions) {
    annotatedHtml = annotatedHtml.slice(0, insertion.offset) + insertion.text + annotatedHtml.slice(insertion.offset);
  }

  return {
    elements,
    annotatedHtml,
    added: insertions.length,
    existing: elements.filter((entry) => entry.existing).length,
  };
}

export function summarizePageComponents(
  elements: RecognizedComponentElement[],
  catalog: DesignComponentCatalog | null,
  options: SummarizeOptions = {},
): PageComponentsSummary {
  const entriesByRef = new Map((catalog?.entries ?? []).map((entry) => [entry.ref, entry] as const));
  const grouped = new Map<string, PageComponentInstance>();
  const firstSeen = new Map<string, number>();

  for (const [position, recognized] of elements.entries()) {
    const parsed = parseDesignComponentRef(recognized.ref);
    if (!parsed) continue;
    let instance = grouped.get(recognized.ref);
    if (!instance) {
      const entry = entriesByRef.get(recognized.ref);
      const libDisplayName = catalog ? designComponentLibDisplayName(catalog, parsed.lib) : parsed.lib;
      const docsUrl = catalog ? designComponentLibDocsUrl(catalog, parsed.lib) : undefined;
      const llmsUrl = catalog ? designComponentLibLlmsUrl(catalog, parsed.lib) : undefined;
      const gitlab = catalog ? designComponentLibGitLab(catalog, parsed.lib) : undefined;
      const previewUrl = entry?.previewPage ? options.previewUrlFor?.(entry.previewPage) : undefined;
      instance = {
        ref: recognized.ref,
        lib: parsed.lib,
        name: parsed.name,
        displayName: entry?.displayName ?? parsed.name,
        libDisplayName,
        ...(entry?.previewPage ? { previewPage: entry.previewPage } : {}),
        ...(previewUrl ? { previewUrl } : {}),
        ...(docsUrl ? { docsUrl } : {}),
        ...(llmsUrl ? { llmsUrl } : {}),
        ...(gitlab ? { gitlab } : {}),
        ...(entry?.tag ? { tag: entry.tag } : {}),
        count: 0,
        elements: [],
        known: entry !== undefined,
      };
      grouped.set(recognized.ref, instance);
      firstSeen.set(recognized.ref, position);
    }
    instance.count += 1;
    const odId = recognized.element.attribs['data-od-id'];
    instance.elements.push({
      ...(odId ? { odId } : {}),
      selector: domPathSelector(recognized.element),
    });
  }

  const libOrder = new Map((catalog?.libs ?? []).map((lib, index) => [lib.id, index] as const));
  const components = [...grouped.values()].sort((left, right) => {
    const libDelta = (libOrder.get(left.lib) ?? libOrder.size) - (libOrder.get(right.lib) ?? libOrder.size);
    if (libDelta !== 0) return libDelta;
    if (left.lib !== right.lib) return left.lib.localeCompare(right.lib);
    if (right.count !== left.count) return right.count - left.count;
    return (firstSeen.get(left.ref) ?? 0) - (firstSeen.get(right.ref) ?? 0);
  });

  const usedLibIds = new Set(components.map((component) => component.lib));
  const libs: PageComponentLib[] = [];
  for (const lib of catalog?.libs ?? []) {
    if (usedLibIds.has(lib.id)) {
      libs.push({ id: lib.id, displayName: lib.displayName, ...(lib.gitlab ? { gitlab: lib.gitlab } : {}), ...(lib.docsUrl ? { docsUrl: lib.docsUrl } : {}), ...(lib.llmsUrl ? { llmsUrl: lib.llmsUrl } : {}) });
      usedLibIds.delete(lib.id);
    }
  }
  for (const id of usedLibIds) libs.push({ id, displayName: id });

  return { libs, components, total: elements.length };
}

function isUsableSelector(selector: string): boolean {
  const trimmed = selector.trim();
  if (trimmed.length === 0) return false;
  // Bare element selectors for structural tags would mark the document itself.
  if (/^[a-z][a-z0-9-]*$/i.test(trimmed) && ELEMENT_ONLY_SELECTOR_EXCLUDE.has(trimmed.toLowerCase())) return false;
  return true;
}

function hasAncestorWithRef(
  node: Element,
  ref: string,
  assigned: Map<Element, { ref: string; existing: boolean }>,
): boolean {
  let parent = node.parent;
  while (parent && parent.type === 'tag') {
    const info = assigned.get(parent as Element);
    if (info?.ref === ref) return true;
    parent = parent.parent;
  }
  return false;
}

function startOffset(element: Element): number {
  return element.sourceCodeLocation?.startOffset ?? Number.MAX_SAFE_INTEGER;
}

/**
 * Insert right after the tag name (`<button| class=…>`), never at the end of
 * the start tag: an unquoted attribute value such as `href=/foo/` would
 * otherwise swallow the inserted attribute or lose its trailing slash.
 */
function insertionOffset(html: string, element: Element): number | null {
  const startTag = element.sourceCodeLocation?.startTag;
  if (!startTag) return null;
  const start = startTag.startOffset;
  if (html[start] !== '<') return null;
  const name = /^<([A-Za-z][^\s/>]*)/.exec(html.slice(start, startTag.endOffset));
  if (!name) return null;
  return start + 1 + name[1]!.length;
}

function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

/**
 * `body > main:nth-child(1) > button:nth-child(3)` — a selector the host can
 * resolve inside the preview document regardless of ids and classes.
 */
export function domPathSelector(element: Element): string {
  const parts: string[] = [];
  let current: Element | null = element;
  while (current && current.type === 'tag') {
    const tag = current.tagName.toLowerCase();
    if (tag === 'html') break;
    if (tag === 'body') {
      parts.unshift('body');
      break;
    }
    const parent: DomNode | null = current.parent ?? null;
    const siblings: DomNode[] = parent?.children
      ? parent.children.filter((child: DomNode) => child.type === 'tag')
      : [current];
    const index = siblings.indexOf(current) + 1;
    parts.unshift(`${tag}:nth-child(${index})`);
    if (!parent || parent.type !== 'tag') {
      // Fragment root: the host wraps this content in <body>.
      parts.unshift('body');
      break;
    }
    current = parent as Element;
  }
  return parts.join(' > ');
}
