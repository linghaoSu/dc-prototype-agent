// H6 — developer handoff: the project-wide component map and the one-read
// bundle a coding agent consumes. Pure aggregation over the H2 recognizer
// (authored `data-od-component` marks only), the H1 conformance service, the
// H4 spec service and the Flow captures; every I/O crosses an injected dep so
// the routes, `od handoff bundle` and MCP all read the same thing.

import {
  buildDesignComponentCatalog,
  designComponentLibDisplayName,
  designComponentLibDocsUrl,
  designComponentLibLlmsUrl,
  designComponentLibGitLab,
  designFileMap,
  discoverPageStates,
  isFrameWrapperHtmlFile,
  parseDesignComponentRef,
  type ComponentsManifest,
  type DesignComponentCatalog,
  type DesignConformanceSources,
  type DesignConformanceSummary,
  type DevHandoffBundle,
  type DevHandoffDesignSystemPackage,
  type DevHandoffSources,
  type DevHandoffPage,
  type DevHandoffPageRole,
  type DevHandoffPageVariant,
  type DevHandoffScreenshot,
  type DevHandoffVariantsMode,
  type PageVariantsIndex,
  type DevHandoffSkippedPage,
  type DevHandoffToken,
  type PageComponentLib,
  type ProjectComponentMapResponse,
  type ProjectComponentUsage,
  type ProjectFlowResponse,
  type ProjectSpec,
  type SpecOutdatedReport,
} from '@open-design/contracts';
import path from 'node:path';

import { recognizeDesignComponents } from '../design-components/recognize.js';
import { checkDesignConformance, prepareDesignConformanceSources, type PreparedDesignConformanceSources } from '../design-conformance/check.js';

export interface DevHandoffContext {
  projectId: string;
  metadata: unknown;
  actor: unknown;
  workspace: { workspaceId: string; workspaceMemberId: string } | null;
}

export interface DevHandoffProjectFile {
  name: string;
  type?: string;
  kind?: string | null;
  /** Bytes, when the listing knows; pages over the read cap are skipped without being read. */
  size?: number;
  /** The page's sidecar as the listing already carries it (`metadata.variants` names its states); no second read. */
  artifactManifest?: { metadata?: Record<string, unknown> | null } | null;
}

export interface DevHandoffBundleOptions {
  /** Which page states to list: `none`, the sidecar-indexed ones (default), or those plus every state the page declares. */
  variants?: DevHandoffVariantsMode;
}

export interface DevHandoffServiceDeps {
  getProject: (projectId: string) => { id: string; name?: string | null; designSystemId?: string | null; metadata?: Record<string, unknown> | null } | null;
  listFiles: (ctx: DevHandoffContext) => Promise<DevHandoffProjectFile[]>;
  readTextFile: (ctx: DevHandoffContext, name: string) => Promise<string | null>;
  /**
   * The active design system's package sources as the requester may see
   * them; null when none. Called once per bundle: the H1 check runs on the
   * pages already read here, against these sources, prepared once.
   */
  loadDesignSystem: (ctx: DevHandoffContext, designSystemId: string) => Promise<{ id: string; title: string | null; sources: DesignConformanceSources } | null>;
  /** H4 spec and its outdated report; null when the project has none. */
  readSpec: (ctx: DevHandoffContext) => Promise<{ spec: ProjectSpec; outdated: SpecOutdatedReport | null } | null>;
  /** Flow discovery, for per-page captures; null when unavailable. */
  flowStatus: (ctx: DevHandoffContext) => Promise<ProjectFlowResponse | null>;
  /** Daemon URL that serves a design-system preview page. */
  previewUrlFor: (designSystemId: string, previewPage: string) => string;
  clock?: () => number;
}

const MAX_PAGES = 400;
const MAX_PAGE_BYTES = 4 * 1024 * 1024;
/** #88: what a written package ships under `src/`. */
const MAX_SOURCE_FILES = 2000;
const MAX_SOURCE_FILE_BYTES = 25 * 1024 * 1024;
/** Daemon-reserved trees (dot segments such as `.od` / `.git` are already never listed). */
const RESERVED_SOURCE_SEGMENTS = new Set(['od-flow', 'od-spec', 'node_modules']);
/** Directories that hold vendored package files; probed for the design system's package. */
const MAX_PACKAGE_CANDIDATES = 4;

export function createDevHandoffService(deps: DevHandoffServiceDeps) {
  const now = () => new Date(deps.clock?.() ?? Date.now()).toISOString();

  async function listProject(ctx: DevHandoffContext): Promise<DevHandoffProjectFile[]> {
    return (await deps.listFiles(ctx))
      .filter((file) => file.type !== 'dir' && !file.name.split('/').some((segment) => segment.startsWith('.')))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * #88: the active design system's package as vendored into the project —
   * a directory whose `components.manifest.json` names the same brand as the
   * project's design system, or whose `tokens.css` is that design system's.
   * Matched on content, never on the directory name alone.
   */
  async function designSystemPackage(ctx: DevHandoffContext, files: string[], sources: DesignConformanceSources | null): Promise<DevHandoffDesignSystemPackage | null> {
    if (!sources) return null;
    const present = new Set(files);
    let brandId: string | null = null;
    try {
      const parsed = sources.componentsManifestJson ? JSON.parse(sources.componentsManifestJson) as { brandId?: unknown } : null;
      brandId = typeof parsed?.brandId === 'string' ? parsed.brandId : null;
    } catch { brandId = null; }
    const byDepth = (a: string, b: string) => a.split('/').length - b.split('/').length || a.localeCompare(b);
    // A directory is the package only when its manifest names the project's
    // design system: a tokens.css next to product pages must not swallow them.
    if (brandId) {
      const manifests = files.filter((file) => file.includes('/') && /(^|\/)components\.manifest\.json$/.test(file)).sort(byDepth).slice(0, MAX_PACKAGE_CANDIDATES);
      for (const manifestFile of manifests) {
        const text = await deps.readTextFile(ctx, manifestFile).catch(() => null);
        let matches = false;
        try { matches = text !== null && (JSON.parse(text) as { brandId?: unknown }).brandId === brandId; } catch { matches = false; }
        if (!matches) continue;
        const dir = manifestFile.slice(0, manifestFile.lastIndexOf('/'));
        const tokensFile = `${dir}/tokens.css`;
        const inside = files.filter((file) => file.startsWith(`${dir}/`));
        return {
          dir,
          previewPages: inside.filter((file) => /\.html?$/i.test(file) && !isFrameWrapperHtmlFile(file)),
          tokensCss: present.has(tokensFile) ? tokensFile : null,
          componentsManifest: manifestFile,
          files: inside,
        };
      }
    }
    // A copy of the design system's tokens.css alone is a reference file; its directory stays product.
    if (sources.tokensCss.trim()) {
      const copies = files.filter((file) => /(^|\/)tokens\.css$/.test(file)).sort(byDepth).slice(0, MAX_PACKAGE_CANDIDATES);
      for (const tokensFile of copies) {
        const text = await deps.readTextFile(ctx, tokensFile).catch(() => null);
        if (text === null || normalizeCss(text) !== normalizeCss(sources.tokensCss)) continue;
        return { dir: null, previewPages: [], tokensCss: tokensFile, componentsManifest: null, files: [tokensFile] };
      }
    }
    return null;
  }

  async function htmlPages(ctx: DevHandoffContext, listed: DevHandoffProjectFile[], pkg: DevHandoffDesignSystemPackage | null): Promise<{ files: string[]; pages: string[]; skipped: DevHandoffSkippedPage[]; indexes: Map<string, PageVariantsIndex> }> {
    const files = listed.map((file) => file.name);
    const packageFiles = new Set(pkg?.files ?? []);
    // H5 V3: the states index rides the listing's sidecar; this costs no read.
    const indexes = new Map<string, PageVariantsIndex>();
    for (const file of listed) {
      const variants = file.artifactManifest?.metadata?.variants;
      if (variants && typeof variants === 'object' && (variants as { version?: unknown }).version === 1 && Array.isArray((variants as { states?: unknown }).states)) indexes.set(file.name, variants as PageVariantsIndex);
    }
    // The vendored design-system package is reference, not product screens.
    const candidates = listed.filter((file) => /\.html?$/i.test(file.name) && !isFrameWrapperHtmlFile(file.name) && !packageFiles.has(file.name));
    const skipped: DevHandoffSkippedPage[] = [];
    const pages: string[] = [];
    for (const file of candidates) {
      if (pages.length >= MAX_PAGES) skipped.push({ file: file.name, reason: 'too-many-pages' });
      else if (typeof file.size === 'number' && file.size > MAX_PAGE_BYTES) skipped.push({ file: file.name, reason: 'too-large' });
      else pages.push(file.name);
    }
    return { files, pages, skipped, indexes };
  }

  async function loadCatalog(ctx: DevHandoffContext): Promise<{ designSystem: { id: string; title: string | null } | null; catalog: DesignComponentCatalog | null; sources: DesignConformanceSources | null }> {
    const project = deps.getProject(ctx.projectId);
    const designSystemId = project?.designSystemId ?? null;
    if (!designSystemId) return { designSystem: null, catalog: null, sources: null };
    const loaded = await deps.loadDesignSystem(ctx, designSystemId);
    if (!loaded) return { designSystem: { id: designSystemId, title: null }, catalog: null, sources: null };
    let catalog: DesignComponentCatalog | null = null;
    if (loaded.sources.componentsManifestJson) {
      try {
        const manifest = JSON.parse(loaded.sources.componentsManifestJson) as ComponentsManifest;
        if (manifest && typeof manifest === 'object' && typeof manifest.brandId === 'string') {
          catalog = buildDesignComponentCatalog(manifest, loaded.sources.componentsHtml ? { fixtureHtml: loaded.sources.componentsHtml } : {});
        }
      } catch {
        catalog = null;
      }
    }
    return { designSystem: { id: loaded.id, title: loaded.title }, catalog, sources: loaded.sources };
  }

  type PageScan = { file: string; title: string | null; marks: Array<{ ref: string; odId: string | null }>; conformance: DesignConformanceSummary | null; declaredStates: string[]; references: string[] };

  /**
   * Reads each page once. `checkPage` runs while the HTML is in hand (the H1
   * check for the bundle), so no page is read twice and nothing is kept in
   * memory beyond the current page.
   */
  async function scanPages(
    ctx: DevHandoffContext,
    pages: string[],
    skipped: DevHandoffSkippedPage[],
    checkPage?: (file: string, html: string) => DesignConformanceSummary | null,
  ): Promise<PageScan[]> {
    const scans: PageScan[] = [];
    for (const file of pages) {
      const html = await deps.readTextFile(ctx, file);
      if (html === null) {
        skipped.push({ file, reason: 'unreadable' });
        continue;
      }
      if (html.length > MAX_PAGE_BYTES) {
        skipped.push({ file, reason: 'too-large' });
        continue;
      }
      let marks: PageScan['marks'] = [];
      try {
        marks = recognizeDesignComponents(html, null).elements.map((entry) => ({
          ref: entry.ref,
          odId: entry.element.attribs['data-od-id'] ?? null,
        }));
      } catch {
        marks = [];
      }
      // Declared states are read while the HTML is in hand (`variants=all`).
      let declaredStates: string[] = [];
      try { declaredStates = discoverPageStates(html); } catch { declaredStates = []; }
      scans.push({ file, title: pageTitle(html), marks, conformance: checkPage ? checkPage(file, html) : null, declaredStates, references: pageReferences(file, html) });
    }
    return scans;
  }

  function aggregate(
    scans: PageScan[],
    designSystemId: string | null,
    catalog: DesignComponentCatalog | null,
  ): { libs: PageComponentLib[]; components: ProjectComponentUsage[]; total: number } {
    const entries = new Map((catalog?.entries ?? []).map((entry) => [entry.ref, entry] as const));
    const usage = new Map<string, ProjectComponentUsage>();
    const firstSeen = new Map<string, number>();
    let order = 0;
    let total = 0;
    for (const scan of scans) {
      const perPage = new Map<string, { count: number; elementIds: string[] }>();
      for (const mark of scan.marks) {
        const parsed = parseDesignComponentRef(mark.ref);
        if (!parsed) continue;
        total += 1;
        const page = perPage.get(mark.ref) ?? { count: 0, elementIds: [] };
        page.count += 1;
        if (mark.odId) page.elementIds.push(mark.odId);
        perPage.set(mark.ref, page);
        if (!usage.has(mark.ref)) {
          const entry = entries.get(mark.ref);
          const libDisplayName = catalog ? designComponentLibDisplayName(catalog, parsed.lib) : parsed.lib;
          const docsUrl = catalog ? designComponentLibDocsUrl(catalog, parsed.lib) : undefined;
          const llmsUrl = catalog ? designComponentLibLlmsUrl(catalog, parsed.lib) : undefined;
          const gitlab = catalog ? designComponentLibGitLab(catalog, parsed.lib) : undefined;
          usage.set(mark.ref, {
            ref: mark.ref,
            lib: parsed.lib,
            name: parsed.name,
            displayName: entry?.displayName ?? parsed.name,
            libDisplayName,
            ...(entry?.tag ? { tag: entry.tag } : {}),
            ...(entry?.previewPage ? { previewPage: entry.previewPage } : {}),
            ...(entry?.previewPage && designSystemId ? { previewUrl: deps.previewUrlFor(designSystemId, entry.previewPage) } : {}),
            ...(docsUrl ? { docsUrl } : {}),
            ...(llmsUrl ? { llmsUrl } : {}),
            ...(gitlab ? { gitlab } : {}),
            known: entry !== undefined,
            count: 0,
            pages: [],
          });
          firstSeen.set(mark.ref, order++);
        }
      }
      for (const [ref, page] of perPage) {
        const component = usage.get(ref)!;
        component.count += page.count;
        component.pages.push({ file: scan.file, count: page.count, elementIds: page.elementIds });
      }
    }
    const libOrder = new Map((catalog?.libs ?? []).map((lib, index) => [lib.id, index] as const));
    const components = [...usage.values()].sort((left, right) => {
      const libDelta = (libOrder.get(left.lib) ?? libOrder.size) - (libOrder.get(right.lib) ?? libOrder.size);
      if (libDelta !== 0) return libDelta;
      if (left.lib !== right.lib) return left.lib.localeCompare(right.lib);
      if (right.count !== left.count) return right.count - left.count;
      return (firstSeen.get(left.ref) ?? 0) - (firstSeen.get(right.ref) ?? 0);
    });
    const used = new Set(components.map((component) => component.lib));
    const libs: PageComponentLib[] = [];
    for (const lib of catalog?.libs ?? []) {
      if (!used.has(lib.id)) continue;
      libs.push({ id: lib.id, displayName: lib.displayName, ...(lib.gitlab ? { gitlab: lib.gitlab } : {}), ...(lib.docsUrl ? { docsUrl: lib.docsUrl } : {}), ...(lib.llmsUrl ? { llmsUrl: lib.llmsUrl } : {}) });
      used.delete(lib.id);
    }
    for (const id of used) libs.push({ id, displayName: id });
    return { libs, components, total };
  }

  async function componentMap(ctx: DevHandoffContext): Promise<ProjectComponentMapResponse> {
    const listed = await listProject(ctx);
    const { designSystem, catalog, sources } = await loadCatalog(ctx);
    const pkg = await designSystemPackage(ctx, listed.map((file) => file.name), sources);
    const { pages, skipped } = await htmlPages(ctx, listed, pkg);
    const scans = await scanPages(ctx, pages, skipped);
    const { libs, components, total } = aggregate(scans, designSystem?.id ?? null, catalog);
    return { version: 1, projectId: ctx.projectId, designSystemId: designSystem?.id ?? null, libs, components, pages: scans.map((scan) => scan.file), total, skipped };
  }

  async function bundle(ctx: DevHandoffContext, options: DevHandoffBundleOptions = {}): Promise<DevHandoffBundle> {
    const project = deps.getProject(ctx.projectId);
    const variantsMode: DevHandoffVariantsMode = options.variants ?? 'indexed';
    const listed = await listProject(ctx);
    const { designSystem, catalog, sources } = await loadCatalog(ctx);
    const pkg = await designSystemPackage(ctx, listed.map((file) => file.name), sources);
    const { files, pages, skipped, indexes } = await htmlPages(ctx, listed, pkg);
    // One design system, one preparation (token table, component catalog,
    // fixture allowances); every page is then a pure check on HTML we hold.
    let prepared: PreparedDesignConformanceSources | null = null;
    if (sources && designSystem) {
      try { prepared = prepareDesignConformanceSources(sources); } catch { prepared = null; }
    }
    const checkPage = prepared && sources && designSystem
      ? (file: string, html: string): DesignConformanceSummary | null => {
        try {
          const report = checkDesignConformance({ html, sources, designSystem: { id: designSystem.id, title: designSystem.title }, file, prepared });
          if (report.skipped) {
            // A declined check is not a clean page: it is reported, not counted.
            skipped.push({ file, reason: report.skipped.reason === 'too-deep' ? 'conformance-too-deep' : 'conformance-too-large' });
            return null;
          }
          return report.summary;
        } catch {
          return null;
        }
      }
      : undefined;
    const scans = await scanPages(ctx, pages, skipped, checkPage);
    const { libs, components } = aggregate(scans, designSystem?.id ?? null, catalog);

    const specLoaded = await deps.readSpec(ctx).catch(() => null);
    const flow = await deps.flowStatus(ctx).catch(() => null);
    const screenByFile = new Map<string, string>();
    for (const screen of specLoaded?.spec.screens ?? []) {
      if (!screen.retired && !screenByFile.has(screen.file)) screenByFile.set(screen.file, screen.id);
    }
    const captureByFile = new Map<string, DevHandoffPage['screenshot']>();
    // State captures are keyed `file\u0000state`; only states the bundle lists read them (never captured here).
    const captureByState = new Map<string, DevHandoffScreenshot>();
    for (const node of flow?.nodes ?? []) {
      if (node.retired || !node.capture.imageUrl) continue;
      const target = node.state === null ? captureByFile : captureByState;
      const key = node.state === null ? node.file : `${node.file}\u0000${node.state}`;
      const existing = target.get(key);
      if (existing?.status === 'fresh') continue;
      const imageName = node.capture.imageUrl.split('/').pop() ?? '';
      target.set(key, {
        imageUrl: node.capture.imageUrl,
        ...(/^[a-f0-9]{64}\.png$/.test(imageName) ? { imagePath: `od-flow/images/${imageName}` } : {}),
        width: node.viewport.width,
        height: node.viewport.height,
        ...(node.capture.capturedAt ? { capturedAt: node.capture.capturedAt } : {}),
        status: node.capture.status === 'fresh' ? 'fresh' : 'stale',
      });
    }
    const variantsFor = (scan: PageScan): DevHandoffPageVariant[] | undefined => {
      if (variantsMode === 'none') return undefined;
      const index = indexes.get(scan.file);
      const copies = new Map((index?.copies ?? []).map((copy) => [copy.state, copy.file]));
      const rows = new Map<string, DevHandoffPageVariant>();
      for (const entry of index?.states ?? []) {
        rows.set(entry.state, {
          state: entry.state,
          label: entry.label ?? null,
          axes: entry.axes ?? null,
          apply: copies.has(entry.state) ? 'copy' : 'page',
          source: entry.source,
          ...(copies.has(entry.state) ? { file: copies.get(entry.state)! } : {}),
          conformance: entry.conformance ?? null,
          ...(entry.conformanceScope ? { conformanceScope: entry.conformanceScope } : {}),
          screenshot: captureByState.get(`${scan.file}\u0000${entry.state}`) ?? null,
        });
      }
      if (variantsMode === 'all') {
        for (const state of scan.declaredStates) {
          if (rows.has(state)) continue;
          rows.set(state, { state, label: null, axes: null, apply: 'page', source: 'page', conformance: null, screenshot: captureByState.get(`${scan.file}\u0000${state}`) ?? null });
        }
      }
      return [...rows.values()];
    };

    const scannedPages = scans.map((scan) => scan.file);
    const fileMap = designFileMap(entryFileOf(scannedPages, files), files);
    const pageRows: DevHandoffPage[] = [];
    let checked = 0;
    let pagesWithIssues = 0;
    let issues = 0;
    for (const scan of scans) {
      const conformance = scan.conformance;
      if (conformance) {
        checked += 1;
        if (!conformance.ok) pagesWithIssues += 1;
        issues += conformance.issueCount;
      }
      pageRows.push({
        file: scan.file,
        title: scan.title,
        role: roleFor(scan.file, fileMap.entryFile, scannedPages.length),
        componentCount: scan.marks.filter((mark) => parseDesignComponentRef(mark.ref) !== null).length,
        conformance,
        specScreenId: screenByFile.get(scan.file) ?? null,
        screenshot: captureByFile.get(scan.file) ?? null,
        ...(variantsMode === 'none' ? {} : { variants: variantsFor(scan) ?? [] }),
      });
    }

    // A page with no capture is listed, not silently missing from the screenshots.
    for (const row of pageRows) {
      if (!row.screenshot) skipped.push({ file: row.file, reason: 'no-screenshot' });
    }

    return {
      version: 1,
      projectId: ctx.projectId,
      projectName: project?.name?.trim() || ctx.projectId,
      generatedAt: now(),
      designSystem,
      entryFile: scannedPages.length > 0 ? fileMap.entryFile : null,
      files,
      sources: sourcesOf(listed, new Set(scans.flatMap((scan) => scan.references))),
      designSystemPackage: pkg,
      pages: pageRows,
      libs,
      components,
      tokens: prepared ? tokensFrom(prepared) : [],
      tokensCss: sources?.tokensCss ?? null,
      spec: specLoaded?.spec ?? null,
      specOutdated: specLoaded?.outdated ?? null,
      conformance: prepared ? { checked, pagesWithIssues, issues, ok: pagesWithIssues === 0 } : null,
      skipped,
    };
  }

  return { componentMap, bundle };
}

export type DevHandoffService = ReturnType<typeof createDevHandoffService>;

/**
 * #88: the files a written package ships under `src/`. Daemon-reserved trees
 * never ship; a `vendor/` file ships only when a product page references it.
 */
function sourcesOf(listed: DevHandoffProjectFile[], referenced: ReadonlySet<string>): DevHandoffSources {
  const files: string[] = [];
  const omitted: NonNullable<DevHandoffSources['omitted']> = [];
  const sizes: Record<string, number> = {};
  for (const file of listed) {
    const segments = file.name.split('/');
    if (segments.some((segment) => RESERVED_SOURCE_SEGMENTS.has(segment.toLowerCase()))) continue;
    if (segments.slice(0, -1).some((segment) => segment.toLowerCase() === 'vendor') && !referenced.has(file.name)) continue;
    if (typeof file.size === 'number' && file.size > MAX_SOURCE_FILE_BYTES) omitted.push({ file: file.name, reason: 'too-large' });
    else if (files.length >= MAX_SOURCE_FILES) omitted.push({ file: file.name, reason: 'too-many-files' });
    else {
      files.push(file.name);
      if (typeof file.size === 'number') sizes[file.name] = file.size;
    }
  }
  return { dir: 'src', files, sizes, ...(omitted.length > 0 ? { omitted } : {}) };
}

/** Project paths a page loads through `src` / `href`, resolved against the page's directory. */
function pageReferences(file: string, html: string): string[] {
  const refs = new Set<string>();
  const base = path.posix.dirname(file);
  for (const match of html.matchAll(/\b(?:src|href)\s*=\s*["']([^"']+)["']/gi)) {
    const raw = match[1]!.trim().replace(/[?#].*$/, '');
    if (!raw || /^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('//')) continue;
    let decoded = raw;
    try { decoded = decodeURIComponent(raw); } catch { decoded = raw; }
    const resolved = decoded.startsWith('/') ? path.posix.normalize(decoded.slice(1)) : path.posix.normalize(path.posix.join(base, decoded));
    if (!resolved.startsWith('..')) refs.add(resolved);
  }
  return [...refs];
}

function normalizeCss(css: string): string {
  return css.replace(/\s+/g, ' ').trim();
}

function entryFileOf(pages: string[], files: string[]): string {
  return pages.find((name) => /(^|\/)index\.html?$/i.test(name)) ?? pages[0] ?? files[0] ?? 'index.html';
}

function roleFor(file: string, entryFile: string, pageCount: number): DevHandoffPageRole {
  if (/(^|\/)(landing|marketing)\.html?$/i.test(file) || /landing|marketing/i.test(file)) return 'landing-page';
  if (/widget|live-activity|lock-screen|home-screen/i.test(file)) return 'os-widget-surface';
  if (file === entryFile) return pageCount > 1 && /(^|\/)index\.html?$/i.test(file) ? 'launcher-overview' : 'entry';
  return 'screen';
}

function pageTitle(html: string): string | null {
  const match = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const text = match?.[1]?.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, 160) : null;
}

function tokensFrom(prepared: PreparedDesignConformanceSources): DevHandoffToken[] {
  return [...prepared.tokens.tokens.values()].map((token) => ({
    name: token.name,
    value: token.raw,
    ...(token.resolved !== undefined && token.resolved !== token.raw ? { resolved: token.resolved } : {}),
    category: token.category,
  }));
}
