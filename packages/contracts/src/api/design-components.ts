/**
 * Component annotations (H2): which design-system components a generated page
 * uses, read back from `data-od-component="<lib>/<name>"` marks.
 *
 * Designer-facing fields come first; `tag` and `elements[].selector` are the
 * developer-info layer and are shown only behind a disclosure or in exports.
 */

import type { ProjectFileVersion, ProjectFileVersionWarning } from './files.js';

export const DESIGN_COMPONENT_ATTRIBUTE = 'data-od-component' as const;

export type PageComponentLib = {
  id: string;
  displayName: string;
  /** Repository reference from the manifest's `libs[]`: a GitLab URL or `group/project` (resolve read-only, as `od gitlab resolve`). */
  gitlab?: string;
  docsUrl?: string;
  /** The docs site's `llms.txt` (LLM-oriented docs index); agents read it before `docsUrl`. */
  llmsUrl?: string;
};

export type PageComponentElement = {
  /** `data-od-id` of the instance root when it has one. */
  odId?: string;
  /** Host-side CSS selector that reaches the instance root. */
  selector: string;
};

export type PageComponentInstance = {
  /** `<lib>/<name>` as written in the attribute. */
  ref: string;
  lib: string;
  name: string;
  /** Designer-facing component name. */
  displayName: string;
  /** Designer-facing library name (falls back to the lib id). */
  libDisplayName: string;
  /** Package-relative preview page in the design system, when the manifest names one. */
  previewPage?: string;
  /** Daemon URL that serves `previewPage`, when it exists. */
  previewUrl?: string;
  /** Library documentation site, when the manifest's `libs[]` names one. */
  docsUrl?: string;
  /** Library `llms.txt` (LLM-oriented docs index), when the manifest's `libs[]` names one. */
  llmsUrl?: string;
  /** Library repository reference, when the manifest's `libs[]` names one (see `PageComponentLib.gitlab`). */
  gitlab?: string;
  /** Code element name (developer info). */
  tag?: string;
  count: number;
  elements: PageComponentElement[];
  /** `false` when the page names a component the active design system does not know. */
  known: boolean;
};

export type PageComponentsResponse = {
  file: string;
  /** Active design system the catalogue was resolved from; `null` when the project has none. */
  designSystemId: string | null;
  libs: PageComponentLib[];
  /** Grouped by lib then component; instances sorted by document order inside each entry. */
  components: PageComponentInstance[];
  /** Instances carrying the attribute, across all components. */
  total: number;
};

export type AnnotatePageComponentsResponse = {
  file: string;
  designSystemId: string | null;
  /** Elements that received a new `data-od-component` in this pass. */
  added: number;
  /** Elements that already carried one and were left alone. */
  existing: number;
  components: PageComponentInstance[];
  total: number;
  /** Whether the file was rewritten (false when nothing was added). */
  written: boolean;
  /** The HTML version recorded for the rewrite, when the page is versioned. */
  version?: ProjectFileVersion;
  versionWarning?: ProjectFileVersionWarning;
};

/** Attached to a comment whose anchor sits inside a component instance. */
export type CommentComponentRef = {
  lib: string;
  name: string;
  /** Designer-facing names captured at creation so the chip renders without the catalogue. */
  displayName?: string;
  libDisplayName?: string;
};
