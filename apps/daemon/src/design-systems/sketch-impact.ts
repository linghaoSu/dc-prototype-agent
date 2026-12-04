/**
 * `od tools design-systems sketch-impact`: map an `od tools sketch diff`
 * (`od-sketch-diff/v1`) onto a design-system package — which manifest
 * components, `tokens.css` custom properties, preview files and sample pages
 * (样板页) the Sketch change reaches, and which Sketch families have no
 * component yet and need a mapping decision.
 *
 * Pure and deterministic: the caller reads the files and passes their text;
 * every output list is sorted, so the same inputs give the same bytes. It
 * decides nothing a human has to: token changes are *candidates* (the
 * implemented dao-style code wins on disagreement), unmapped families are
 * listed with the A2 name-rule suggestions, and pages are classified as
 * `regenerate` or `review` from what they contain.
 *
 * Component ownership of a Sketch symbol, in order: the component whose
 * `sketch.symbolIds` records it (`recorded`); else the A2 linker run over the
 * diff's symbols — a declared `sketch.families` prefix (`family`) or a name
 * rule (`name-rule`). With the new extraction, a component whose symbols nest
 * a changed symbol (transitively) is affected as `nested`.
 */

import {
  buildDesignTemplatePages,
  isUnderSketchFamily,
  sketchIgnoredFamilyPrefixes,
  type ComponentsManifest,
  type ComponentsManifestSketchSource,
  type DesignTemplatePreviewFile,
} from '@open-design/contracts';

import { linkSketchToManifest, sketchNameSegments, type LinkSketchExtract } from './sketch-link.js';

export const SKETCH_IMPACT_SCHEMA = 'od-ds-sketch-impact/v1';
/** Must equal `SKETCH_DIFF_SCHEMA` (sketch-extract/types.ts); spelled here so this module loads no extractor. */
export const SKETCH_DIFF_SCHEMA_ID = 'od-sketch-diff/v1';

/** How deep `nested` impact follows symbol instances upwards. */
const MAX_NESTING_DEPTH = 12;
/** Entity references kept per value change and nested symbols listed per component. */
const MAX_REFS = 5;
const MAX_NESTED_SAMPLE = 20;
/**
 * A colour hard-coded on more than this share of the scanned HTML pages is
 * *common* (`#333333`, `#ffffff`): on its own it only makes a page `review`,
 * never `regenerate`. Applied only when at least `COMMON_LITERAL_MIN_PAGES`
 * HTML pages were scanned.
 */
export const COMMON_LITERAL_SHARE = 0.5;
export const COMMON_LITERAL_MIN_PAGES = 4;

// ---------------------------------------------------------------------------
// Inputs (the parts of the A1 diff / extraction this module reads)

export interface SketchImpactEntityRef { id: string; name: string }
export interface SketchImpactFieldChange { path: string; from?: unknown; to?: unknown }
export interface SketchImpactEntityDiff {
  added: SketchImpactEntityRef[];
  removed: SketchImpactEntityRef[];
  renamed: Array<{ id: string; from: string; to: string; changes: SketchImpactFieldChange[]; truncated?: number }>;
  changed: Array<SketchImpactEntityRef & { changes: SketchImpactFieldChange[]; truncated?: number }>;
}

export interface SketchImpactDiff {
  schemaVersion: string;
  from: { label: string; sha256: string; extractVersion: string };
  to: { label: string; sha256: string; extractVersion: string };
  extractorMismatch: boolean;
  /** Set when a digest was one side: symbol changes carry no field-level detail. */
  symbolsByDigest?: boolean;
  entities: Partial<Record<'symbols' | 'layerStyles' | 'textStyles' | 'swatches' | 'colorAssets', SketchImpactEntityDiff>>;
  tokens?: { defined?: { colors?: { added?: string[]; removed?: string[] } } };
}

/** The new-side extraction, for nesting (`childSymbolIds`) and family sizes. */
export interface SketchImpactExtract {
  file: { sha256: string };
  symbols: Array<{ id: string; name: string; childSymbolIds?: string[] }>;
}

export interface SketchImpactFile {
  /** Package-relative POSIX path, e.g. `preview/app-create.html`. */
  path: string;
  text: string;
}

export interface SketchImpactInput {
  manifest: Record<string, unknown>;
  diff: SketchImpactDiff;
  /** `tokens.css` text, when the package has one. */
  tokensCss?: string | null;
  /**
   * Files to scan: root `*.html` (with `components.html`), root `*.css` except
   * `tokens.css`, and every `.html` / `.css` under `preview/`.
   */
  files: SketchImpactFile[];
  /** Names of the files at the package root, to list the derived token files present. */
  rootFileNames?: string[];
  extract?: SketchImpactExtract | null;
  /** Decisions already taken (code wins): changes the run keeps, so pages that only carry them are `reviewed-unchanged`. */
  kept?: SketchImpactKept | null;
  /** Directories the files were collected from, echoed in the report. */
  scannedDirs?: string[];
}

/**
 * `--kept <file>` (`od-ds-sketch-kept/v1`): Sketch changes the update keeps
 * out of the package because the implemented code wins. `all` keeps every
 * global value change (a package whose `tokens.css` follows code); `tokens`
 * keeps by token name (every selector block); `values` keeps an old → new
 * value pair (`to` omitted: every new value of `from`). A value change whose
 * every matched token is kept is kept too.
 */
export interface SketchImpactKept {
  schemaVersion?: string;
  all?: boolean;
  tokens?: string[];
  values?: Array<{ from: string; to?: string }>;
}

export const SKETCH_KEPT_SCHEMA = 'od-ds-sketch-kept/v1';

// ---------------------------------------------------------------------------
// Output

export type SketchImpactLinkedBy = 'recorded' | 'family' | 'name-rule';
export type SketchImpactValueCategory = 'colors' | 'typography' | 'radii' | 'shadows' | 'spacing';
export type SketchImpactTokenKind = 'color' | 'typography' | 'radius' | 'shadow' | 'spacing' | 'other';
export type SketchImpactSourceKind = 'swatch' | 'colorAsset' | 'layerStyle' | 'textStyle' | 'symbol';

export interface SketchImpactValueChange {
  category: SketchImpactValueCategory;
  /** Changed field: `color`, `size`, `lineHeight`, `letterSpacing`, `font`, `radius`, `x`, `blur`, `gap`, `top`, … */
  property: string;
  from: string;
  to: string;
  /** Field changes in the diff carrying this pair. */
  count: number;
  sources: Partial<Record<SketchImpactSourceKind, number>>;
  /** Up to five entities carrying it, sorted by kind then name. */
  refs: Array<{ kind: SketchImpactSourceKind; id: string; name: string }>;
  /**
   * Carried by a document-wide definition (swatch, colour asset, shared layer
   * or text style). Only global changes are matched to tokens, page literals
   * and specs; a change inside one symbol stays with the component owning it.
   */
  global: boolean;
  /** Token names (`--x`) whose value equals `from` (global changes only). */
  tokens: string[];
  /** A global change the run keeps out of the package (`--kept`). */
  kept: boolean;
}

export interface SketchImpactTokenCandidate {
  category: SketchImpactValueCategory;
  property: string;
  from: string;
  to: string;
  count: number;
  /** `exact`: the whole token value is `from`. `loose`: `from` is one number inside a composite value (shadows). */
  match: 'exact' | 'loose';
}

export interface SketchImpactToken {
  /** Custom property name with its dashes, `--accent`. */
  name: string;
  /** Selector of the block declaring it, `:root`, `:root[data-theme="dark"]`. */
  selector: string;
  value: string;
  kind: SketchImpactTokenKind;
  /** Global value changes (swatch, colour asset, shared style) whose old value is this token's value; most frequent first. */
  candidates: SketchImpactTokenCandidate[];
  /**
   * Changes inside single symbols whose old value is this token's value. Not
   * applied to pages: a hint for files whose tokens Sketch never defines as
   * swatches or shared styles.
   */
  localCandidates: SketchImpactTokenCandidate[];
  /** The token's colour was defined in the old Sketch file (swatch / shared style) and no longer is. */
  removedFromSketch: boolean;
  /** With global candidates: `kept` (listed in `--kept`; the code's value stays) or `open`. Null otherwise. */
  decision: 'kept' | 'open' | null;
}

export interface SketchImpactComponent {
  index: number;
  name: string;
  tag: string | null;
  lib: string | null;
  implementation: string | null;
  page: string | null;
  fixture: string | null;
  /**
   * `direct`: one of its symbols changed, was added, removed or renamed with
   * content changes. `nested`: only a symbol it nests changed. `renamed`: its
   * symbols were only renamed (no visual change; names in specs and changelog
   * may follow). `spec`: only its `spec` string spells an old value.
   */
  impact: 'direct' | 'nested' | 'renamed' | 'spec';
  linkedBy: SketchImpactLinkedBy[];
  families: string[];
  symbols: {
    added: SketchImpactEntityRef[];
    removed: SketchImpactEntityRef[];
    renamed: Array<{ id: string; from: string; to: string; changes: number }>;
    changed: Array<SketchImpactEntityRef & { changes: number }>;
    nested: { count: number; sample: Array<SketchImpactEntityRef & { via: string }> };
  };
  /** Every recorded symbol of the component is gone from Sketch (needs confirmation; never delete the component). */
  allSymbolsRemoved: boolean;
  /** Field changes the diff truncated for its symbols (50 per entity are listed). */
  truncatedChanges: number;
  /** Old colour values its `spec` string still spells, with their new value; `kept` when the change is kept. */
  specLiterals: Array<{ from: string; to: string; kept: boolean }>;
}

export type SketchImpactPageRole = 'template' | 'component-preview' | 'fixture' | 'preview' | 'stylesheet';

export interface SketchImpactPage {
  path: string;
  role: SketchImpactPageRole;
  templateId?: string;
  /**
   * `regenerate`: uses a directly affected component, pastes an open token
   * change, or hard-codes an old value of an open change that is not common.
   * `review`: reaches an open change only through `var()`, a nested
   * component or a common literal — it re-renders by itself; look, do not
   * rewrite. `reviewed-unchanged`: every reason is a kept change; leave it.
   */
  action: 'regenerate' | 'review' | 'reviewed-unchanged';
  components: Array<{ name: string; impact: SketchImpactComponent['impact'] }>;
  /** Tokens with an open change it reads through `var()`, directly or through a linked stylesheet. */
  tokens: string[];
  /** Tokens with an open change it declares itself (a pasted `:root` block). */
  declaresTokens: string[];
  /** Tokens it reads or declares whose change is kept. */
  keptTokens: string[];
  /** Old colour values it hard-codes (hex or `rgb()`); `kept` / `common` as described on `action`. */
  literals: Array<{ from: string; to: string; count: number; kept: boolean; common: boolean }>;
  /** Linked package stylesheets that carry changed tokens or literals. */
  via: string[];
  /** Component names from the page's `data-od-uses` / `od-uses` marker; null when it has none. */
  uses: string[] | null;
}

export interface SketchImpactFamily {
  family: string;
  /** Every symbol of the family is new in this diff (judged on the full extraction when supplied). */
  isNew: boolean;
  counts: { added: number; removed: number; renamed: number; changed: number };
  /** Symbols of the family in the new extraction (only with an extraction). */
  totalSymbols: number | null;
  symbolIds: string[];
  sampleNames: string[];
  /** Components the family matched equally (A2 `ambiguous`); empty when nothing matched. */
  ambiguousWith: string[];
  /** A2 second-segment suggestions inside the family: `Form Elements / Radio` → radio. */
  suggestions: Array<{ family: string; component: string; method: string }>;
}

export interface SketchImpactReport {
  schemaVersion: typeof SKETCH_IMPACT_SCHEMA;
  from: { label: string; sha256: string };
  to: { label: string; sha256: string };
  extractorMismatch: boolean;
  /** Whether the new extraction was supplied (nesting and family sizes need it). */
  withExtract: boolean;
  /** The diff compared against a digest: symbol changes have no field-level detail. */
  symbolsByDigest: boolean;
  /** What was scanned for pages. */
  scanned: { dirs: string[]; files: number };
  provenance: {
    /** `source.sketch` the manifest records today. */
    previous: ComponentsManifestSketchSource | null;
    /** The manifest was linked against the diff's old file (null when it records none). */
    matchesFrom: boolean | null;
    /** The manifest is already linked against the diff's new file. */
    matchesTo: boolean | null;
  };
  summary: {
    symbols: { added: number; removed: number; renamed: number; changed: number };
    components: { direct: number; nested: number; renamed: number; spec: number };
    /** Tokens with a global candidate or no longer defined in Sketch. */
    tokens: number;
    tokensKept: number;
    /** Tokens with only `localCandidates`. */
    tokensLocalOnly: number;
    valueChanges: number;
    /** Value changes carried by a swatch, colour asset or shared style. */
    globalValueChanges: number;
    keptValueChanges: number;
    pages: { regenerate: number; review: number; reviewedUnchanged: number; templates: number; withoutMarker: number };
    /** Field changes the diff truncated (it lists 50 per entity): value changes and counts may be incomplete. */
    truncatedChanges: number;
    unmappedFamilies: number;
    unownedSymbols: number;
    /** Changed symbols under a `sketchIgnoredFamilies` prefix: deliberately not components. */
    ignoredSymbols: number;
  };
  components: SketchImpactComponent[];
  tokens: SketchImpactToken[];
  valueChanges: SketchImpactValueChange[];
  pages: SketchImpactPage[];
  unmappedFamilies: SketchImpactFamily[];
  /** `sketchIgnoredFamilies` prefixes with symbols in this diff, and how many. */
  ignoredFamilies: Array<{ family: string; symbols: number }>;
  /** Derived token files present in the package that must follow a `tokens.css` change. */
  derivedTokenFiles: string[];
}

// ---------------------------------------------------------------------------
// Small helpers

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const uniqSorted = (values: Iterable<string>): string[] => [...new Set(values)].sort(compare);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

const hex2 = (n: number): string => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');

/**
 * A CSS or Sketch colour as Sketch writes it: lowercase `#rrggbb`, plus `aa`
 * only when alpha < 1. Accepts `#rgb[a]`, `#rrggbb[aa]`, `rgb()` / `rgba()`
 * (commas or spaces, `/ alpha`, alpha as number or %). Anything else → null.
 */
export function normalizeColor(raw: string): string | null {
  const value = raw.trim().toLowerCase();
  let match = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/u.exec(value);
  if (match) {
    let digits = match[1]!;
    if (digits.length <= 4) digits = [...digits].map((d) => d + d).join('');
    if (digits.length === 8 && digits.endsWith('ff')) digits = digits.slice(0, 6);
    return `#${digits}`;
  }
  match = /^rgba?\(\s*([\d.]+)%?[\s,]+([\d.]+)%?[\s,]+([\d.]+)%?(?:\s*[,/]\s*([\d.]+)(%?))?\s*\)$/u.exec(value);
  if (!match) return null;
  const [r, g, b] = [match[1], match[2], match[3]].map(Number) as [number, number, number];
  if ([r, g, b].some((n) => !Number.isFinite(n) || n > 255)) return null;
  let alpha = match[4] === undefined ? 1 : Number(match[4]);
  if (match[5] === '%') alpha /= 100;
  if (!Number.isFinite(alpha)) return null;
  const base = `#${hex2(r)}${hex2(g)}${hex2(b)}`;
  return alpha >= 1 ? base : `${base}${hex2(alpha * 255)}`;
}

/** Hex spellings of a normalised colour a page may hard-code: `#rrggbb` and, when it folds, `#rgb`. */
function colorSpellings(color: string): string[] {
  const digits = color.slice(1);
  const out = [color];
  if (digits.length === 6 && digits[0] === digits[1] && digits[2] === digits[3] && digits[4] === digits[5]) {
    out.push(`#${digits[0]}${digits[2]}${digits[4]}`);
  }
  return out;
}

/** Hard-coded occurrences of a normalised colour: hex spellings and any `rgb()` / `rgba()` that normalises to it. */
export function countColorLiterals(text: string, color: string): number {
  let total = 0;
  for (const spelling of colorSpellings(color)) {
    // A hex literal ends where hex digits end: `#aaa` must not match inside `#aaaaaa`.
    const re = new RegExp(`${escapeRegExp(spelling)}(?![0-9a-f])`, 'giu');
    total += text.match(re)?.length ?? 0;
  }
  for (const match of text.matchAll(/rgba?\([^()]*\)/giu)) if (normalizeColor(match[0]) === color) total += 1;
  return total;
}

function formatNumber(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (Array.isArray(value) && value.length > 0 && value.every((n) => typeof n === 'number' && Number.isFinite(n))) {
    const nums = value as number[];
    return nums.every((n) => n === nums[0]) ? String(nums[0]) : nums.join(',');
  }
  return null;
}

/** Last property name of a diff path: `layers[A].style.text.size` → `size`. */
function lastSegment(path: string): string {
  const cleaned = path.replace(/\[[^\]]*\]$/u, '');
  const dot = cleaned.lastIndexOf('.');
  return dot === -1 ? cleaned : cleaned.slice(dot + 1);
}

// ---------------------------------------------------------------------------
// tokens.css

export interface ParsedTokenDeclaration { name: string; selector: string; value: string }

/** Custom property declarations of a stylesheet with their block selector, in source order. */
export function parseTokenDeclarations(css: string): ParsedTokenDeclaration[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//gu, '');
  const out: ParsedTokenDeclaration[] = [];
  const blockRe = /([^{}]+)\{([^{}]*)\}/gu;
  let block: RegExpExecArray | null;
  while ((block = blockRe.exec(text)) !== null) {
    const selector = block[1]!.trim().replace(/\s+/gu, ' ');
    if (selector.startsWith('@')) continue;
    const declRe = /(--[\w-]+)\s*:\s*([^;]+?)\s*(?:;|$)/gu;
    let decl: RegExpExecArray | null;
    while ((decl = declRe.exec(block[2]!)) !== null) out.push({ name: decl[1]!, selector, value: decl[2]!.trim() });
  }
  return out;
}

export function classifyToken(name: string, value: string): SketchImpactTokenKind {
  if (normalizeColor(value)) return 'color';
  const n = name.toLowerCase();
  if (/shadow|elevation/u.test(n)) return 'shadow';
  if (/radius|rounded|corner/u.test(n)) return 'radius';
  if (/font|text|leading|line-height|letter|tracking|weight|(?:^|-)lh(?:-|$)|(?:^|-)fs(?:-|$)/u.test(n)) return 'typography';
  if (/space|spacing|gap|pad|gutter|inset|margin|(?:^|-)sp(?:-|$)/u.test(n)) return 'spacing';
  return 'other';
}

/** `13px` → `13`, `1.5` → `1.5`; null for anything that is not one number. */
function singleNumber(value: string): string | null {
  const match = /^(-?\d+(?:\.\d+)?)(?:px)?$/u.exec(value.trim());
  return match ? String(Number(match[1])) : null;
}

const CATEGORY_TOKEN_KIND: Record<SketchImpactValueCategory, SketchImpactTokenKind> = {
  colors: 'color',
  typography: 'typography',
  radii: 'radius',
  shadows: 'shadow',
  spacing: 'spacing',
};

/** Which text property a typography token sets, from its name and value. */
export function typographyRole(name: string, value: string): 'size' | 'lineHeight' | 'letterSpacing' | 'font' | 'weight' {
  const n = name.toLowerCase();
  if (/line-?height|leading|(?:^|-)lh(?:-|$)/u.test(n)) return 'lineHeight';
  if (/letter|tracking/u.test(n)) return 'letterSpacing';
  if (/weight/u.test(n)) return 'weight';
  if (/family|(?:^|-)font(?:-(?:sans|serif|mono|body|display|heading|ui|base))?$/u.test(n) || !/\d/u.test(value)) return 'font';
  return 'size';
}

/** `PingFangSC-Regular` / `"PingFang SC"` → `pingfangsc`: a font family without weight suffix, spaces or quotes. */
export function normalizeFontFamily(value: string): string {
  return value.trim().replace(/^["']|["']$/gu, '').replace(/-[A-Za-z]+$/u, '').replace(/[\s_]+/gu, '').toLowerCase();
}

function tokenMatches(token: { name: string; value: string; kind: SketchImpactTokenKind }, change: { category: SketchImpactValueCategory; property: string; from: string }): 'exact' | 'loose' | null {
  if (token.kind !== CATEGORY_TOKEN_KIND[change.category]) return null;
  if (change.category === 'colors') return normalizeColor(token.value) === change.from ? 'exact' : null;
  if (change.category === 'typography') {
    if (typographyRole(token.name, token.value) !== change.property) return null;
    if (change.property === 'font') {
      const families = token.value.split(',').map(normalizeFontFamily);
      return families.includes(normalizeFontFamily(change.from)) ? 'exact' : null;
    }
  }
  if (change.category === 'shadows') {
    return new RegExp(`(?:^|[\\s(,])${escapeRegExp(change.from)}px(?![\\d.])`, 'u').test(token.value) ? 'loose' : null;
  }
  return singleNumber(token.value) === change.from ? 'exact' : null;
}

// ---------------------------------------------------------------------------
// Value changes in the diff

const ENTITY_SOURCE: Array<[keyof SketchImpactDiff['entities'], SketchImpactSourceKind]> = [
  ['swatches', 'swatch'],
  ['colorAssets', 'colorAsset'],
  ['layerStyles', 'layerStyle'],
  ['textStyles', 'textStyle'],
  ['symbols', 'symbol'],
];

function classifyFieldChange(change: SketchImpactFieldChange): { category: SketchImpactValueCategory; property: string; from: string; to: string } | null {
  const property = lastSegment(change.path);
  if (typeof change.from === 'string' && typeof change.to === 'string') {
    const from = normalizeColor(change.from);
    const to = normalizeColor(change.to);
    if (from && to) return from === to ? null : { category: 'colors', property, from, to };
    if (property === 'font' && /\.text\.font$/u.test(change.path) && change.from !== change.to) {
      return { category: 'typography', property, from: change.from, to: change.to };
    }
    return null;
  }
  const from = formatNumber(change.from);
  const to = formatNumber(change.to);
  if (from === null || to === null || from === to) return null;
  if (/(?:^|\.)text\.(size|lineHeight|letterSpacing)$/u.test(change.path)) return { category: 'typography', property, from, to };
  if (/(?:^|\.)radius$/u.test(change.path)) return { category: 'radii', property: 'radius', from, to };
  if (/(?:^|\.)(?:shadows|innerShadows)\[[^\]]*\]\.(x|y|blur|spread)$/u.test(change.path)) return { category: 'shadows', property, from, to };
  if (/(?:^|\.)(?:layout\.(gap|crossGap)|padding\.(top|right|bottom|left))$/u.test(change.path)) return { category: 'spacing', property, from, to };
  return null;
}

function collectValueChanges(diff: SketchImpactDiff): SketchImpactValueChange[] {
  const byKey = new Map<string, SketchImpactValueChange & { refKeys: Set<string> }>();
  for (const [kind, source] of ENTITY_SOURCE) {
    const entity = diff.entities[kind];
    if (!entity) continue;
    const rows: Array<{ id: string; name: string; changes: SketchImpactFieldChange[] }> = [
      ...entity.changed.map((row) => ({ id: row.id, name: row.name, changes: row.changes })),
      ...entity.renamed.map((row) => ({ id: row.id, name: row.to, changes: row.changes })),
    ];
    for (const row of rows) {
      for (const change of row.changes ?? []) {
        const value = classifyFieldChange(change);
        if (!value) continue;
        const key = `${value.category}\u0000${value.property}\u0000${value.from}\u0000${value.to}`;
        const entry = byKey.get(key) ?? { ...value, count: 0, sources: {}, refs: [], global: false, tokens: [], kept: false, refKeys: new Set<string>() };
        if (source !== 'symbol') entry.global = true;
        entry.count += 1;
        entry.sources[source] = (entry.sources[source] ?? 0) + 1;
        const refKey = `${source}\u0000${row.id}`;
        if (!entry.refKeys.has(refKey)) {
          entry.refKeys.add(refKey);
          entry.refs.push({ kind: source, id: row.id, name: row.name });
        }
        byKey.set(key, entry);
      }
    }
  }
  const order: Record<SketchImpactSourceKind, number> = { swatch: 0, colorAsset: 1, textStyle: 2, layerStyle: 3, symbol: 4 };
  return [...byKey.values()]
    .map(({ refKeys: _refKeys, ...entry }) => ({
      ...entry,
      sources: Object.fromEntries(Object.entries(entry.sources).sort((a, b) => order[a[0] as SketchImpactSourceKind] - order[b[0] as SketchImpactSourceKind])),
      refs: entry.refs
        .sort((a, b) => order[a.kind] - order[b.kind] || compare(a.name, b.name) || compare(a.id, b.id))
        .slice(0, MAX_REFS),
    }))
    .sort((a, b) => compare(a.category, b.category) || compare(a.property, b.property) || compare(a.from, b.from) || compare(a.to, b.to));
}

// ---------------------------------------------------------------------------
// Pages

function posixDirname(file: string): string {
  const index = file.lastIndexOf('/');
  return index === -1 ? '' : file.slice(0, index);
}

/** Resolves a relative href against a package file; null when it leaves the package or is absolute/remote. */
function resolvePackagePath(fromFile: string, href: string): string | null {
  const clean = href.split(/[?#]/u)[0]!.trim();
  if (!clean || /^[a-z][a-z0-9+.-]*:/iu.test(clean) || clean.startsWith('/') || clean.startsWith('//')) return null;
  const parts = posixDirname(fromFile).split('/').filter(Boolean);
  for (const segment of clean.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(segment);
  }
  return parts.join('/');
}

interface ScannedFile {
  path: string;
  isCss: boolean;
  text: string;
  usedTokens: Set<string>;
  declaredTokens: Set<string>;
  stylesheets: string[];
  classes: Set<string>;
  odComponents: Set<string>;
  odIds: Set<string>;
  /** Component names the page declares through `data-od-uses` / `<meta name="od-uses">`; null when it has no marker. */
  uses: string[] | null;
}

/** The page marker naming the components a page uses: `data-od-uses="button,select"` on any element, or `<meta name="od-uses" content="button,select">`. */
export const PAGE_USES_ATTRIBUTE = 'data-od-uses' as const;
export const PAGE_USES_META = 'od-uses' as const;

/** Component names from every `data-od-uses` attribute and `od-uses` meta tag of a page, sorted; null when there is none. */
export function readPageUses(html: string): string[] | null {
  const values: string[] = [];
  let found = false;
  for (const match of html.matchAll(/\bdata-od-uses\s*=\s*["']([^"']*)["']/giu)) {
    found = true;
    values.push(match[1]!);
  }
  for (const tag of html.matchAll(/<meta\b[^>]*>/giu)) {
    if (!/\bname\s*=\s*["']od-uses["']/iu.test(tag[0])) continue;
    found = true;
    values.push(/\bcontent\s*=\s*["']([^"']*)["']/iu.exec(tag[0])?.[1] ?? '');
  }
  if (!found) return null;
  return uniqSorted(values.flatMap((value) => value.split(/[\s,]+/u)).map((name) => name.trim()).filter(Boolean));
}

function scanFile(file: SketchImpactFile): ScannedFile {
  const isCss = /\.css$/iu.test(file.path);
  const text = file.text;
  const usedTokens = new Set<string>();
  for (const match of text.matchAll(/var\(\s*(--[\w-]+)/gu)) usedTokens.add(match[1]!);
  const declaredTokens = new Set<string>();
  for (const match of text.matchAll(/(?:^|[;{\s])(--[\w-]+)\s*:/gu)) declaredTokens.add(match[1]!);
  const stylesheets: string[] = [];
  const hrefs: string[] = [];
  if (!isCss) {
    for (const tag of text.matchAll(/<link\b[^>]*>/giu)) {
      if (!/rel\s*=\s*["']?stylesheet/iu.test(tag[0])) continue;
      const href = /href\s*=\s*["']([^"']+)["']/iu.exec(tag[0])?.[1];
      if (href) hrefs.push(href);
    }
  }
  for (const match of text.matchAll(/@import\s+(?:url\(\s*)?["']?([^"')\s;]+)/giu)) hrefs.push(match[1]!);
  for (const href of hrefs) {
    const resolved = resolvePackagePath(file.path, href);
    if (resolved) stylesheets.push(resolved);
  }
  const classes = new Set<string>();
  const odComponents = new Set<string>();
  const odIds = new Set<string>();
  if (!isCss) {
    for (const match of text.matchAll(/\bclass\s*=\s*["']([^"']*)["']/giu)) for (const name of match[1]!.split(/\s+/u)) if (name) classes.add(name);
    for (const match of text.matchAll(/\bdata-od-component\s*=\s*["']([^"']+)["']/giu)) odComponents.add(match[1]!.trim());
    for (const match of text.matchAll(/\bdata-od-id\s*=\s*["']([^"']+)["']/giu)) odIds.add(match[1]!.trim());
  }
  return { path: file.path, isCss, text, usedTokens, declaredTokens, stylesheets: uniqSorted(stylesheets), classes, odComponents, odIds, uses: isCss ? null : readPageUses(text) };
}

interface ManifestComponentView {
  index: number;
  name: string;
  tag: string | null;
  lib: string | null;
  implementation: string | null;
  page: string | null;
  fixture: string | null;
  spec: string | null;
  selectors: string[];
}

function componentUsedIn(file: ScannedFile, component: ManifestComponentView): boolean {
  if (file.isCss) return false;
  if (file.uses && (file.uses.includes(component.name) || (component.lib !== null && file.uses.includes(`${component.lib}/${component.name}`)))) return true;
  if (component.tag && new RegExp(`<${escapeRegExp(component.tag)}(?=[\\s/>])`, 'iu').test(file.text)) return true;
  if (file.odComponents.has(component.name) || (component.lib && file.odComponents.has(`${component.lib}/${component.name}`))) return true;
  if (component.fixture && file.odIds.has(component.fixture)) return true;
  for (const selector of component.selectors) {
    const trimmed = selector.trim();
    if (/^\.[\w-]+$/u.test(trimmed) && file.classes.has(trimmed.slice(1))) return true;
    if (/^[a-z][\w-]*-[\w-]*$/u.test(trimmed) && new RegExp(`<${escapeRegExp(trimmed)}(?=[\\s/>])`, 'iu').test(file.text)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Main

function manifestComponents(manifest: Record<string, unknown>): ManifestComponentView[] {
  const list = Array.isArray(manifest.components) ? manifest.components : [];
  return list.map((raw, index) => {
    const entry = isRecord(raw) ? raw : {};
    return {
      index,
      name: str(entry.name) ?? `#${index}`,
      tag: str(entry.tag),
      lib: str(entry.lib),
      implementation: str(entry.implementation),
      page: str(entry.page)?.replace(/\\/gu, '/') ?? null,
      fixture: str(entry.fixture),
      spec: str(entry.spec),
      selectors: Array.isArray(entry.selectors) ? entry.selectors.filter((s): s is string => typeof s === 'string') : [],
    };
  });
}

function recordedSymbolIds(manifest: Record<string, unknown>): Map<string, number> {
  const owner = new Map<string, number>();
  const list = Array.isArray(manifest.components) ? manifest.components : [];
  list.forEach((raw, index) => {
    const sketch = isRecord(raw) && isRecord(raw.sketch) ? raw.sketch : null;
    const ids = Array.isArray(sketch?.symbolIds) ? sketch!.symbolIds : [];
    for (const id of ids) if (typeof id === 'string' && id && !owner.has(id)) owner.set(id, index);
  });
  return owner;
}

function familyOfName(name: string): string {
  return sketchNameSegments(name)[0] ?? '';
}

const hasPrefix = isUnderSketchFamily;

function previousSketchSource(manifest: Record<string, unknown>): ComponentsManifestSketchSource | null {
  const sketch = isRecord(manifest.source) && isRecord(manifest.source.sketch) ? manifest.source.sketch : null;
  if (!sketch || sketch.kind !== 'sketch' || typeof sketch.sha256 !== 'string') return null;
  return sketch as unknown as ComponentsManifestSketchSource;
}

type SymbolState = 'added' | 'removed' | 'renamed' | 'changed';

export function computeSketchImpact(input: SketchImpactInput): SketchImpactReport {
  const { manifest, diff } = input;
  const components = manifestComponents(manifest);
  const symbolsDiff: SketchImpactEntityDiff = diff.entities.symbols ?? { added: [], removed: [], renamed: [], changed: [] };

  // 1. Every symbol the diff names, with its current (or last) name.
  const diffSymbols = new Map<string, { id: string; name: string; state: SymbolState; changes: number; truncated: number; from?: string }>();
  for (const row of symbolsDiff.added) diffSymbols.set(row.id, { id: row.id, name: row.name, state: 'added', changes: 0, truncated: 0 });
  for (const row of symbolsDiff.removed) diffSymbols.set(row.id, { id: row.id, name: row.name, state: 'removed', changes: 0, truncated: 0 });
  for (const row of symbolsDiff.renamed) diffSymbols.set(row.id, { id: row.id, name: row.to, state: 'renamed', changes: (row.changes?.length ?? 0) + (row.truncated ?? 0), truncated: row.truncated ?? 0, from: row.from });
  for (const row of symbolsDiff.changed) diffSymbols.set(row.id, { id: row.id, name: row.name, state: 'changed', changes: (row.changes?.length ?? 0) + (row.truncated ?? 0), truncated: row.truncated ?? 0 });

  // 2. Ownership: recorded ids, then the A2 linker — over the whole new
  // extraction when supplied (so unchanged parents of a nested change have an
  // owner too), else over the diff's symbols. Removed symbols are only in the
  // diff and are always added.
  const extract = input.extract ?? null;
  const recorded = recordedSymbolIds(manifest);
  const linkSymbols = new Map<string, string>();
  for (const symbol of extract?.symbols ?? []) linkSymbols.set(symbol.id, symbol.name);
  for (const symbol of diffSymbols.values()) if (!linkSymbols.has(symbol.id)) linkSymbols.set(symbol.id, symbol.name);
  const linkInput: LinkSketchExtract = {
    generator: { version: diff.to.extractVersion },
    file: { label: diff.to.label, sha256: diff.to.sha256, sizeBytes: 0 },
    symbols: [...linkSymbols.entries()].map(([id, name]) => ({ id, name })),
  };
  const link = linkSketchToManifest(manifest, linkInput);
  const linked = new Map<string, { index: number; family: string; by: SketchImpactLinkedBy }>();
  for (const entry of link.matched) {
    for (const match of entry.matches) {
      for (const id of match.symbolIds) {
        if (!linked.has(id)) linked.set(id, { index: entry.index, family: match.family, by: match.method === 'declared' ? 'family' : 'name-rule' });
      }
    }
  }
  const ownerOf = (id: string): { index: number; family: string | null; by: SketchImpactLinkedBy } | null => {
    const recordedIndex = recorded.get(id);
    if (recordedIndex !== undefined) return { index: recordedIndex, family: linked.get(id)?.index === recordedIndex ? linked.get(id)!.family : null, by: 'recorded' };
    const viaLink = linked.get(id);
    return viaLink ? { index: viaLink.index, family: viaLink.family, by: viaLink.by } : null;
  };

  // 3. Per-component accumulation.
  interface Acc {
    linkedBy: Set<SketchImpactLinkedBy>;
    families: Set<string>;
    added: SketchImpactEntityRef[];
    removed: SketchImpactEntityRef[];
    renamed: Array<{ id: string; from: string; to: string; changes: number }>;
    changed: Array<SketchImpactEntityRef & { changes: number }>;
    nested: Map<string, SketchImpactEntityRef & { via: string }>;
    truncated: number;
  }
  const acc = new Map<number, Acc>();
  const accOf = (index: number): Acc => {
    let entry = acc.get(index);
    if (!entry) {
      entry = { linkedBy: new Set(), families: new Set(), added: [], removed: [], renamed: [], changed: [], nested: new Map(), truncated: 0 };
      acc.set(index, entry);
    }
    return entry;
  };
  const unowned: Array<{ id: string; name: string; state: SymbolState }> = [];
  for (const symbol of diffSymbols.values()) {
    const owner = ownerOf(symbol.id);
    if (!owner) {
      unowned.push(symbol);
      continue;
    }
    const entry = accOf(owner.index);
    entry.linkedBy.add(owner.by);
    if (owner.family) entry.families.add(owner.family);
    entry.truncated += symbol.truncated;
    if (symbol.state === 'added') entry.added.push({ id: symbol.id, name: symbol.name });
    else if (symbol.state === 'removed') entry.removed.push({ id: symbol.id, name: symbol.name });
    else if (symbol.state === 'renamed') entry.renamed.push({ id: symbol.id, from: symbol.from ?? '', to: symbol.name, changes: symbol.changes });
    else entry.changed.push({ id: symbol.id, name: symbol.name, changes: symbol.changes });
  }

  // 4. Nesting: a component whose symbols instance a changed symbol.
  if (extract) {
    const parents = new Map<string, string[]>();
    const nameById = new Map<string, string>();
    for (const symbol of extract.symbols) {
      nameById.set(symbol.id, symbol.name);
      for (const child of symbol.childSymbolIds ?? []) {
        const list = parents.get(child) ?? [];
        list.push(symbol.id);
        parents.set(child, list);
      }
    }
    const seeds = [...diffSymbols.values()]
      .filter((symbol) => symbol.state === 'changed' || symbol.state === 'removed' || (symbol.state === 'renamed' && symbol.changes > 0))
      .map((symbol) => symbol.id)
      .sort(compare);
    for (const seed of seeds) {
      const seen = new Set<string>([seed]);
      let frontier = [seed];
      for (let depth = 0; depth < MAX_NESTING_DEPTH && frontier.length > 0; depth += 1) {
        const next: string[] = [];
        for (const id of frontier) {
          for (const parent of parents.get(id) ?? []) {
            if (seen.has(parent)) continue;
            seen.add(parent);
            next.push(parent);
            if (diffSymbols.has(parent)) continue;
            const owner = ownerOf(parent);
            if (!owner) continue;
            const entry = accOf(owner.index);
            if (!entry.nested.has(parent)) entry.nested.set(parent, { id: parent, name: nameById.get(parent) ?? parent, via: seed });
          }
        }
        frontier = next.sort(compare);
      }
    }
  }

  // 5. Value changes and tokens.
  const valueChanges = collectValueChanges(diff);
  const declarations = input.tokensCss ? parseTokenDeclarations(input.tokensCss) : [];
  const removedDefined = new Set((diff.tokens?.defined?.colors?.removed ?? []).map((c) => normalizeColor(c)).filter((c): c is string => c !== null));
  const kept = input.kept ?? null;
  const keptAll = kept?.all === true;
  const keptTokenNames = new Set(kept?.tokens ?? []);
  const normValue = (value: string): string => normalizeColor(value) ?? String(value).trim();
  const keptValues = (kept?.values ?? []).map((value) => ({ from: normValue(value.from), to: value.to === undefined ? null : normValue(value.to) }));
  const valueKept = (change: { from: string; to: string }): boolean => keptAll
    || keptValues.some((value) => value.from === change.from && (value.to === null || value.to === change.to));
  const tokens: SketchImpactToken[] = [];
  for (const declaration of declarations) {
    const kind = classifyToken(declaration.name, declaration.value);
    const candidates: SketchImpactTokenCandidate[] = [];
    const localCandidates: SketchImpactTokenCandidate[] = [];
    for (const change of valueChanges) {
      const match = tokenMatches({ name: declaration.name, value: declaration.value, kind }, change);
      if (!match) continue;
      const candidate = { category: change.category, property: change.property, from: change.from, to: change.to, count: change.count, match };
      if (change.global) {
        candidates.push(candidate);
        if (!change.tokens.includes(declaration.name)) change.tokens.push(declaration.name);
      } else {
        localCandidates.push(candidate);
      }
    }
    const color = kind === 'color' ? normalizeColor(declaration.value) : null;
    const removedFromSketch = color !== null && removedDefined.has(color);
    if (candidates.length === 0 && localCandidates.length === 0 && !removedFromSketch) continue;
    const byCount = (a: SketchImpactTokenCandidate, b: SketchImpactTokenCandidate) => b.count - a.count || compare(a.to, b.to) || compare(a.property, b.property);
    candidates.sort(byCount);
    localCandidates.sort(byCount);
    // Kept by name (every selector block), or when every candidate change is kept by value.
    const decision = candidates.length === 0 ? null : keptTokenNames.has(declaration.name) || candidates.every(valueKept) ? 'kept' : 'open';
    tokens.push({ ...declaration, kind, candidates, localCandidates, removedFromSketch, decision });
  }
  const keptTokenSet = new Set(tokens.filter((token) => token.decision === 'kept').map((token) => token.name));
  const openTokenSet = new Set(tokens.filter((token) => token.decision === 'open').map((token) => token.name));
  for (const change of valueChanges) {
    change.tokens.sort(compare);
    change.kept = change.global && (valueKept(change)
      || (change.tokens.length > 0 && change.tokens.every((name) => keptTokenSet.has(name) && !openTokenSet.has(name))));
  }
  tokens.sort((a, b) => compare(a.name, b.name) || compare(a.selector, b.selector));
  /** Tokens whose value a global Sketch change moves; `true` when the change is kept (code wins). */
  const pageTokens = new Map<string, boolean>();
  for (const token of tokens) if (token.candidates.length > 0) pageTokens.set(token.name, (pageTokens.get(token.name) ?? true) && token.decision === 'kept');
  const colorPairs = valueChanges.filter((change) => change.category === 'colors' && change.global);
  /** Old colour → its most frequent new value (the one a literal most likely becomes), and whether that change is kept. */
  const colorTarget = new Map<string, { to: string; kept: boolean }>();
  for (const change of [...colorPairs].sort((a, b) => b.count - a.count || compare(a.to, b.to))) {
    if (!colorTarget.has(change.from)) colorTarget.set(change.from, { to: change.to, kept: change.kept });
  }

  // 6. Spec literals (only open changes make a component affected).
  const specLiteralsOf = (spec: string | null) => (spec
    ? [...colorTarget.entries()].filter(([from]) => countColorLiterals(spec, from) > 0).map(([from, target]) => ({ from, to: target.to, kept: target.kept })).sort((a, b) => compare(a.from, b.from))
    : []);
  for (const component of components) {
    if (specLiteralsOf(component.spec).some((literal) => !literal.kept) && !acc.has(component.index)) accOf(component.index);
  }

  const removedIds = new Set(symbolsDiff.removed.map((row) => row.id));
  const extractIds = extract ? new Set(extract.symbols.map((symbol) => symbol.id)) : null;
  const allRecordedRemoved = (index: number): boolean => {
    const raw = Array.isArray(manifest.components) ? manifest.components[index] : null;
    const sketch = isRecord(raw) && isRecord(raw.sketch) ? raw.sketch : null;
    const ids = (Array.isArray(sketch?.symbolIds) ? sketch!.symbolIds : []).filter((id): id is string => typeof id === 'string' && id.length > 0);
    return ids.length > 0 && ids.every((id) => removedIds.has(id) || (extractIds !== null && !extractIds.has(id)));
  };
  const componentReports: SketchImpactComponent[] = [...acc.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, entry]) => {
      const component = components[index]!;
      const direct = entry.added.length + entry.removed.length + entry.changed.length + entry.renamed.filter((row) => row.changes > 0).length > 0;
      const nested = [...entry.nested.values()].sort((a, b) => compare(a.name, b.name) || compare(a.id, b.id));
      const impact: SketchImpactComponent['impact'] = direct ? 'direct' : nested.length > 0 ? 'nested' : entry.renamed.length > 0 ? 'renamed' : 'spec';
      return {
        index,
        name: component.name,
        tag: component.tag,
        lib: component.lib,
        implementation: component.implementation,
        page: component.page,
        fixture: component.fixture,
        impact,
        linkedBy: [...entry.linkedBy].sort(compare) as SketchImpactLinkedBy[],
        families: uniqSorted(entry.families),
        symbols: {
          added: entry.added.sort((a, b) => compare(a.name, b.name) || compare(a.id, b.id)),
          removed: entry.removed.sort((a, b) => compare(a.name, b.name) || compare(a.id, b.id)),
          renamed: entry.renamed.sort((a, b) => compare(a.to, b.to) || compare(a.id, b.id)),
          changed: entry.changed.sort((a, b) => compare(a.name, b.name) || compare(a.id, b.id)),
          nested: { count: nested.length, sample: nested.slice(0, MAX_NESTED_SAMPLE) },
        },
        allSymbolsRemoved: allRecordedRemoved(index) && entry.added.length === 0,
        truncatedChanges: entry.truncated,
        specLiterals: specLiteralsOf(component.spec),
      };
    });
  const impactByIndex = new Map(componentReports.map((report) => [report.index, report.impact]));

  // 7. Pages.
  const scanned = input.files.map(scanFile).sort((a, b) => compare(a.path, b.path));
  const byPath = new Map(scanned.map((file) => [file.path, file]));
  const htmlPages = scanned.filter((file) => !file.isCss);
  /** A colour hard-coded on more than half of the scanned HTML pages (with at least `COMMON_LITERAL_MIN_PAGES` pages) is common: alone it only makes a page `review`. */
  const commonColors = new Set<string>();
  if (htmlPages.length >= COMMON_LITERAL_MIN_PAGES) {
    for (const from of colorTarget.keys()) {
      const pagesWith = htmlPages.filter((file) => countColorLiterals(file.text, from) > 0).length;
      if (pagesWith / htmlPages.length > COMMON_LITERAL_SHARE) commonColors.add(from);
    }
  }
  const fixturePath = (isRecord(manifest.source) && str(manifest.source.componentsHtml)) || 'components.html';
  const previewFiles: DesignTemplatePreviewFile[] = scanned
    .filter((file) => !file.isCss && file.path.startsWith('preview/'))
    .map((file) => ({ path: file.path, html: file.text }));
  const templates = buildDesignTemplatePages(manifest as Pick<ComponentsManifest, 'templates'>, previewFiles);
  const templateByPath = new Map(templates.map((template) => [template.page, template.id]));
  const componentPages = new Map<string, number[]>();
  for (const component of components) {
    if (!component.page) continue;
    const list = componentPages.get(component.page) ?? [];
    list.push(component.index);
    componentPages.set(component.page, list);
  }

  /** Changed tokens a stylesheet reads, following its own @imports, and the sheets that carry them or old literals. */
  const sheetCache = new Map<string, { tokens: Set<string>; sheets: Set<string> }>();
  const sheetFacts = (file: string, stack: Set<string>): { tokens: Set<string>; sheets: Set<string> } => {
    const cached = sheetCache.get(file);
    if (cached) return cached;
    const facts = { tokens: new Set<string>(), sheets: new Set<string>() };
    const sheet = byPath.get(file);
    if (!sheet || stack.has(file)) return facts;
    stack.add(file);
    // Only reads count: a sheet that declares (pastes) a token or hard-codes an old value is listed on its own.
    for (const name of sheet.usedTokens) if (pageTokens.has(name)) facts.tokens.add(name);
    const hasLiteral = [...colorTarget.keys()].some((from) => countColorLiterals(sheet.text, from) > 0);
    if (facts.tokens.size > 0 || hasLiteral) facts.sheets.add(file);
    for (const child of sheet.stylesheets) {
      const nested = sheetFacts(child, stack);
      nested.tokens.forEach((name) => facts.tokens.add(name));
      nested.sheets.forEach((name) => facts.sheets.add(name));
    }
    stack.delete(file);
    sheetCache.set(file, facts);
    return facts;
  };

  const pages: SketchImpactPage[] = [];
  for (const file of scanned) {
    const role: SketchImpactPageRole = file.isCss
      ? 'stylesheet'
      : file.path === fixturePath
        ? 'fixture'
        : templateByPath.has(file.path)
          ? 'template'
          : componentPages.has(file.path)
            ? 'component-preview'
            : 'preview';
    const used = new Map<string, SketchImpactComponent['impact']>();
    for (const component of components) {
      const impact = impactByIndex.get(component.index);
      if (impact !== 'direct' && impact !== 'nested') continue;
      if ((componentPages.get(file.path) ?? []).includes(component.index) || componentUsedIn(file, component)) used.set(component.name, impact);
    }
    // Component preview pages also own their component's spec-only literals.
    for (const index of componentPages.get(file.path) ?? []) {
      if (impactByIndex.get(index) === 'spec') used.set(components[index]!.name, 'spec');
    }
    const read = new Set([...file.usedTokens].filter((name) => pageTokens.has(name)));
    const via = new Set<string>();
    if (!file.isCss) {
      for (const sheet of file.stylesheets) {
        const facts = sheetFacts(sheet, new Set());
        facts.tokens.forEach((name) => read.add(name));
        facts.sheets.forEach((name) => via.add(name));
      }
    }
    const declared = [...file.declaredTokens].filter((name) => pageTokens.has(name));
    const openTokens = uniqSorted([...read].filter((name) => !pageTokens.get(name)));
    const openDeclares = uniqSorted(declared.filter((name) => !pageTokens.get(name)));
    const keptTokens = uniqSorted([...read, ...declared].filter((name) => pageTokens.get(name)));
    const literals: SketchImpactPage['literals'] = [];
    for (const [from, target] of colorTarget) {
      const count = countColorLiterals(file.text, from);
      if (count > 0) literals.push({ from, to: target.to, count, kept: target.kept, common: commonColors.has(from) });
    }
    literals.sort((a, b) => compare(a.from, b.from));
    if (file.isCss) {
      // A stylesheet is listed only when it must be edited itself.
      if (declared.length === 0 && literals.length === 0) continue;
    } else if (used.size === 0 && read.size === 0 && declared.length === 0 && literals.length === 0) {
      continue;
    }
    const openLiterals = literals.filter((literal) => !literal.kept);
    const usesDirect = [...used.values()].some((impact) => impact === 'direct' || impact === 'spec');
    const action: SketchImpactPage['action'] = usesDirect || openDeclares.length > 0 || openLiterals.some((literal) => !literal.common)
      ? 'regenerate'
      : used.size > 0 || openTokens.length > 0 || openLiterals.length > 0
        ? 'review'
        : 'reviewed-unchanged';
    const templateId = templateByPath.get(file.path);
    pages.push({
      path: file.path,
      role,
      ...(templateId ? { templateId } : {}),
      action,
      components: [...used.entries()].map(([name, impact]) => ({ name, impact })).sort((a, b) => compare(a.name, b.name)),
      tokens: openTokens,
      declaresTokens: openDeclares,
      keptTokens,
      literals,
      via: uniqSorted(via),
      uses: file.uses,
    });
  }

  // 8. Families no component owns.
  const familyNames = new Map<string, string[]>();
  if (extract) {
    for (const symbol of extract.symbols) {
      const family = familyOfName(symbol.name);
      const list = familyNames.get(family) ?? [];
      list.push(symbol.id);
      familyNames.set(family, list);
    }
  }
  const unmapped = new Map<string, { ids: string[]; names: string[]; counts: Record<SymbolState, number> }>();
  const ignoredPrefixes = sketchIgnoredFamilyPrefixes(manifest);
  const ignored = new Map<string, number>();
  for (const symbol of unowned) {
    const ignoredBy = ignoredPrefixes.filter((prefix) => hasPrefix(symbol.name, prefix)).sort((a, b) => b.length - a.length)[0];
    if (ignoredBy !== undefined) {
      ignored.set(ignoredBy, (ignored.get(ignoredBy) ?? 0) + 1);
      continue;
    }
    const family = familyOfName(symbol.name);
    const entry = unmapped.get(family) ?? { ids: [], names: [], counts: { added: 0, removed: 0, renamed: 0, changed: 0 } };
    entry.ids.push(symbol.id);
    entry.names.push(symbol.name);
    entry.counts[symbol.state] += 1;
    unmapped.set(family, entry);
  }
  const unmappedFamilies: SketchImpactFamily[] = [...unmapped.entries()]
    .sort((a, b) => compare(a[0], b[0]))
    .map(([family, entry]) => {
      const total = extract ? (familyNames.get(family)?.length ?? 0) : null;
      const onlyAdded = entry.counts.removed + entry.counts.renamed + entry.counts.changed === 0;
      const ambiguousWith = uniqSorted(link.ambiguous
        .filter((row) => row.family === family || hasPrefix(row.family, family) || hasPrefix(family, row.family))
        .flatMap((row) => row.candidates.map((candidate) => candidate.name)));
      const suggestions = link.suggestions
        .filter((row) => hasPrefix(row.family, family))
        .map((row) => ({ family: row.family, component: row.name, method: row.method }))
        .sort((a, b) => compare(a.family, b.family) || compare(a.component, b.component));
      return {
        family,
        isNew: onlyAdded && (total === null || total === entry.counts.added),
        counts: entry.counts,
        totalSymbols: total,
        symbolIds: uniqSorted(entry.ids),
        sampleNames: uniqSorted(entry.names).slice(0, MAX_REFS),
        ambiguousWith,
        suggestions,
      };
    });

  const previous = previousSketchSource(manifest);
  const derivedTokenFiles = ['design-tokens.json', 'tailwind-v4.css', 'dao-vars-map.css']
    .filter((name) => (input.rootFileNames ?? input.files.map((file) => file.path)).includes(name));
  const count = (state: SymbolState) => [...diffSymbols.values()].filter((symbol) => symbol.state === state).length;
  return {
    schemaVersion: SKETCH_IMPACT_SCHEMA,
    from: { label: diff.from.label, sha256: diff.from.sha256 },
    to: { label: diff.to.label, sha256: diff.to.sha256 },
    extractorMismatch: Boolean(diff.extractorMismatch),
    withExtract: extract !== null,
    symbolsByDigest: diff.symbolsByDigest === true,
    scanned: { dirs: [...(input.scannedDirs ?? [])], files: scanned.length },
    provenance: {
      previous,
      matchesFrom: previous ? previous.sha256 === diff.from.sha256 : null,
      matchesTo: previous ? previous.sha256 === diff.to.sha256 : null,
    },
    summary: {
      symbols: { added: count('added'), removed: count('removed'), renamed: count('renamed'), changed: count('changed') },
      components: {
        direct: componentReports.filter((row) => row.impact === 'direct').length,
        nested: componentReports.filter((row) => row.impact === 'nested').length,
        renamed: componentReports.filter((row) => row.impact === 'renamed').length,
        spec: componentReports.filter((row) => row.impact === 'spec').length,
      },
      tokens: tokens.filter((token) => token.candidates.length > 0 || token.removedFromSketch).length,
      tokensKept: tokens.filter((token) => token.decision === 'kept').length,
      tokensLocalOnly: tokens.filter((token) => token.candidates.length === 0 && !token.removedFromSketch).length,
      valueChanges: valueChanges.length,
      globalValueChanges: valueChanges.filter((change) => change.global).length,
      keptValueChanges: valueChanges.filter((change) => change.kept).length,
      pages: {
        regenerate: pages.filter((page) => page.action === 'regenerate').length,
        review: pages.filter((page) => page.action === 'review').length,
        reviewedUnchanged: pages.filter((page) => page.action === 'reviewed-unchanged').length,
        templates: pages.filter((page) => page.role === 'template').length,
        withoutMarker: pages.filter((page) => page.role !== 'stylesheet' && page.uses === null).length,
      },
      truncatedChanges: (Object.values(diff.entities) as Array<SketchImpactEntityDiff | undefined>)
        .flatMap((entity) => [...(entity?.changed ?? []), ...(entity?.renamed ?? [])])
        .reduce((total, row) => total + (row.truncated ?? 0), 0),
      unmappedFamilies: unmappedFamilies.length,
      unownedSymbols: unowned.length - [...ignored.values()].reduce((total, n) => total + n, 0),
      ignoredSymbols: [...ignored.values()].reduce((total, n) => total + n, 0),
    },
    components: componentReports,
    tokens,
    valueChanges,
    pages,
    unmappedFamilies,
    ignoredFamilies: [...ignored.entries()].map(([family, symbols]) => ({ family, symbols })).sort((a, b) => compare(a.family, b.family)),
    derivedTokenFiles,
  };
}

export function isSketchImpactDiff(value: unknown): value is SketchImpactDiff {
  if (!isRecord(value) || value.schemaVersion !== SKETCH_DIFF_SCHEMA_ID) return false;
  if (!isRecord(value.from) || !isRecord(value.to) || !isRecord(value.entities)) return false;
  return typeof value.from.sha256 === 'string' && typeof value.to.sha256 === 'string';
}

/** Short human summary for the CLI without `--json`. */
export function formatSketchImpact(report: SketchImpactReport, limit = 25): string {
  const s = report.summary;
  const head = <T>(list: T[]) => list.slice(0, limit);
  const more = (list: unknown[]) => (list.length > limit ? [`    … ${list.length - limit} more (use --json)`] : []);
  const lines = [
    `Sketch ${report.from.label} → ${report.to.label}${report.extractorMismatch ? ' (extractor versions differ)' : ''}${report.withExtract ? '' : ' · no --extract: nested impact and family sizes not computed'}`,
    `  manifest provenance: ${report.provenance.previous ? `${report.provenance.previous.label}${report.provenance.matchesFrom ? ' (= from)' : report.provenance.matchesTo ? ' (= to, already updated)' : ' (neither side of this diff)'}` : 'no source.sketch recorded'}`,
    `  symbols: +${s.symbols.added} −${s.symbols.removed} renamed ${s.symbols.renamed} changed ${s.symbols.changed}; ${s.unownedSymbols} owned by no component${s.ignoredSymbols ? `, ${s.ignoredSymbols} in ignored families` : ''}`,
    `  components: ${s.components.direct} direct, ${s.components.nested} nested, ${s.components.renamed} renamed only, ${s.components.spec} spec literals only`,
    `  tokens: ${s.tokens} affected, ${s.tokensKept} kept${s.tokensLocalOnly ? `, ${s.tokensLocalOnly} with local candidates only` : ''} (${s.globalValueChanges} global of ${s.valueChanges} value changes, ${s.keptValueChanges} kept)`,
    `  pages: ${s.pages.regenerate} regenerate, ${s.pages.review} review, ${s.pages.reviewedUnchanged} reviewed-unchanged (${s.pages.templates} template pages; ${s.pages.withoutMarker} without a data-od-uses marker) · scanned ${report.scanned.files} files${report.scanned.dirs.length ? ` in ${report.scanned.dirs.join(', ')}` : ''}`,
  ];
  if (report.symbolsByDigest) lines.push('  note: the diff compared against a digest — symbol changes have no field-level detail');
  if (s.truncatedChanges) lines.push(`  note: the diff truncated ${s.truncatedChanges} field changes (50 are listed per entity); value changes may be incomplete`);
  if (report.components.length) {
    lines.push('Components:');
    for (const row of head(report.components)) {
      const parts = [
        row.symbols.changed.length ? `~${row.symbols.changed.length}` : '',
        row.symbols.added.length ? `+${row.symbols.added.length}` : '',
        row.symbols.removed.length ? `−${row.symbols.removed.length}` : '',
        row.symbols.renamed.length ? `renamed ${row.symbols.renamed.length}` : '',
        row.symbols.nested.count ? `nested ${row.symbols.nested.count}` : '',
        row.specLiterals.length ? `spec literals ${row.specLiterals.length}` : '',
        row.allSymbolsRemoved ? 'ALL SYMBOLS REMOVED (needs confirmation)' : '',
      ].filter(Boolean).join(' ');
      lines.push(`    ${row.name} [${row.impact}; ${row.linkedBy.join(',') || 'spec'}] ${parts}`);
    }
    lines.push(...more(report.components));
  }
  if (report.tokens.length) {
    lines.push('Tokens:');
    for (const token of head(report.tokens)) {
      const first = token.candidates[0];
      const local = token.localCandidates[0];
      lines.push(`    ${token.name} (${token.selector}) ${token.value}${first ? ` → ${first.to}${token.candidates.length > 1 ? ` (+${token.candidates.length - 1} other candidates)` : ''}${token.decision === 'kept' ? ' [kept]' : ''}` : local ? ` local only → ${local.to}` : ''}${token.removedFromSketch ? ' · no longer defined in Sketch' : ''}`);
    }
    lines.push(...more(report.tokens));
  }
  if (report.pages.length) {
    lines.push('Pages:');
    for (const page of head(report.pages)) {
      lines.push(`    ${page.action.padEnd(18)} ${page.path} (${page.role}${page.templateId ? ` ${page.templateId}` : ''})${page.components.length ? ` components: ${page.components.map((c) => c.name).join(', ')}` : ''}${page.tokens.length ? ` tokens: ${page.tokens.length}` : ''}${page.literals.length ? ` literals: ${page.literals.length}` : ''}`);
    }
    lines.push(...more(report.pages));
  }
  if (report.unmappedFamilies.length) {
    lines.push('Families owned by no component (decide: map to a component or add a design-only one):');
    for (const family of head(report.unmappedFamilies)) {
      const c = family.counts;
      lines.push(`    ${family.family || '(unnamed)'}${family.isNew ? ' [new]' : ''} +${c.added} −${c.removed} ~${c.changed} renamed ${c.renamed}${family.totalSymbols !== null ? ` of ${family.totalSymbols}` : ''}${family.ambiguousWith.length ? ` · ambiguous: ${family.ambiguousWith.join(' | ')}` : ''}${family.suggestions.length ? ` · suggestions: ${family.suggestions.map((row) => `${row.family} → ${row.component}`).join(', ')}` : ''}`);
    }
    lines.push(...more(report.unmappedFamilies));
  }
  if (report.derivedTokenFiles.length && report.tokens.length) lines.push(`Derived token files to keep in step with tokens.css: ${report.derivedTokenFiles.join(', ')}`);
  return lines.join('\n');
}
