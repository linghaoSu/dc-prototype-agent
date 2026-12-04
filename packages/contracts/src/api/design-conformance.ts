// Design conformance — deterministic "does this page follow the design
// system" report (H1 of the design→development handoff plan).
//
// The daemon computes it from a page's HTML (inline CSS included) plus the
// current design system's `tokens.css` / `design-tokens.json` /
// `components.manifest.json` / `components.html`. The web file viewer, the
// execution record and `od lint --design-system` all consume this one shape.
//
// Messages are composed by the consumer from the structured fields (kind,
// actual, suggestion) so each surface can localize them; `message` is an
// English fallback for CLI output and logs.

export type DesignConformanceIssueKind =
  | 'token.color'
  | 'token.spacing'
  | 'token.typography'
  | 'token.radius'
  | 'component.unknown'
  | 'contract.root-missing';

export type DesignConformanceSeverity = 'error' | 'warning' | 'info';

/**
 * Why the issue was raised, refining `kind`.
 * - `literal`: a raw value that matches no token (and no value the design
 *   system's own fixture uses).
 * - `overridden`: the page redefines a design-system token with a different value.
 * - `undefined-token`: the page references `var(--x)` but `--x` is declared
 *   nowhere (neither in the design system nor in the page).
 * - `root-absent`: the page carries no `:root` block declaring design-system tokens.
 * - `root-incomplete`: tokens the page references are missing from its `:root`.
 * - `custom-element`: an element with a hyphenated tag that the catalogue does not declare.
 * - `unregistered-annotation`: `data-od-component` names a component outside the catalogue.
 * - `unstyled-control`: a button/input-like element that uses none of the
 *   design system's component vocabulary.
 * - `family`: a font family outside the design system's font tokens.
 */
export type DesignConformanceIssueDetail =
  | 'literal'
  | 'overridden'
  | 'undefined-token'
  | 'root-absent'
  | 'root-incomplete'
  | 'custom-element'
  | 'unregistered-annotation'
  | 'unstyled-control'
  | 'family';

/** 1-based position in the page source. */
export interface DesignConformanceSourcePosition {
  line: number;
  column: number;
}

export interface DesignConformanceElementRef {
  /** `data-od-id` when the element carries one — the preferred anchor. */
  odId?: string;
  /** `data-od-component="<lib>/<name>"` when the element is annotated. */
  component?: string;
  /** Structural CSS path (`body > main > section:nth-child(2) > button:nth-child(1)`). */
  selector: string;
  tag: string;
  /** Position of the element's start tag in the page. */
  source?: DesignConformanceSourcePosition;
}

export type DesignConformanceLocationKind =
  /** A declaration inside a `<style>` rule; `selector` is the rule's selector. */
  | 'rule'
  /** A declaration inside an element's `style=""` attribute. */
  | 'inline'
  /** A presentation attribute (`fill`, `stroke`) on an element. */
  | 'attribute'
  /** The element itself (component issues). */
  | 'element'
  /** The whole page (contract issues). */
  | 'document';

export interface DesignConformanceLocation {
  kind: DesignConformanceLocationKind;
  /** Rule selector text for `rule` locations. */
  selector?: string;
  /** CSS property (or presentation attribute) the value was found in. */
  property?: string;
  /** Position of the declaration / element in the page source. */
  source?: DesignConformanceSourcePosition;
  /** Elements the declaration applies to (capped; see `elementCount`). */
  elements: DesignConformanceElementRef[];
  elementCount: number;
}

export interface DesignConformanceComponentRef {
  name: string;
  lib?: string;
  tag?: string;
  /** Preview page inside the design-system package, when the catalogue names one. */
  page?: string;
}

export interface DesignConformanceSuggestion {
  /** Closest design-system token (`--accent`). */
  token?: string;
  /** The token's resolved value (`#226bdb`, `16px`). */
  value?: string;
  /**
   * Distance between `actual` and the suggested token: perceptual-ish RGB
   * distance for colors (0 = identical, ~441 = max), absolute px delta for
   * lengths. Absent when the suggestion is not value-based.
   */
  distance?: number;
  /** Closest design-system component (component issues). */
  component?: DesignConformanceComponentRef;
}

export interface DesignConformanceIssue {
  /** Stable id derived from kind + location + value; safe as a React key and for dedupe. */
  id: string;
  kind: DesignConformanceIssueKind;
  detail: DesignConformanceIssueDetail;
  severity: DesignConformanceSeverity;
  /**
   * The offending value: a color/length literal, a token name, a comma-joined
   * list of missing token names, or the element tag for component issues.
   */
  actual: string;
  /** English fallback; surfaces should compose their own text from the fields above. */
  message: string;
  suggestion?: DesignConformanceSuggestion;
  location: DesignConformanceLocation;
}

export interface DesignConformanceCoverage {
  declarations: {
    /** Declarations in token-governed properties (color, spacing, typography, radius) outside `:root`. */
    checked: number;
    /** Of those, declarations that reference a design-system token through `var()`. */
    tokenized: number;
    /** `tokenized / checked`, 0 when nothing was checked. */
    ratio: number;
  };
  components: {
    /** Element instances recognised as design-system components. */
    recognized: number;
    /** Elements reported as `component.unknown`. */
    unknown: number;
    /** Recognised instances grouped by catalogue `lib` (only libs the catalogue names). */
    byLib: Record<string, number>;
    /** Recognised instances grouped by `lib/name` (or `name`). */
    byComponent: Record<string, number>;
  };
}

export interface DesignConformanceSummary {
  /** True when no `error`-severity issue was found. */
  ok: boolean;
  issueCount: number;
  bySeverity: Record<DesignConformanceSeverity, number>;
  byKind: Partial<Record<DesignConformanceIssueKind, number>>;
  coverage: DesignConformanceCoverage;
}

export interface DesignConformanceDesignSystemRef {
  id: string;
  title?: string | null;
  /** sha256 of the sources used (tokens.css + design-tokens.json + components manifest + fixture). */
  digest?: string;
}

export interface DesignConformanceReport {
  version: 1;
  designSystem: DesignConformanceDesignSystemRef;
  /** Project-relative page path when the report is about a project file. */
  file?: string;
  checkedAt: string;
  /** sha256 of the page HTML the report was computed from. */
  sourceSha256: string;
  summary: DesignConformanceSummary;
  issues: DesignConformanceIssue[];
  /** True when `issues` was capped; `summary` still counts everything. */
  truncated?: boolean;
  /**
   * Present when the page was not checked at all because it exceeds the
   * checker's size caps; `summary` is then all zeros with `ok: true`.
   */
  skipped?: {
    reason: 'too-large' | 'too-deep';
    bytes: number;
    elements?: number;
    /** Deepest element nesting found. */
    depth?: number;
    maxBytes: number;
    maxElements: number;
    maxDepth: number;
  };
}

/**
 * Compact cache written beside a page into its `.artifact.json` sidecar
 * (`metadata.designConformance`) after a run; the full report is recomputed
 * on demand because it is cheap and the sidecar travels with every file listing.
 */
export interface DesignConformanceCachedSummary {
  version: 1;
  designSystemId: string;
  /** sha256 of the design-system sources the summary was computed against. */
  designSystemDigest: string;
  sourceSha256: string;
  /** Size and mtime of the page when it was checked; a listing whose file differs must ignore the cache. */
  fileSize: number;
  fileMtime: number;
  checkedAt: string;
  summary: DesignConformanceSummary;
}

/**
 * Raw design-system package files the checker reads. `tokensCss` is required;
 * everything else sharpens classification and component recognition.
 */
export interface DesignConformanceSources {
  tokensCss: string;
  designTokensJson?: string;
  componentsManifestJson?: string;
  componentsHtml?: string;
}

/** `GET /api/projects/:id/files/*\/conformance` */
export interface ProjectFileConformanceResponse {
  /** Design system the project is bound to; null when it has none. */
  designSystemId: string | null;
  /** Null when no report could be computed (see `reason`). */
  report: DesignConformanceReport | null;
  reason?: 'no-design-system' | 'design-system-unavailable' | 'not-html';
}
