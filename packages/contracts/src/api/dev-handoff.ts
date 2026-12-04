/**
 * H6 — developer handoff: what a coding agent needs from a Design Loom
 * project in one structured read.
 *
 *   GET /api/projects/:id/components   → ProjectComponentMapResponse
 *   GET /api/projects/:id/dev-handoff  → DevHandoffBundle
 *
 * Mirrored by `od handoff bundle`, the MCP tools `get_component_map` /
 * `get_handoff`, and the "开发交付包" export. Designer-facing identities only:
 * components are `lib/name/tag/预览页`, never code paths.
 */

import type { DesignConformanceSummary } from './design-conformance.js';
import type { PageComponentLib } from './design-components.js';
import type { ProjectSpec, SpecOutdatedReport } from './project-spec.js';

export const DEV_HANDOFF_VERSION = 1 as const;

/** One component across the whole project. */
export interface ProjectComponentUsage {
  /** `<lib>/<name>` as written in `data-od-component`. */
  ref: string;
  lib: string;
  name: string;
  displayName: string;
  libDisplayName: string;
  /** Code element name (developer info). */
  tag?: string;
  /** Package-relative preview page in the design system. */
  previewPage?: string;
  /** Daemon URL serving the preview page. */
  previewUrl?: string;
  docsUrl?: string;
  /** Library `llms.txt` (LLM-oriented docs index), when `libs[]` names one. */
  llmsUrl?: string;
  /** Library repository reference (GitLab URL or `group/project`), when `libs[]` names one. */
  gitlab?: string;
  /** `false` when the pages name a component the active design system does not know. */
  known: boolean;
  /** Instances across all pages. */
  count: number;
  pages: ProjectComponentPageUsage[];
}

export interface ProjectComponentPageUsage {
  /** Project-relative page path. */
  file: string;
  count: number;
  /** `data-od-id`s of the instance roots on that page that have one. */
  elementIds: string[];
}

/**
 * A page the handoff could not cover, named so the reader knows the list is
 * incomplete rather than guessing. `too-many-pages`: beyond the scan cap;
 * `too-large` / `unreadable`: the page itself; `conformance-too-large` /
 * `conformance-too-deep`: the page is listed but the design-system check
 * declined it (see `DesignConformanceReport.skipped`); `no-screenshot`: the
 * page is listed but has no Flow capture yet.
 */
export interface DevHandoffSkippedPage {
  file: string;
  reason: 'too-many-pages' | 'too-large' | 'unreadable' | 'conformance-too-large' | 'conformance-too-deep' | 'no-screenshot';
}

/**
 * #88: the project files a written handoff package ships under `dir`
 * (`src/<project path>`), so a coding agent holding only the zip has the
 * pages, stylesheets, scripts and assets the guide points at. Daemon-reserved
 * trees (`od-flow/`, `od-spec/`, `.od/`, `.git`) never ship; `vendor/` files
 * ship only when a page references them.
 */
export interface DevHandoffSources {
  dir: 'src';
  /** Project-relative paths; each lands at `<dir>/<path>`. */
  files: string[];
  /** Bytes per file, when the listing knows; lets a writer plan against a total cap before reading. */
  sizes?: Record<string, number>;
  /** Files left out on purpose, so a missing file is never silent. `size-cap`: beyond a writer's total-bytes cap. */
  omitted?: Array<{ file: string; reason: 'too-large' | 'too-many-files' | 'size-cap' }>;
  /** Set by a writer: listed files it could not fetch. */
  missing?: string[];
}

/**
 * #88: the active design system's package as vendored into the project (a
 * directory whose `components.manifest.json` names the project's design
 * system). Reference material, not product screens: its preview pages are not
 * in `pages`, not checked for conformance and not in the implementation
 * sequence. A lone copy of the design system's `tokens.css` (no matching
 * manifest beside it) is recorded with `dir: null`: that one file is
 * reference, its directory stays product.
 */
export interface DevHandoffDesignSystemPackage {
  /** Project-relative directory, e.g. `design-system`; null when only a `tokens.css` copy matched. */
  dir: string | null;
  previewPages: string[];
  tokensCss: string | null;
  componentsManifest: string | null;
  files: string[];
}

export interface ProjectComponentMapResponse {
  version: typeof DEV_HANDOFF_VERSION;
  projectId: string;
  designSystemId: string | null;
  libs: PageComponentLib[];
  components: ProjectComponentUsage[];
  /** HTML pages that were scanned (frame wrappers excluded). */
  pages: string[];
  /** Instances across all pages. */
  total: number;
  /** Pages not scanned; empty when every page was covered. */
  skipped: DevHandoffSkippedPage[];
}

export type DevHandoffPageRole = 'entry' | 'screen' | 'launcher-overview' | 'landing-page' | 'os-widget-surface';

export interface DevHandoffScreenshot {
  /** Daemon URL serving the PNG (same-principal). */
  imageUrl: string;
  /** Project-relative PNG path when the image lives in the project (flow captures, spec snapshots). */
  imagePath?: string;
  width?: number;
  height?: number;
  capturedAt?: number;
  /** `fresh` was rendered from the page's current bytes. */
  status: 'fresh' | 'stale';
}

/** H5 V3: one named state of a page in the handoff. */
export interface DevHandoffPageVariant {
  state: string;
  label: string | null;
  axes: Record<string, string> | null;
  /** How the page shows it: its own `?od-state=` branch, or a copy under `<page>.variants/`. */
  apply: 'page' | 'copy';
  /** Where the state came from: the page declares it, a promotion wrote it, or an agent run built it. */
  source: 'page' | 'promoted' | 'agent';
  /** The copy's file, for `apply: 'copy'`. */
  file?: string;
  conformance: DesignConformanceSummary | null;
  /** `'page'`: the static page's count, shared by its add-state states — not this state's own verdict; `'copy'`: the copy's own. */
  conformanceScope?: 'page' | 'copy';
  /** The Flow node capture of this state, when one exists; never captured for the bundle. */
  screenshot?: DevHandoffScreenshot | null;
}

/** Which states a bundle lists: none, the ones the page's sidecar indexes (default), or those plus every state the page declares. */
export type DevHandoffVariantsMode = 'none' | 'indexed' | 'all';

export interface DevHandoffPage {
  file: string;
  title: string | null;
  role: DevHandoffPageRole;
  /** Component instances on this page. */
  componentCount: number;
  /** H1 result for this page; null when no design system applies. */
  conformance: DesignConformanceSummary | null;
  /** Requirement-spec screen bound to this page, when the spec has one. */
  specScreenId: string | null;
  screenshot: DevHandoffScreenshot | null;
  /** H5 V3: the page's named states; absent when the bundle was built with `variants=none`. */
  variants?: DevHandoffPageVariant[];
}

export interface DevHandoffToken {
  name: string;
  value: string;
  /** Fully resolved value when `value` is an alias (`var(--fg)`). */
  resolved?: string;
  category: 'color' | 'spacing' | 'font-size' | 'font-family' | 'line-height' | 'radius' | 'other';
}

export interface DevHandoffConformance {
  /** Pages checked against the design system. */
  checked: number;
  pagesWithIssues: number;
  issues: number;
  ok: boolean;
}

export interface DevHandoffBundle {
  version: typeof DEV_HANDOFF_VERSION;
  projectId: string;
  projectName: string;
  generatedAt: string;
  designSystem: { id: string; title: string | null } | null;
  entryFile: string | null;
  /** Every project file (the same list the archive carries). */
  files: string[];
  /** #88: the files a written package ships under `src/`; `null` in a package written with `--no-sources`; absent from older daemons. */
  sources?: DevHandoffSources | null;
  /** #88: the vendored design-system package, kept apart from product pages; null when the project vendors none. */
  designSystemPackage?: DevHandoffDesignSystemPackage | null;
  /** Product pages only (the vendored design-system package is in `designSystemPackage`). */
  pages: DevHandoffPage[];
  libs: PageComponentLib[];
  components: ProjectComponentUsage[];
  tokens: DevHandoffToken[];
  /** The design system's `tokens.css` verbatim, for the coding agent to paste. */
  tokensCss: string | null;
  /** `docs/project.spec.json`, when the project has one. */
  spec: ProjectSpec | null;
  specOutdated: SpecOutdatedReport | null;
  conformance: DevHandoffConformance | null;
  /** Pages not fully covered (not scanned, or not checked for conformance). */
  skipped: DevHandoffSkippedPage[];
}
