/**
 * The `DESIGN-HANDOFF.md` / `DESIGN-MANIFEST.json` pair that travels with every
 * export — the project archive the daemon streams, the single-file zip the web
 * builds, and `od handoff bundle` — rendered from ONE source so the three
 * never drift. The optional `handoff` facts (H6) add the design system's
 * component identities, tokens, requirement spec and conformance results.
 */

import type { DesignConformanceSummary } from '../api/design-conformance.js';
import type {
  DevHandoffBundle,
  DevHandoffConformance,
  DevHandoffPage,
  DevHandoffPageVariant,
  DevHandoffSkippedPage,
  DevHandoffToken,
  ProjectComponentMapResponse,
  ProjectComponentUsage,
} from '../api/dev-handoff.js';
import type { PageComponentLib } from '../api/design-components.js';
import type { DevHandoffDesignSystemPackage } from '../api/dev-handoff.js';
import { DESIGN_LOOM_PRODUCT } from '@open-design/release';

export const DESIGN_HANDOFF_FILENAME = 'DESIGN-HANDOFF.md';
export const DESIGN_MANIFEST_FILENAME = 'DESIGN-MANIFEST.json';
/** Files `od handoff bundle` and the "开发交付包" export write next to the pair. */
export const HANDOFF_BUNDLE_FILENAME = 'handoff.json';
export const HANDOFF_COMPONENTS_FILENAME = 'components.json';
export const HANDOFF_SPEC_FILENAME = 'spec.json';
export const HANDOFF_SCREENSHOTS_DIR = 'screenshots';
/** #88: where a written handoff package ships the project's own files. */
export const HANDOFF_SOURCES_DIR = 'src';

/** Design-system facts the renderers fold into the pair. */
export interface DesignHandoffFacts {
  designSystem: { id: string; title: string | null } | null;
  libs: PageComponentLib[];
  components: ProjectComponentUsage[];
  tokens: DevHandoffToken[];
  spec: { screens: number; outdatedSections: number } | null;
  conformance: DevHandoffConformance | null;
  pages: Array<Pick<DevHandoffPage, 'file' | 'title' | 'componentCount' | 'specScreenId' | 'screenshot' | 'variants'> & { conformance: Pick<DesignConformanceSummary, 'ok' | 'issueCount'> | null }>;
  /** Pages the facts do not cover; optional for callers that render from a complete scan. */
  skipped?: DevHandoffSkippedPage[];
  /** #88: the vendored design-system package, listed as reference instead of as screens. */
  designSystemPackage?: DevHandoffDesignSystemPackage | null;
  /** #88: project files a written package does not carry (left out on purpose, or unreadable when written). */
  sourcesNotShipped?: Array<{ file: string; reason: 'too-large' | 'too-many-files' | 'size-cap' | 'unreadable' }>;
}

export interface DesignHandoffRenderInput {
  title: string;
  entryFile: string;
  files?: string[];
  kind?: 'html' | 'react';
  handoff?: DesignHandoffFacts;
  /**
   * #88: where the listed files live relative to the guide. Absent: next to
   * it (the project archive). A directory (`src`): the handoff package ships
   * them there and every path the guide names is prefixed. `null`: a
   * facts-only handoff package that ships no files; paths stay project-relative.
   */
  sourceRoot?: string | null;
}

/** The facts a bundle carries, in the shape the renderers take. */
export function designHandoffFactsFromBundle(bundle: DevHandoffBundle): DesignHandoffFacts {
  return {
    designSystem: bundle.designSystem,
    libs: bundle.libs,
    components: bundle.components,
    tokens: bundle.tokens,
    spec: bundle.spec ? { screens: bundle.spec.screens.length, outdatedSections: bundle.specOutdated?.sections.filter((section) => section.reasons.length > 0).length ?? 0 } : null,
    conformance: bundle.conformance,
    ...(bundle.skipped.length > 0 ? { skipped: bundle.skipped } : {}),
    ...(bundle.designSystemPackage ? { designSystemPackage: bundle.designSystemPackage } : {}),
    ...(bundle.sources && ((bundle.sources.omitted?.length ?? 0) + (bundle.sources.missing?.length ?? 0)) > 0
      ? { sourcesNotShipped: [...(bundle.sources.omitted ?? []), ...(bundle.sources.missing ?? []).map((file) => ({ file, reason: 'unreadable' as const }))] }
      : {}),
    pages: bundle.pages.map((page) => ({
      file: page.file,
      title: page.title,
      componentCount: page.componentCount,
      specScreenId: page.specScreenId,
      screenshot: page.screenshot,
      conformance: page.conformance ? { ok: page.conformance.ok, issueCount: page.conformance.issueCount } : null,
      ...(page.variants ? { variants: page.variants } : {}),
    })),
  };
}

/**
 * #88: the render input of a written handoff package (`od handoff bundle
 * --out`, the "开发交付包" zip). The guide lists the product files only — the
 * vendored design-system package has its own reference section — and, when
 * the package ships them, names them under `src/`.
 */
export function handoffPackageRenderInput(bundle: DevHandoffBundle, options: { sourcesIncluded: boolean; files?: string[] }): DesignHandoffRenderInput {
  const packageFiles = new Set(bundle.designSystemPackage?.files ?? []);
  const files = (options.files ?? bundle.sources?.files ?? bundle.files).filter((file) => !packageFiles.has(file));
  return {
    title: bundle.projectName,
    entryFile: bundle.entryFile ?? 'index.html',
    files,
    handoff: designHandoffFactsFromBundle(bundle),
    // A bundle from a daemon that predates `sources` renders as before.
    ...(bundle.sources === undefined ? {} : { sourceRoot: options.sourcesIncluded && bundle.sources ? bundle.sources.dir : null }),
  };
}

/**
 * Where a page's screenshot lands inside a written bundle (`od handoff bundle
 * --out`, the "开发交付包" zip): `screenshots/<page>.png`, one per page, the
 * page path flattened so `pages/order-list.html` → `screenshots/pages-order-list.png`.
 */
export function handoffScreenshotPath(file: string): string {
  const slug = file.replace(/\.html?$/i, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'page';
  return `${HANDOFF_SCREENSHOTS_DIR}/${slug}.png`;
}

/** The `components.json` of a written bundle: the project-wide component map the bundle already carries. */
export function componentMapFromBundle(bundle: DevHandoffBundle): ProjectComponentMapResponse {
  return {
    version: 1,
    projectId: bundle.projectId,
    designSystemId: bundle.designSystem?.id ?? null,
    libs: bundle.libs,
    components: bundle.components,
    pages: bundle.pages.map((page) => page.file),
    total: bundle.components.reduce((sum, component) => sum + component.count, 0),
    skipped: bundle.skipped.filter((entry) => !entry.reason.startsWith('conformance-') && entry.reason !== 'no-screenshot'),
  };
}

/**
 * The bundle with daemon-relative URLs (`/api/...` preview pages and
 * screenshots) resolved against the daemon origin, so a bundle written to
 * disk or zipped still points at something a reader can open.
 */
export function absolutizeBundleUrls(bundle: DevHandoffBundle, origin: string): DevHandoffBundle {
  const base = origin.replace(/\/$/, '');
  const abs = (url: string) => (url.startsWith('/') ? `${base}${url}` : url);
  return {
    ...bundle,
    components: bundle.components.map((component) => (component.previewUrl ? { ...component, previewUrl: abs(component.previewUrl) } : component)),
    pages: bundle.pages.map((page) => (page.screenshot ? { ...page, screenshot: { ...page.screenshot, imageUrl: abs(page.screenshot.imageUrl) } } : page)),
  };
}

/**
 * The bundle as written to disk: screenshots point at the local
 * `screenshots/<page>.png` files (only for pages whose image was saved).
 */
export function localizeBundleScreenshots(bundle: DevHandoffBundle, saved: ReadonlySet<string>): DevHandoffBundle {
  return {
    ...bundle,
    pages: bundle.pages.map((page) => (page.screenshot && saved.has(page.file)
      ? { ...page, screenshot: { ...page.screenshot, imagePath: handoffScreenshotPath(page.file) } }
      : page)),
  };
}

const MAX_TOKENS_IN_MARKDOWN = 60;

/**
 * Markdown sections for the design-system facts. Written for the coding
 * agent: which design-system component each marked element is, where its
 * preview page and docs are, which tokens to paste, where the spec lives.
 */
function renderDesignSystemSections(handoff: DesignHandoffFacts | undefined, root: (file: string) => string): string {
  if (!handoff) return '';
  const parts: string[] = [];
  const cli = DESIGN_LOOM_PRODUCT.cliName;
  if (handoff.designSystem) {
    const marked = handoff.components.length > 0;
    parts.push(`## Design system
- Active design system: \`${handoff.designSystem.title ?? handoff.designSystem.id}\` (\`${handoff.designSystem.id}\`)
${marked
    ? '- Every element that is an instance of a design-system component carries `data-od-component="<lib>/<name>"` on its root. Map each `lib/name` below onto the matching component of your own component library (the `tag` column is the library\'s element name); do not re-draw them from scratch.'
    : `- No element is marked as a design-system component yet — run \`${cli} page annotate <projectId> <file>\` / 「识别组件」 in the viewer, then regenerate. Until then, match components by eye against the design system's preview pages${handoff.designSystemPackage?.previewPages.length ? ' (listed under "Design system reference")' : ''}.`}${handoff.libs.length > 0 ? '\n' : ''}${handoff.libs.length > 0 ? handoff.libs.map((lib) => `- Library \`${lib.id}\`: ${lib.displayName}${lib.docsUrl ? ` — docs ${lib.docsUrl}` : ''}${lib.llmsUrl ? ` — LLM docs ${lib.llmsUrl} (read this first)` : ''}${lib.gitlab ? ` — repo ${lib.gitlab}` : ''}`).join('\n') : ''}
`);
  }
  if (handoff.designSystemPackage) {
    const pkg = handoff.designSystemPackage;
    const others = pkg.files.filter((file) => !pkg.previewPages.includes(file) && file !== pkg.tokensCss && file !== pkg.componentsManifest);
    parts.push(`## Design system reference
${pkg.dir !== null
    ? `\`${root(pkg.dir)}/\` is the design system's own package, vendored into the project. It is reference material, not product screens: do not implement its preview pages as routes; it is left out of the entry points, the implementation sequence and the conformance counts.`
    : 'A copy of the design system\'s `tokens.css` sits in the project. It is the design system\'s file, not one of the product\'s stylesheets: import it, do not fork it.'}
${pkg.tokensCss ? `- Tokens: \`${root(pkg.tokensCss)}\`\n` : ''}${pkg.componentsManifest ? `- Component manifest: \`${root(pkg.componentsManifest)}\`\n` : ''}${pkg.previewPages.length > 0 ? `- Preview pages (${pkg.previewPages.length}):\n${pkg.previewPages.map((file) => `  - \`${root(file)}\``).join('\n')}\n` : ''}${others.length > 0 ? `- Other package files: ${others.length}\n` : ''}`);
  }
  if (handoff.components.length > 0) {
    const rows = handoff.components.map((component) => {
      const pages = component.pages.map((page) => `\`${page.file}\` ×${page.count}`).join(', ');
      return `| \`${component.ref}\` | ${component.libDisplayName} | ${component.displayName} | ${component.tag ? `\`${component.tag}\`` : '—'} | ${component.count} | ${pages || '—'} | ${component.previewPage ? `\`${component.previewPage}\`` : '—'} |`;
    });
    parts.push(`## Design system components used
Total instances: ${handoff.components.reduce((sum, component) => sum + component.count, 0)} across ${handoff.components.length} component${handoff.components.length === 1 ? '' : 's'}. \`components.json\` (when present) carries the same table with every instance's \`data-od-id\`.

| data-od-component | Library | Component | Element | Count | Pages | Preview page |
| --- | --- | --- | --- | --- | --- | --- |
${rows.join('\n')}
${handoff.components.some((component) => !component.known) ? '\nRows marked in `components.json` with `known: false` name a component the active design system does not declare; treat them as custom blocks.\n' : ''}`);
  }
  if (handoff.tokens.length > 0) {
    const shown = handoff.tokens.slice(0, MAX_TOKENS_IN_MARKDOWN);
    const rows = shown.map((token) => `| \`${token.name}\` | \`${token.value}\` | ${token.resolved !== undefined && token.resolved !== token.value ? `\`${token.resolved}\`` : ''} | ${token.category} |`);
    parts.push(`## Design tokens
The design system's \`tokens.css\` is the binding contract; every \`var(--*)\` in the pages resolves against it. Paste it verbatim before porting components.

| Token | Value | Resolved | Category |
| --- | --- | --- | --- |
${rows.join('\n')}
${handoff.tokens.length > shown.length ? `\n… and ${handoff.tokens.length - shown.length} more in \`${DESIGN_MANIFEST_FILENAME}\` → \`designTokens\`.\n` : ''}`);
  }
  if (!handoff.spec) {
    parts.push(`## Requirement spec
No requirement spec (\`docs/project.spec.json\`) — \`${cli} doc spec update\`
`);
  } else {
    parts.push(`## Requirement spec
- \`docs/project.spec.json\` (also \`spec.json\` in a handoff bundle) holds ${handoff.spec.screens} screen${handoff.spec.screens === 1 ? '' : 's'} with flows, state machines, rules, fields and acceptance criteria. Read it before implementing logic; its element annotations bind to the pages' \`data-od-id\`.
${handoff.spec.outdatedSections > 0 ? `- ${handoff.spec.outdatedSections} section${handoff.spec.outdatedSections === 1 ? ' is' : 's are'} marked outdated against the current pages; prefer the page where they disagree and flag the gap.\n` : ''}`);
  }
  if (handoff.conformance) {
    const pagesWithIssues = handoff.pages.filter((page) => page.conformance && !page.conformance.ok);
    parts.push(`## Design conformance
- ${handoff.conformance.checked} page${handoff.conformance.checked === 1 ? '' : 's'} checked against the design system: ${handoff.conformance.ok ? 'no blocking issues' : `${handoff.conformance.issues} issue${handoff.conformance.issues === 1 ? '' : 's'} on ${handoff.conformance.pagesWithIssues} page${handoff.conformance.pagesWithIssues === 1 ? '' : 's'}`}.
${pagesWithIssues.length > 0 ? `${pagesWithIssues.map((page) => `- \`${page.file}\`: ${page.conformance!.issueCount} issue${page.conformance!.issueCount === 1 ? '' : 's'} (raw values or unknown component classes — keep the design system's tokens/components in the implementation)`).join('\n')}\n` : ''}`);
  }
  if (handoff.pages.some((page) => page.screenshot)) {
    parts.push(`## Screenshots
${handoff.pages.filter((page) => page.screenshot).map((page) => `- \`${page.file}\`${page.title ? ` — ${page.title}` : ''}: \`${page.screenshot!.imagePath ?? page.screenshot!.imageUrl}\`${page.screenshot!.status === 'stale' ? ' (older than the current page)' : ''}`).join('\n')}
`);
  }
  // H5 V3: the named states each page can be shown in, with how to reach them.
  const pagesWithStates = handoff.pages.filter((page) => page.variants && page.variants.length > 0);
  if (pagesWithStates.length > 0) {
    parts.push(`## Page states
A page can be opened in a named state with \`?od-state=<state>\`; a copy state lives in the file named.
${pagesWithStates.map((page) => `- \`${page.file}\`${page.title ? ` — ${page.title}` : ''}\n${page.variants!.map((variant) => `  - \`${variant.state}\`${variant.label && variant.label !== variant.state ? ` (${variant.label})` : ''}: ${variant.apply === 'copy' ? `copy \`${variant.file ?? ''}\`` : 'page state'}, ${VARIANT_SOURCE_TEXT[variant.source]}${variant.conformance ? `, ${variantConformanceText(variant)}` : ''}${variant.screenshot ? `, screenshot \`${variant.screenshot.imagePath ?? variant.screenshot.imageUrl}\`` : ''}`).join('\n')}`).join('\n')}
`);
  }
  if (handoff.skipped && handoff.skipped.length > 0) {
    parts.push(`## Pages not covered
The lists above are incomplete for these pages; read them directly.
${handoff.skipped.map((entry) => `- \`${root(entry.file)}\`: ${SKIP_REASON_TEXT[entry.reason]}`).join('\n')}
`);
  }
  return parts.length > 0 ? `${parts.join('\n')}\n` : '';
}

/** A page-scoped summary is the static page's count, shared by every add-state state: say so instead of presenting it as the state's verdict. */
function variantConformanceText(variant: DevHandoffPageVariant): string {
  const summary = variant.conformance!;
  const verdict = summary.ok ? 'on spec' : `${summary.issueCount} design issue${summary.issueCount === 1 ? '' : 's'}`;
  return variant.conformanceScope === 'page' ? `page-level check (shared by the page's states): ${verdict}` : verdict;
}

const VARIANT_SOURCE_TEXT: Record<DevHandoffPageVariant['source'], string> = {
  page: 'declared by the page',
  promoted: 'promoted from the states grid',
  agent: 'built by the agent',
};

const SOURCE_NOT_SHIPPED_TEXT: Record<NonNullable<DesignHandoffFacts['sourcesNotShipped']>[number]['reason'], string> = {
  'too-large': 'larger than one handoff carries',
  'too-many-files': 'beyond the number of files one handoff carries',
  'size-cap': 'beyond the package size cap',
  unreadable: 'could not be read when the package was written',
};

const SKIP_REASON_TEXT: Record<DevHandoffSkippedPage['reason'], string> = {
  'too-many-pages': 'beyond the number of pages one handoff scans — not listed in pages or components',
  'too-large': 'larger than one handoff reads — not listed in pages or components',
  unreadable: 'could not be read — not listed in pages or components',
  'conformance-too-large': 'listed, but too large for the design-system check',
  'conformance-too-deep': 'listed, but nested too deeply for the design-system check',
  'no-screenshot': 'listed, but has no screenshot yet — open the page itself, or capture it in the Flow view and regenerate',
};

// A file is treated as a preview-chrome wrapper only when it lives inside
// a frames/ or device-frames/ directory, or its filename is an unambiguous
// wrapper template (browser-chrome.html, device-frame.html).  Filenames
// like phone.html or iphone-upgrade.html are legitimate product-screen
// deliverables and must not be dropped from manifest screens.
const FRAME_WRAPPER_FILE_RE = /(^|\/)(frames?\/|device-frames?\/)|(^|\/)(browser-chrome|device-frame)\.html?$/i;

export function isFrameWrapperHtmlFile(file: string): boolean {
  return FRAME_WRAPPER_FILE_RE.test(file);
}

export type DesignFileMap = {
  files: string[];
  htmlFiles: string[];
  screenHtmlFiles: string[];
  cssFiles: string[];
  jsFiles: string[];
  assetFiles: string[];
  entryFile: string;
};

export function designFileMap(entryFile: string, files?: string[]): DesignFileMap {
  const all = Array.from(new Set([entryFile, ...(files ?? [])])).sort((a, b) => a.localeCompare(b));
  const htmlFiles = all.filter((name) => /\.html?$/i.test(name));
  const screenHtmlFiles = htmlFiles.filter((name) => !isFrameWrapperHtmlFile(name));
  const cssFiles = all.filter((name) => /\.css$/i.test(name));
  const jsFiles = all.filter((name) => /\.[cm]?[jt]sx?$/i.test(name));
  const assetFiles = all.filter((name) => !htmlFiles.includes(name) && !cssFiles.includes(name) && !jsFiles.includes(name));
  const preferredEntryFile = !isFrameWrapperHtmlFile(entryFile)
    ? entryFile
    : screenHtmlFiles.find((name) => /(^|\/)index\.html$/i.test(name)) || screenHtmlFiles[0] || entryFile;
  return { files: all, htmlFiles, screenHtmlFiles, cssFiles, jsFiles, assetFiles, entryFile: preferredEntryFile };
}

export function buildDesignManifestContent(opts: DesignHandoffRenderInput): string {
  const title = opts.title || 'Design Loom artifact';
  const requestedEntryFile = opts.entryFile || 'index.html';
  const { files, htmlFiles, screenHtmlFiles, cssFiles, jsFiles, assetFiles, entryFile } = designFileMap(requestedEntryFile, opts.files);
  const screenFiles = screenHtmlFiles.length > 0 ? screenHtmlFiles : [entryFile];
  // #88: paths name where the file is in this package (`src/<path>` in a handoff package).
  const root = (file: string) => (opts.sourceRoot ? `${opts.sourceRoot}/${file}` : file);
  return JSON.stringify({
    schema: 'open-design.design-manifest.v1',
    title,
    kind: opts.kind ?? 'html',
    entryFile: root(entryFile),
    ...(opts.sourceRoot ? { sourceRoot: opts.sourceRoot } : opts.sourceRoot === null ? { sourceRoot: null, sourcesIncluded: false } : {}),
    sourceFiles: {
      all: files.map(root),
      html: htmlFiles.map(root),
      css: cssFiles.map(root),
      scriptsAndComponents: jsFiles.map(root),
      assets: assetFiles.map(root),
    },
    screens: screenFiles.map((file) => {
      const isIndex = /(^|\/)index\.html?$/i.test(file);
      const isLanding = /(^|\/)(landing|marketing)\.html?$/i.test(file) || /landing|marketing/i.test(file);
      const isOsWidget = /widget|live-activity|lock-screen|home-screen/i.test(file);
      const isApp = /app|dashboard|workspace|generator|translator|editor|screen/i.test(file);
      return {
        file: root(file),
        role: isIndex && screenFiles.length > 1 ? 'launcher-overview' : isLanding ? 'landing-page' : isOsWidget ? 'os-widget-surface' : isApp ? 'product-screen' : 'screen',
        implementationNote: isIndex && screenFiles.length > 1
          ? 'Use this as the navigation/overview entry only; implement each linked screen file as its own route/surface.'
          : 'Preserve visual hierarchy, responsive behavior, and interactive states from this screen.',
      };
    }),
    screenFilePolicy: {
      mode: 'screen-file-first',
      entryFileRole: screenFiles.length > 1 && /(^|\/)index\.html?$/i.test(entryFile) ? 'launcher-overview' : 'primary-screen',
      rules: [
        'Each distinct user-facing screen or surface must be delivered and implemented as its own file/route.',
        'If a landing page is present or requested, keep it in landing.html and do not merge it into the product app screen.',
        'When multiple HTML screens exist, index.html is a launcher/overview only; it must not be treated as the combined final UI.',
        'Keep product app screens, landing pages, platform screens, and OS widget surfaces separate in production code.',
      ],
    },
    appModules: [
      'Identify domain-specific in-app modules from the exported UI; do not reduce them to generic cards.',
      'For each major module, implement purpose, default/loading/empty/error/success states, and responsive behavior.',
      'Keep app modules separate from OS home-screen widgets in the production component model.',
    ],
    osWidgets: [
      'If the export includes home-screen, lock-screen, Live Activity, tablet glance, or Android widget surfaces, implement them as platform quick-access surfaces outside the app UI.',
      'If none are present, do not invent OS widgets unless the product requirements request them.',
    ],
    landingPage: {
      detection: 'Inspect files and screen names for a marketing/landing page surface. If present, keep it separate from product app screens.',
      requiredSections: ['hero', 'value props', 'product proof/screenshots', 'feature proof', 'CTA'],
    },
    tokens: {
      source: (cssFiles.length > 0 ? cssFiles : [entryFile]).map(root),
      required: ['background', 'surface', 'foreground', 'muted text', 'border', 'accent', 'radius', 'shadow', 'spacing', 'type scale', 'motion'],
      note: 'Extract/freeze tokens before framework implementation so coding tools do not substitute default theme colors or typography.',
    },
    interactions: {
      source: (jsFiles.length > 0 ? jsFiles : [entryFile]).map(root),
      requiredStates: ['default', 'hover', 'focus', 'active', 'disabled', 'loading', 'empty', 'error', 'success'],
      requiredBehaviors: ['forms/validation where present', 'tabs/filters where present', 'dialogs/sheets/drawers where present', 'copy/generate/share actions where present', 'player or quick controls where present'],
      note: 'If the prototype is static, derive missing behavior from visible controls and document it before coding.',
    },
    responsiveViewports: [
      { name: 'mobile-compact', width: 360, height: 800, category: 'mobile', mustAvoidHorizontalScroll: true },
      { name: 'mobile-standard', width: 390, height: 844, category: 'mobile', mustAvoidHorizontalScroll: true },
      { name: 'mobile-large', width: 430, height: 932, category: 'mobile', mustAvoidHorizontalScroll: true },
      { name: 'foldable-small-tablet', width: 600, height: 960, category: 'foldable-tablet', mustAvoidHorizontalScroll: true },
      { name: 'tablet-portrait', width: 820, height: 1180, category: 'tablet', mustAvoidHorizontalScroll: true },
      { name: 'tablet-landscape', width: 1024, height: 768, category: 'tablet', mustAvoidHorizontalScroll: true },
      { name: 'laptop', width: 1366, height: 768, category: 'desktop', mustAvoidHorizontalScroll: true },
      { name: 'desktop', width: 1440, height: 900, category: 'desktop', mustAvoidHorizontalScroll: true },
      { name: 'wide', width: 1920, height: 1080, category: 'wide', mustAvoidHorizontalScroll: true },
    ],
    implementationChecklist: [
      'Open entryFile first and map screens, modules, tokens, and interactions.',
      'Extract tokens before writing framework components.',
      'Implement app-specific modules with real states instead of generic card grids.',
      'Preserve or rebuild JS interactions for meaningful UX actions.',
      'Validate screenshots at desktop/tablet/mobile viewports with no horizontal overflow.',
      'Keep landing pages, in-app modules, and OS widgets as separate implementation surfaces.',
    ],
    ...designHandoffManifestExtras(opts.handoff),
  }, null, 2);
}

/**
 * H6: the machine-readable half of the design-system facts. Component
 * identities are the design system's (`lib/name`, element `tag`, preview page),
 * never code paths — the coding agent maps them onto its own component
 * library. Omitted entirely when the export has no design-system facts.
 */
function designHandoffManifestExtras(handoff: DesignHandoffFacts | undefined): Record<string, unknown> {
  if (!handoff) return {};
  const extras: Record<string, unknown> = {};
  if (handoff.designSystem) extras.designSystem = handoff.designSystem;
  if (handoff.libs.length > 0) extras.componentLibraries = handoff.libs;
  if (handoff.components.length > 0) {
    extras.components = handoff.components.map((component) => ({
      ref: component.ref,
      lib: component.lib,
      name: component.name,
      displayName: component.displayName,
      libDisplayName: component.libDisplayName,
      ...(component.tag ? { tag: component.tag } : {}),
      ...(component.previewPage ? { previewPage: component.previewPage } : {}),
      ...(component.docsUrl ? { docsUrl: component.docsUrl } : {}),
      ...(component.llmsUrl ? { llmsUrl: component.llmsUrl } : {}),
      ...(component.gitlab ? { gitlab: component.gitlab } : {}),
      count: component.count,
      pages: component.pages,
      attribute: `data-od-component="${component.ref}"`,
    }));
  }
  if (handoff.tokens.length > 0) {
    extras.designTokens = handoff.tokens.map((token) => ({
      name: token.name,
      value: token.value,
      ...(token.resolved !== undefined && token.resolved !== token.value ? { resolved: token.resolved } : {}),
      category: token.category,
    }));
  }
  if (handoff.spec) {
    extras.requirementSpec = {
      file: 'docs/project.spec.json',
      screens: handoff.spec.screens,
      ...(handoff.spec.outdatedSections > 0 ? { outdatedSections: handoff.spec.outdatedSections } : {}),
    };
  }
  if (handoff.conformance) extras.designConformance = handoff.conformance;
  if (handoff.skipped && handoff.skipped.length > 0) extras.skippedPages = handoff.skipped;
  if (handoff.designSystemPackage) extras.designSystemPackage = handoff.designSystemPackage;
  if (!handoff.spec) extras.requirementSpec = null;
  if (handoff.pages.length > 0) {
    extras.pageFacts = handoff.pages.map((page) => ({
      file: page.file,
      ...(page.title ? { title: page.title } : {}),
      componentCount: page.componentCount,
      ...(page.specScreenId ? { specScreenId: page.specScreenId } : {}),
      ...(page.conformance ? { conformance: { ok: page.conformance.ok, issueCount: page.conformance.issueCount } } : {}),
      ...(page.screenshot ? { screenshot: page.screenshot } : {}),
      ...(page.variants && page.variants.length > 0 ? { states: page.variants.map((variant) => ({ state: variant.state, ...(variant.label ? { label: variant.label } : {}), apply: variant.apply, source: variant.source, ...(variant.file ? { file: variant.file } : {}), ...(variant.conformance ? { conformance: { ok: variant.conformance.ok, issueCount: variant.conformance.issueCount, ...(variant.conformanceScope ? { scope: variant.conformanceScope } : {}) } } : {}), ...(variant.screenshot ? { screenshot: variant.screenshot } : {}) })) } : {}),
    }));
  }
  return extras;
}

export function buildDesignHandoffContent(opts: DesignHandoffRenderInput): string {
  const title = opts.title || 'Design Loom artifact';
  const requestedEntryFile = opts.entryFile || 'index.html';
  const map = designFileMap(requestedEntryFile, opts.files);
  const { files } = map;
  // #88: a handoff package ships the files under `src/`; name them there.
  const root = (file: string) => (opts.sourceRoot ? `${opts.sourceRoot}/${file}` : file);
  const entryFile = root(map.entryFile);
  const [htmlFiles, cssFiles, jsFiles, assetFiles] = [map.htmlFiles, map.cssFiles, map.jsFiles, map.assetFiles].map((group) => group.map(root)) as [string[], string[], string[], string[]];
  const notShipped = opts.handoff?.sourcesNotShipped ?? [];
  const sourcesLine = opts.sourceRoot
    ? `- Sources: every page, stylesheet, script and asset ships under \`${opts.sourceRoot}/\` with its project path; open \`${entryFile}\` in a browser to see the design run.\n${notShipped.length > 0 ? `- Not in this package (${notShipped.length}): ${notShipped.map((entry) => `\`${entry.file}\` (${SOURCE_NOT_SHIPPED_TEXT[entry.reason]})`).join(', ')}\n` : ''}`
    : opts.sourceRoot === null
      ? '- Sources: not included in this package (written with `--no-sources`); the paths below are project-relative — read them from the project export or the MCP `get_file` tool.\n'
      : '';
  const accentLikelyBrandLed =
    files.some((name) => /(design|brand|tokens?|theme|style|tailwind|variables)\.(css|scss|sass|less|json|ts|tsx|js|jsx|md)$/i.test(name)) ||
    cssFiles.length > 0;
  const hasResponsiveClues =
    htmlFiles.length > 0 ||
    cssFiles.length > 0 ||
    files.some((name) => /(screens?|pages?|components?|app|src)\//i.test(name));
  const list = (items: string[]) => items.length > 0 ? items.map((name) => `- \`${name}\``).join('\n') : '- None detected';
  const sourceNote = opts.kind === 'react'
    ? 'Use the exported React source as the component contract, then preserve the rendered visual behavior in the target app.'
    : `Start from \`${entryFile}\`, then preserve the visual system, responsive behavior, and interactions found in the exported files.`;

  return `# ${title} implementation handoff

This archive is the source of truth for turning the design into production code. ${sourceNote}

## Implementation target
- Build production UI from the exported design, not a loose reinterpretation.
- Preserve typography scale, spacing rhythm, color tokens, border radii, shadows, motion timing, and component states.
- Replace static placeholders only when the target app has real data or functional equivalents.
- Keep generated product UI free of Design Loom chrome, preview labels, or design-process annotations.
- Treat this handoff as a visual contract: if implementation choices conflict, match the exported pixels and behavior first, then refactor internals.

## Source map
${sourcesLine}- Primary entry: \`${entryFile}\`
- HTML screens detected: ${htmlFiles.length}
- Stylesheets detected: ${cssFiles.length}
- Script/component files detected: ${jsFiles.length}
- Supporting assets detected: ${assetFiles.length}

## Responsive contract
Validate the implementation across this 2025–2026 viewport matrix:
- Mobile compact: 360×800
- Mobile standard: 390×844
- Mobile large: 430×932
- Foldable / small tablet: 600×960
- Tablet portrait: 820×1180
- Tablet landscape: 1024×768
- Laptop: 1366×768
- Desktop: 1440×900
- Wide desktop: 1920×1080

For responsive web exports, treat these as a modern breakpoint system for one adaptive web experience, not three fixed screenshots. Do not split responsive web into unrelated native app screens unless the project explicitly includes native targets. Use semantic layout thresholds, fluid \`clamp()\` type/spacing, and container queries where component width matters more than viewport width. ${hasResponsiveClues ? 'Preserve any CSS media queries, container queries, fluid \`clamp()\` scales, and layout changes already present in the exported files.' : 'If responsive rules are not present in the export, add them in the target implementation before shipping.'}

## Design fidelity contract
- Extract reusable tokens before writing components: background, surface, foreground, muted text, border, accent, radius, shadow, spacing, type scale, and motion duration/easing.
- Map product screens, in-app modules/components, optional landing page, and optional OS widget surfaces before coding. Keep these surfaces separate in the target architecture.
- Match layout geometry: max-widths, gutters, grid columns, card proportions, sticky/fixed elements, and viewport-specific navigation.
- Preserve real copy, labels, and data shown in the export. Do not replace specific text with generic marketing filler.
- Preserve interactive affordances: hover, focus, pressed, disabled, loading, validation, copy/share, tab/accordion, modal/sheet, and keyboard states where present.
- Preserve accessibility semantics when converting: headings stay hierarchical, controls remain buttons/links/inputs, focus states stay visible.
- Do not keep prototype-only annotations, frame labels, or Design Loom chrome in the production UI.

## Implementation handoff contract
- Use \`${DESIGN_MANIFEST_FILENAME}\` as the machine-readable map for screens, app modules, OS widgets, landing pages, tokens, interactions, and viewport checks.
- Screen-file-first: when multiple user-facing surfaces exist, implement each HTML screen as its own route/file. Treat \`index.html\` as a launcher/overview when the manifest marks it that way, not as a combined final UI.
- If \`landing.html\`, app screens, platform screens, or OS widget files exist, preserve those boundaries in the target app instead of merging them into one page.
- A single self-contained \`${entryFile}\` is acceptable only when the export truly contains one user-facing screen and its CSS/JS are structured enough to extract tokens, components, states, and behavior.
- If separate \`css/\` or \`js/\` files exist, treat them as source of truth for token/component/interactions before porting to React, Vue, SwiftUI, Compose, or another target stack.
- In-app modules/components are product UI blocks inside the app. OS widgets are home-screen/lock-screen/quick-access surfaces outside the app. Do not merge those concepts.

## Color and brand contract
- Use the exported design tokens and product/domain context as the color source of truth.
- Do not introduce warm beige / cream / peach / pink / orange-brown background washes unless they are already explicit brand/reference colors in the export.
- ${accentLikelyBrandLed ? 'A stylesheet or design/token file was detected; inspect it for canonical color variables before choosing framework theme tokens.' : 'No obvious token stylesheet was detected; sample colors from the entry file and convert them into named tokens before coding.'}

## Implementation sequence for AI coding tools
1. Open \`${entryFile}\` and \`${DESIGN_MANIFEST_FILENAME}\`; identify every screen file, launcher/overview file, app module, and interaction before coding.
2. If multiple HTML screens exist, map them to separate routes/surfaces first; do not merge \`landing.html\`, product app screens, platform screens, or OS widgets into one route.
3. Extract a token table from CSS/root styles and inline styles before building framework components.
4. Build product screens and domain-specific in-app modules from largest layout regions down to controls; avoid starting with isolated atoms that lose spatial intent.
5. Port responsive behavior across the modern viewport matrix and test each semantic breakpoint before cleanup.
6. Port interactions and states, then replace static placeholders only with real app data or functional equivalents.
7. Keep optional landing page and OS widget surfaces as separate surfaces if present.
8. Compare final screenshots against the export at 360×800, 390×844, 430×932, 820×1180, 1024×768, 1366×768, 1440×900, and 1920×1080 before declaring done.

${renderDesignSystemSections(opts.handoff, root)}## Entry points
${list(htmlFiles.length > 0 ? htmlFiles : [entryFile])}

## Styles
${list(cssFiles)}

## Scripts/components
${list(jsFiles)}

## Assets and supporting files
${list(assetFiles)}

## Coding checklist for AI tools
1. Inspect \`${entryFile}\` and \`${DESIGN_MANIFEST_FILENAME}\` first and identify reusable components before coding.
2. Implement each user-facing screen file as its own route/surface; keep launcher, landing, app, platform, and OS widget files separate.
3. Extract design tokens into the target stack: colors, type scale, spacing, radius, shadows, and motion.
4. Implement layout with real 2025–2026 responsive breakpoints, fluid type/spacing, and container-query-aware component behavior; test with no horizontal overflow.
5. Preserve interactive controls, hover/focus/pressed states, form behavior, validation, and copy actions where present.
6. Implement domain-specific in-app modules with real states; do not flatten them into generic cards.
7. Keep landing page, product screens, and OS widget/quick-access surfaces separate when present.
8. Confirm the production result visually matches the exported design before refactoring internals.
9. Reject implementation shortcuts that flatten the design into generic cards, generic gradients, placeholder stats, or framework-default typography.
10. If a detail is ambiguous, keep the exported HTML/CSS/JS behavior rather than inventing a new pattern.
`;
}

