/**
 * Schema of `od tools sketch extract` output (`od-sketch-extract/v1`) and of
 * `od tools sketch diff` output (`od-sketch-diff/v1`). Documented in
 * `docs/design-systems.md` § "Sketch extraction".
 *
 * Every array is sorted (by `id`, else by value) and every number is rounded,
 * so one input file always produces the same bytes.
 */

export const SKETCH_EXTRACT_SCHEMA = 'od-sketch-extract/v1';
export const SKETCH_DIFF_SCHEMA = 'od-sketch-diff/v1';
/** Bump when the extraction output changes for the same input file. */
export const SKETCH_EXTRACT_VERSION = '1.1.0';
export const SKETCH_EXTRACT_GENERATOR = 'od-sketch-extract';

/** `#rrggbb`, or `#rrggbbaa` when alpha < 1. */
export type HexColor = string;

export interface SketchColorRef {
  color: HexColor;
  /** Shared swatch the colour is bound to, when the layer uses one. */
  swatchId?: string;
}

export interface SketchGradient {
  /** linear | radial | angular */
  type: string;
  stops: Array<{ position: number } & SketchColorRef>;
}

export interface SketchFill {
  color?: HexColor;
  swatchId?: string;
  gradient?: SketchGradient;
  /** Archive path of the image (`images/<sha1>.<ext>`); bytes are never copied. */
  image?: string;
  opacity?: number;
}

export interface SketchBorder {
  color?: HexColor;
  swatchId?: string;
  gradient?: SketchGradient;
  thickness: number;
  position: 'center' | 'inside' | 'outside';
  dash?: number[];
}

export interface SketchShadow {
  x: number;
  y: number;
  blur: number;
  spread: number;
  color: HexColor;
  swatchId?: string;
}

export interface SketchTextStyle {
  font?: string;
  size?: number;
  lineHeight?: number;
  letterSpacing?: number;
  color?: HexColor;
  swatchId?: string;
  align?: 'left' | 'right' | 'center' | 'justified' | 'natural';
  underline?: boolean;
  strikethrough?: boolean;
}

export interface SketchStyle {
  fills?: SketchFill[];
  borders?: SketchBorder[];
  shadows?: SketchShadow[];
  innerShadows?: SketchShadow[];
  /** Layer opacity when it is not 1. */
  opacity?: number;
  blur?: number;
  /** Corner radii from `style.corners` (one value when all corners match). */
  radius?: number[];
  text?: SketchTextStyle;
}

export interface SketchFrame {
  x?: number;
  y?: number;
  w: number;
  h: number;
}

export interface SketchLayout {
  /** horizontal | vertical */
  direction: string;
  gap?: number;
  crossGap?: number;
  justify?: number;
  align?: number;
  wrap?: boolean;
}

export interface SketchPadding {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface SketchOverrideValue {
  /** `<layerId>[/<layerId>…]_<property>` exactly as Sketch writes it. */
  name: string;
  value: string;
}

export interface SketchLayerNode {
  id: string;
  /** Sketch `_class` (text, rectangle, symbolInstance, group, …). */
  class: string;
  name: string;
  frame: SketchFrame;
  hidden?: true;
  style?: SketchStyle;
  /** Shared layer/text style id. */
  sharedStyleId?: string;
  /** Text content of a text layer. */
  text?: string;
  /** For a symbol instance: the master's `symbolID`. */
  symbolId?: string;
  overrides?: SketchOverrideValue[];
  /** Bitmap layer image path (`images/<sha1>.<ext>`). */
  image?: string;
  /** Corner radii from `fixedRadius` / path points when `style.corners` is absent. */
  radius?: number[];
  layout?: SketchLayout;
  padding?: SketchPadding;
  /** Children in z-order (Sketch order), not sorted. */
  children?: SketchLayerNode[];
}

export interface SketchPageEntry {
  id: string;
  name: string;
  /** Position in the document's page list. */
  index: number;
  layerCount: number;
  artboardCount: number;
  symbolMasterCount: number;
}

export interface SketchSymbolOverrideProperty {
  name: string;
  canOverride: boolean;
}

export interface SketchSymbolEntry {
  /** Sketch `symbolID` — what instances reference and what survives renames. */
  id: string;
  /** The master layer's `do_objectID`. */
  objectId: string;
  name: string;
  /** Page id the master lives on. */
  page: string;
  frame: SketchFrame;
  style?: SketchStyle;
  layout?: SketchLayout;
  padding?: SketchPadding;
  allowsOverrides: boolean;
  overrideProperties: SketchSymbolOverrideProperty[];
  /** Distinct `symbolID`s of nested instances, sorted. */
  childSymbolIds: string[];
  variantProperties?: Array<{ name: string; value: string }>;
  layers: SketchLayerNode[];
}

export interface SketchSharedStyleEntry {
  id: string;
  name: string;
  style: SketchStyle;
}

export interface SketchSwatchEntry {
  id: string;
  name: string;
  color: HexColor;
}

export interface SketchColorAssetEntry {
  id: string;
  name: string;
  color?: HexColor;
  gradient?: SketchGradient;
}

export interface SketchForeignEntry {
  /** Local id instances / layers use (symbolID for symbols, do_objectID for styles/swatches). */
  id: string;
  /** Id of the original in the library. */
  remoteId: string;
  name: string;
  library: string;
}

export interface SketchTokenCount<T> {
  value: T;
  /** Occurrences in the collection it belongs to (layers, or definitions). */
  count: number;
}

export interface SketchTypographyToken {
  font: string;
  size: number;
  lineHeight?: number;
  letterSpacing?: number;
}

export interface SketchTokens {
  colors: Array<SketchTokenCount<HexColor>>;
  fonts: Array<SketchTokenCount<string>>;
  typography: Array<SketchTokenCount<SketchTypographyToken> & { key: string }>;
  radii: Array<SketchTokenCount<number>>;
  spacing: Array<SketchTokenCount<number>>;
  shadows: Array<SketchTokenCount<string>>;
  images: Array<SketchTokenCount<string>>;
}

export interface SketchExtract {
  schemaVersion: typeof SKETCH_EXTRACT_SCHEMA;
  generator: { name: string; version: string };
  file: {
    /** Caller-supplied version label (`--label`); the file's path is never recorded. */
    label: string;
    sha256: string;
    sizeBytes: number;
    documentId: string;
    sketchVersion?: number;
    compatibilityVersion?: number;
    appVersion?: string;
  };
  filters: { excludeSymbolPrefixes: string[]; excludedSymbolCount: number };
  pages: SketchPageEntry[];
  symbols: SketchSymbolEntry[];
  layerStyles: SketchSharedStyleEntry[];
  textStyles: SketchSharedStyleEntry[];
  swatches: SketchSwatchEntry[];
  colorAssets: SketchColorAssetEntry[];
  foreign: {
    symbols: SketchForeignEntry[];
    layerStyles: SketchForeignEntry[];
    textStyles: SketchForeignEntry[];
    swatches: SketchForeignEntry[];
  };
  tokens: {
    /** Values layers on every page actually use (symbol masters included). */
    usedByLayers: SketchTokens;
    /** Values the document defines: shared layer/text styles, swatches, colour assets. */
    defined: SketchTokens;
  };
  /** Structural problems found while extracting; nothing is dropped because of them. */
  warnings: SketchExtractWarning[];
  /**
   * Present on a digest (`od tools sketch index`): symbols carry only id, name,
   * page, frame, childSymbolIds and `contentSha256`. See `digest.ts`.
   */
  index?: { kind: 'symbol-digest'; version: number };
}

export interface SketchExtractWarning {
  /**
   * duplicate-id: two entities share an id — each is keyed `<id>@<objectId>`
   * (symbols) or `<id>#<n>` instead, see `keys`. empty-id: an entity has no id
   * and is keyed by `keys[0]`. duplicate-layer-id / empty-layer-id: inside one
   * symbol's layer tree; the diff then compares that tree's layers by position.
   */
  code: 'duplicate-id' | 'empty-id' | 'duplicate-layer-id' | 'empty-layer-id';
  /** Entity collection (`symbols`, `layerStyles`, …) the warning concerns. */
  kind: string;
  id: string;
  /** For layer warnings: the symbol whose tree holds the layers. */
  symbolId?: string;
  /** Keys the affected entities were given in the extraction. */
  keys?: string[];
}

export interface SketchFieldChange {
  path: string;
  from?: unknown;
  to?: unknown;
}

export interface SketchEntityRef {
  id: string;
  name: string;
}

export interface SketchEntityDiff {
  added: SketchEntityRef[];
  removed: SketchEntityRef[];
  /** Same id, different name. `changes` lists content changes made alongside the rename. */
  renamed: Array<{ id: string; from: string; to: string; changes: SketchFieldChange[]; truncated?: number }>;
  /** Same id and name, different content. */
  changed: Array<SketchEntityRef & { changes: SketchFieldChange[]; truncated?: number }>;
}

export interface SketchTokenSetDiff {
  added: string[];
  removed: string[];
}

export type SketchEntityKind =
  | 'pages'
  | 'symbols'
  | 'layerStyles'
  | 'textStyles'
  | 'swatches'
  | 'colorAssets'
  | 'foreignSymbols'
  | 'foreignLayerStyles'
  | 'foreignTextStyles'
  | 'foreignSwatches';

export type SketchTokenKind = keyof SketchTokens;

export interface SketchDiff {
  schemaVersion: typeof SKETCH_DIFF_SCHEMA;
  generator: { name: string; version: string };
  from: { label: string; sha256: string; extractVersion: string };
  to: { label: string; sha256: string; extractVersion: string };
  /** The two extractions came from different extractor versions; some changes may be the extractor's. */
  extractorMismatch: boolean;
  /** A digest was on one side: symbol changes are `contentSha256` only, without field-level detail. */
  symbolsByDigest?: true;
  identical: boolean;
  summary: {
    entities: Record<SketchEntityKind, { added: number; removed: number; renamed: number; changed: number }>;
    tokens: Record<SketchTokenScope, Record<SketchTokenKind, { added: number; removed: number }>>;
    warnings: { from: number; to: number };
  };
  entities: Record<SketchEntityKind, SketchEntityDiff>;
  tokens: Record<SketchTokenScope, Record<SketchTokenKind, SketchTokenSetDiff>>;
  /**
   * Each side's extraction warnings, plus any id the diff itself found twice
   * (it keys the repeats `<id>#<n>` rather than dropping them).
   */
  warnings: { from: SketchExtractWarning[]; to: SketchExtractWarning[] };
}

export type SketchTokenScope = 'usedByLayers' | 'defined';
