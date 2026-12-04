import type {
  ComponentManifestTemplate,
  ComponentsManifest,
  DesignTemplatePageKind,
} from './components-manifest.js';

/**
 * Template pages (样板页) of a design system: complete sample pages such as
 * `preview/app-create.html` that a designer starts a new page from. A package
 * declares them in `components.manifest.json#templates`; without that layer
 * they are inferred from the `preview/app*.html` files, the way the dce6
 * console package ships them.
 *
 * Everything here is pure string work so the daemon (listing, prompt), the
 * web (picker, chip) and the CLI read one definition.
 */

export const DESIGN_TEMPLATE_PAGE_KINDS: readonly DesignTemplatePageKind[] = [
  'shell',
  'list',
  'detail',
  'form',
  'wizard',
  'tabs',
  'cards',
  'other',
];

/** `data-od-template-page="<templateId>"` on `<body>`: how a generated page says which template it follows. */
export const DESIGN_TEMPLATE_PAGE_ATTRIBUTE = 'data-od-template-page' as const;

export interface DesignTemplatePage {
  /** Stable id inside its design system, e.g. `app-create`. */
  id: string;
  /** Designer-facing name, e.g. `创建命名空间`. */
  displayName: string;
  description?: string;
  /** Package-relative page path, served through the design-system static route. */
  page: string;
  kind: DesignTemplatePageKind;
  tags: string[];
  /** Whether the manifest declared it or it was read off the preview folder. */
  source: 'declared' | 'inferred';
}

/** What the daemon knows about one `preview/` file when inferring templates. */
export interface DesignTemplatePreviewFile {
  /** Package-relative path. */
  path: string;
  /** File contents, when available; used for the title and the structure. */
  html?: string;
  /** `manifest.json#preview.pages[].role`, e.g. `app:create`. */
  role?: string | null;
  /** `manifest.json#preview.pages[].title`. */
  title?: string | null;
}

const TEMPLATE_PAGE_PATH = /^preview\/app(?:-[a-z0-9-]+)?\.html$/i;

/** Whether a declared `templates[].page` is acceptable: an `.html` file inside `preview/`, no traversal. */
export function isDeclaredTemplatePagePath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/');
  if (!/^preview\/[^\0]+\.html?$/i.test(normalized)) return false;
  return normalized.split('/').every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}

/** Whether a package file is a template page candidate (`preview/app.html`, `preview/app-*.html`). */
export function isDesignTemplatePagePath(filePath: string): boolean {
  return TEMPLATE_PAGE_PATH.test(filePath.replace(/\\/g, '/'));
}

export function designTemplateIdFromPath(filePath: string): string {
  const base = filePath.replace(/\\/g, '/').split('/').pop() ?? filePath;
  return base.replace(/\.html?$/i, '').toLowerCase();
}

/**
 * The template pages of a package: the manifest's `templates[]` when it has
 * one (ids deduplicated, first wins), otherwise the inferred set.
 */
export function buildDesignTemplatePages(
  manifest: Pick<ComponentsManifest, 'templates'> | null | undefined,
  previewFiles: readonly DesignTemplatePreviewFile[] = [],
): DesignTemplatePage[] {
  const declared = Array.isArray(manifest?.templates) ? manifest!.templates! : [];
  if (declared.length > 0) {
    const seen = new Set<string>();
    const out: DesignTemplatePage[] = [];
    for (const entry of declared) {
      const normalized = normalizeDeclaredTemplate(entry);
      if (!normalized || seen.has(normalized.id)) continue;
      seen.add(normalized.id);
      out.push(normalized);
    }
    if (out.length > 0) return out;
  }
  return inferDesignTemplatePages(previewFiles);
}

function normalizeDeclaredTemplate(entry: ComponentManifestTemplate): DesignTemplatePage | null {
  const id = typeof entry?.id === 'string' ? entry.id.trim() : '';
  const page = typeof entry?.page === 'string' ? entry.page.trim().replace(/\\/g, '/') : '';
  if (!id || !page || !/^[a-z0-9][a-z0-9._-]*$/i.test(id)) return null;
  // A declared page must be package HTML under `preview/`: it joins the static
  // allowlist, so anything else (a stylesheet, a file outside the folder, a
  // traversal) is refused here rather than served.
  if (!isDeclaredTemplatePagePath(page)) return null;
  const displayName = typeof entry.displayName === 'string' && entry.displayName.trim().length > 0
    ? entry.displayName.trim()
    : id;
  const kind = isTemplateKind(entry.kind) ? entry.kind : inferKind(id, null, displayName);
  const tags = Array.isArray(entry.tags) ? entry.tags.filter((tag): tag is string => typeof tag === 'string' && tag.trim().length > 0) : [];
  return {
    id,
    displayName,
    ...(typeof entry.description === 'string' && entry.description.trim() ? { description: entry.description.trim() } : {}),
    page,
    kind,
    tags,
    source: 'declared',
  };
}

function isTemplateKind(value: unknown): value is DesignTemplatePageKind {
  return typeof value === 'string' && (DESIGN_TEMPLATE_PAGE_KINDS as readonly string[]).includes(value);
}

/**
 * Template pages read off the preview folder. `id` is the file name, the
 * display name is the first `<h1>` (the page's own title, e.g. 创建命名空间),
 * then the last `<title>` segment, then the manifest title; the kind is read
 * from the manifest role (`app:create`) or the file name.
 */
export function inferDesignTemplatePages(previewFiles: readonly DesignTemplatePreviewFile[]): DesignTemplatePage[] {
  const out: DesignTemplatePage[] = [];
  const seen = new Set<string>();
  for (const file of previewFiles) {
    const normalizedPath = file.path.replace(/\\/g, '/');
    if (!isDesignTemplatePagePath(normalizedPath)) continue;
    const id = designTemplateIdFromPath(normalizedPath);
    if (seen.has(id)) continue;
    seen.add(id);
    const html = file.html ?? '';
    const titleTag = titleOf(html);
    const displayName = firstHeading(html) ?? lastTitleSegment(titleTag) ?? describeManifestTitle(file.title) ?? id;
    const description = describeManifestTitle(file.title) ?? (titleTag && titleTag !== displayName ? titleTag : undefined);
    out.push({
      id,
      displayName,
      ...(description && description !== displayName ? { description } : {}),
      page: normalizedPath,
      kind: inferKind(id, file.role ?? null, `${file.title ?? ''} ${titleTag ?? ''}`),
      tags: [],
      source: 'inferred',
    });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

const ROLE_KINDS: Record<string, DesignTemplatePageKind> = {
  app: 'list',
  list: 'list',
  detail: 'detail',
  create: 'form',
  form: 'form',
  edit: 'form',
  steps: 'wizard',
  wizard: 'wizard',
  tabs: 'tabs',
  card: 'cards',
  cards: 'cards',
  'card-layout': 'cards',
  'third-level': 'shell',
  shell: 'shell',
  layout: 'shell',
};

/**
 * Kind precedence: the manifest role (`app:create`), then the file name
 * (`app-steps`), then words in the titles. Titles describe everything a page
 * contains ("卡片 Tab + 工具栏 + 表格"), so they only decide when nothing
 * more specific does.
 */
function inferKind(id: string, role: string | null, text: string): DesignTemplatePageKind {
  const roleTail = role?.toLowerCase().split(':').pop()?.trim() ?? '';
  if (roleTail && ROLE_KINDS[roleTail]) return ROLE_KINDS[roleTail]!;
  const idTail = id.toLowerCase().replace(/^app-?/, '');
  if (idTail === '') return 'list';
  if (ROLE_KINDS[idTail]) return ROLE_KINDS[idTail]!;
  for (const token of idTail.split('-')) if (ROLE_KINDS[token]) return ROLE_KINDS[token]!;
  const haystack = text.toLowerCase();
  if (/多\s*step|步骤|\bwizard\b/.test(haystack)) return 'wizard';
  if (/表单|创建|\bform\b/.test(haystack)) return 'form';
  if (/标签页|多\s*tab|\btabs?\b/.test(haystack)) return 'tabs';
  if (/详情|\bdetail\b/.test(haystack)) return 'detail';
  if (/卡片|\bcards?\b/.test(haystack)) return 'cards';
  if (/布局|框架|\b(shell|layout|frame)\b/.test(haystack)) return 'shell';
  if (/列表|\blist\b|table/.test(haystack)) return 'list';
  return 'other';
}

function titleOf(html: string): string | undefined {
  const match = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const text = match ? cleanText(match[1]!) : '';
  return text || undefined;
}

function firstHeading(html: string): string | undefined {
  const body = stripNonContent(html);
  const match = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(body);
  const text = match ? cleanText(match[1]!) : '';
  return text || undefined;
}

/** `DCE 云原生控制台 · 创建命名空间（创建表单）` → `创建命名空间（创建表单）`. */
function lastTitleSegment(title: string | undefined): string | undefined {
  if (!title) return undefined;
  const parts = title.split(/\s+[·|—–-]\s+/).map((part) => part.trim()).filter(Boolean);
  return parts[parts.length - 1] || undefined;
}

/** `App Preview — 创建表单（创建命名空间：...）` → `创建表单（创建命名空间：...）`. */
function describeManifestTitle(title: string | null | undefined): string | undefined {
  if (!title) return undefined;
  return lastTitleSegment(title.trim()) ?? title.trim();
}

// ---------------------------------------------------------------------------
// Structure summary
// ---------------------------------------------------------------------------

/** The role a skeleton region plays, derived from its tag and attributes. */
export type DesignTemplateRegionRole =
  | 'header'
  | 'nav'
  | 'sidebar'
  | 'main'
  | 'footer'
  | 'section'
  | 'form'
  | 'table'
  | 'toolbar'
  | 'dialog'
  | 'list'
  | 'region';

export interface DesignTemplateRegion {
  role: DesignTemplateRegionRole;
  tag: string;
  /** `data-od-id` on the region root, when it has one. */
  odId?: string;
  /** First heading inside the region, when it has one. */
  heading?: string;
  /** `data-od-component` refs used directly inside this region (nested regions excluded). */
  components: string[];
  /** Counts of plain controls directly inside this region (nested regions excluded). */
  controls: { buttons: number; inputs: number; links: number };
  children: DesignTemplateRegion[];
}

export interface DesignTemplateStructure {
  /** Page title (`<title>`), when present. */
  title?: string;
  regions: DesignTemplateRegion[];
  /** Every `data-od-component` ref on the page, in first-seen order. */
  componentRefs: string[];
  /** Every `data-od-id` found on a region root, in document order. */
  regionIds: string[];
}

const REGION_TAGS = new Set(['header', 'nav', 'aside', 'main', 'footer', 'section', 'article', 'form', 'table', 'dialog']);
const CONTROL_TAGS = new Set(['button', 'input', 'select', 'textarea', 'a']);
const VOID_ELEMENTS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const TAG_PATTERN = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^>]*?)(\/?)>/g;
const MAX_REGION_DEPTH = 4;
const MAX_REGIONS = 60;

/**
 * The skeleton of a template page: nested landmark regions (header, sidebar,
 * main, sections, forms, tables, footers, dialogs and anything carrying a
 * `data-od-id`), each with its heading, the components inside it and a count
 * of plain controls. This is what the prompt describes to the model instead
 * of the page's HTML, and what a later check compares a derived page against.
 */
export function summarizeDesignTemplateStructure(html: string): DesignTemplateStructure {
  const body = stripNonContent(html);
  const root: DesignTemplateRegion = {
    role: 'region',
    tag: 'body',
    components: [],
    controls: { buttons: 0, inputs: 0, links: 0 },
    children: [],
  };
  // Each open element remembers its tag and whether it owns a region node, so
  // a closing tag pops back to ITS opener: an unclosed `<li>`/`<p>` must not
  // swallow the closing tag of the region around it.
  const stack: Array<{ tag: string; region: DesignTemplateRegion | null }> = [];
  const popTo = (tag: string): void => {
    let index = stack.length - 1;
    while (index >= 0 && stack[index]!.tag !== tag) index -= 1;
    if (index < 0) return; // stray closing tag: ignore
    while (stack.length > index) {
      const popped = stack.pop()!;
      if (popped.region) {
        owners.pop();
        regionDepth -= 1;
      }
    }
  };
  const owners: DesignTemplateRegion[] = [root];
  const componentRefs: string[] = [];
  const regionIds: string[] = [];
  let regionCount = 0;
  let regionDepth = 0;
  let pendingHeading: { region: DesignTemplateRegion; tag: string } | null = null;

  const pattern = new RegExp(TAG_PATTERN.source, 'g');
  let match: RegExpExecArray | null;
  let lastIndex = 0;
  while ((match = pattern.exec(body)) !== null) {
    if (pendingHeading) {
      const text = cleanText(body.slice(lastIndex, match.index));
      if (text && !pendingHeading.region.heading) pendingHeading.region.heading = text;
    }
    lastIndex = match.index + match[0].length;
    const closing = match[1] === '/';
    const name = match[2]!.toLowerCase();
    const attrs = match[3] ?? '';
    const selfClosing = match[4] === '/' || VOID_ELEMENTS.has(name);
    const owner = owners[owners.length - 1]!;

    if (closing) {
      if (pendingHeading && pendingHeading.tag === name) pendingHeading = null;
      popTo(name);
      continue;
    }

    const odId = attributeValue(attrs, 'data-od-id');
    const component = attributeValue(attrs, 'data-od-component');
    if (component) {
      owner.components.push(component);
      if (!componentRefs.includes(component)) componentRefs.push(component);
    }
    if (/^h[1-6]$/.test(name) && !owner.heading && !pendingHeading) {
      pendingHeading = { region: owner, tag: name };
    }

    const roleAttr = attributeValue(attrs, 'role');
    const isRegion = !selfClosing
      && (REGION_TAGS.has(name) || roleAttr === 'dialog' || roleAttr === 'toolbar' || (odId !== undefined && !CONTROL_TAGS.has(name) && !/^h[1-6]$/.test(name)))
      && regionDepth < MAX_REGION_DEPTH
      && regionCount < MAX_REGIONS;

    if (isRegion) {
      const region: DesignTemplateRegion = {
        role: regionRole(name, odId, roleAttr, attributeValue(attrs, 'class')),
        tag: name,
        ...(odId ? { odId } : {}),
        components: [],
        controls: { buttons: 0, inputs: 0, links: 0 },
        children: [],
      };
      if (odId) regionIds.push(odId);
      owner.children.push(region);
      owners.push(region);
      stack.push({ tag: name, region });
      regionCount += 1;
      regionDepth += 1;
      continue;
    }

    if (!component) {
      if (name === 'button' || (name === 'input' && /type\s*=\s*["']?(?:button|submit|reset)/i.test(attrs))) owner.controls.buttons += 1;
      else if (name === 'input' || name === 'select' || name === 'textarea') owner.controls.inputs += 1;
      else if (name === 'a' && /\bhref\s*=/.test(attrs)) owner.controls.links += 1;
    }
    if (!selfClosing) stack.push({ tag: name, region: null });
  }

  const title = titleOf(html);
  return {
    ...(title ? { title } : {}),
    regions: root.children,
    componentRefs,
    regionIds,
  };
}

function regionRole(tag: string, odId: string | undefined, roleAttr: string | undefined, classAttr: string | undefined): DesignTemplateRegionRole {
  const hint = `${odId ?? ''} ${classAttr ?? ''}`.toLowerCase();
  const actionHint = roleAttr === 'toolbar' || /\b(toolbar|actions?|foot-bar|action-bar|btn-bar)\b/.test(hint);
  if (roleAttr === 'dialog' || tag === 'dialog') return 'dialog';
  switch (tag) {
    case 'header':
      return 'header';
    case 'nav':
      return 'nav';
    case 'aside':
      return 'sidebar';
    case 'main':
      return 'main';
    case 'footer':
      return actionHint ? 'toolbar' : 'footer';
    case 'form':
      return 'form';
    case 'table':
      return 'table';
    case 'section':
    case 'article':
      return 'section';
    case 'ul':
    case 'ol':
      return 'list';
    default:
      if (/\b(modal|dialog|drawer)\b/.test(hint)) return 'dialog';
      if (actionHint) return 'toolbar';
      if (/\b(sidebar|side-nav|sidenav)\b/.test(hint)) return 'sidebar';
      if (/\b(topbar|top-bar|titlebar)\b/.test(hint)) return 'header';
      if (/\btable\b/.test(hint)) return 'table';
      return 'region';
  }
}

/**
 * Region ids a page derived from the template is expected to keep: the
 * `data-od-id`s of the top-level regions and of the direct children of the
 * content area (`main`). Ids deeper than that, or inside the chrome (top bar
 * menus, sidebar items), are sample content, not skeleton.
 */
export function designTemplateSkeletonIds(structure: DesignTemplateStructure): string[] {
  const out: string[] = [];
  for (const region of structure.regions) {
    if (region.odId) out.push(region.odId);
    if (region.role !== 'main') continue;
    for (const child of region.children) if (child.odId) out.push(child.odId);
  }
  return out;
}

/** The regions of `structure` with a `data-od-id` that `html` does not carry on any element. */
export function missingDesignTemplateRegions(structure: DesignTemplateStructure, html: string): string[] {
  const present = new Set<string>();
  const pattern = /data-od-id\s*=\s*(["'])(.*?)\1/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) !== null) present.add(match[2]!);
  return designTemplateSkeletonIds(structure).filter((id) => !present.has(id));
}

/** The template id a generated page declares through `data-od-template-page` on `<body>` (or `<html>`), if any. */
export function readDesignTemplatePageMarker(html: string): string | null {
  const pattern = new RegExp(`<(?:body|html)\\b[^>]*?\\s${DESIGN_TEMPLATE_PAGE_ATTRIBUTE}\\s*=\\s*(["'])([^"']*)\\1`, 'i');
  const match = pattern.exec(html);
  const value = match?.[2]?.trim();
  return value ? value : null;
}

function attributeValue(attrs: string, name: string): string | undefined {
  const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(["'])(.*?)\\1`, 'is').exec(attrs);
  if (!match) return undefined;
  const value = match[2]!.trim();
  return value.length > 0 ? value : undefined;
}

function stripNonContent(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|svg|template)\b[\s\S]*?<\/\1>/gi, '');
}

function cleanText(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}
