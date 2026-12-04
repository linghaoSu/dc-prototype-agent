import { createHash } from 'node:crypto';

import { stableStringify } from './stable-json.js';
import { bufferSource, fileSource, hashSource, readCentralDirectory, readEntry, ZipFormatError, type ZipEntry, type ZipSource } from './zip.js';

import {
  SKETCH_EXTRACT_GENERATOR,
  SKETCH_EXTRACT_SCHEMA,
  SKETCH_EXTRACT_VERSION,
  type HexColor,
  type SketchBorder,
  type SketchColorAssetEntry,
  type SketchColorRef,
  type SketchExtract,
  type SketchExtractWarning,
  type SketchFill,
  type SketchForeignEntry,
  type SketchFrame,
  type SketchGradient,
  type SketchLayerNode,
  type SketchLayout,
  type SketchOverrideValue,
  type SketchPadding,
  type SketchPageEntry,
  type SketchShadow,
  type SketchSharedStyleEntry,
  type SketchStyle,
  type SketchSwatchEntry,
  type SketchSymbolEntry,
  type SketchTextStyle,
  type SketchTokenCount,
  type SketchTokens,
  type SketchTypographyToken,
} from './types.js';

type Json = Record<string, unknown>;

/** A `.sketch` archive that cannot be read: not a zip, a missing entry, or JSON that does not parse. */
export class SketchExtractError extends Error {
  readonly code: 'not-a-zip' | 'missing-entry' | 'invalid-json' | 'invalid-document' | 'invalid-label' | 'file-changed';

  constructor(code: SketchExtractError['code'], message: string) {
    super(message);
    this.name = 'SketchExtractError';
    this.code = code;
  }
}

export interface SketchExtractOptions {
  /**
   * Caller-chosen name for this version of the file (e.g. `dce6-20261112`),
   * recorded as `file.label`. Never a path: separators are rejected.
   */
  label: string;
  /** Drop symbol masters whose name starts with any of these (e.g. `Icon/`). */
  excludeSymbolPrefixes?: string[];
}

// ---------------------------------------------------------------------------
// Primitive readers

function asObject(value: unknown): Json | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : undefined;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** Round to `places` decimals; Sketch stores 4.19999980926514 for 4.2. */
export function round(value: number, places: number = 2): number {
  const factor = 10 ** places;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function byId<T extends { id: string }>(a: T, b: T): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Colours, gradients, styles

function channel(value: unknown): string {
  const n = Math.max(0, Math.min(1, asNumber(value) ?? 0));
  return Math.round(n * 255)
    .toString(16)
    .padStart(2, '0');
}

export function colorToHex(value: unknown): HexColor | undefined {
  const color = asObject(value);
  if (!color || asNumber(color.red) === undefined) return undefined;
  const alpha = asNumber(color.alpha) ?? 1;
  const base = `#${channel(color.red)}${channel(color.green)}${channel(color.blue)}`;
  return alpha >= 1 ? base : `${base}${channel(alpha)}`;
}

function colorRef(value: unknown): SketchColorRef | undefined {
  const color = colorToHex(value);
  if (!color) return undefined;
  const swatchId = asString(asObject(value)?.swatchID);
  return swatchId ? { color, swatchId } : { color };
}

const GRADIENT_TYPES = ['linear', 'radial', 'angular'];

function gradientOf(value: unknown): SketchGradient | undefined {
  const gradient = asObject(value);
  if (!gradient) return undefined;
  const stops = asArray(gradient.stops)
    .map((stop) => {
      const record = asObject(stop);
      const ref = colorRef(record?.color);
      return ref ? { position: round(asNumber(record?.position) ?? 0, 3), ...ref } : undefined;
    })
    .filter((stop): stop is NonNullable<typeof stop> => stop !== undefined);
  return { type: GRADIENT_TYPES[asNumber(gradient.gradientType) ?? 0] ?? 'linear', stops };
}

function imageRef(value: unknown): string | undefined {
  return asString(asObject(value)?._ref);
}

function contextOpacity(value: unknown): number | undefined {
  const opacity = asNumber(asObject(value)?.opacity);
  return opacity === undefined || opacity >= 1 ? undefined : round(opacity, 3);
}

function fillOf(value: unknown): SketchFill | undefined {
  const fill = asObject(value);
  if (!fill || fill.isEnabled === false) return undefined;
  const opacity = contextOpacity(fill.contextSettings);
  const fillType = asNumber(fill.fillType) ?? 0;
  if (fillType === 1) {
    const gradient = gradientOf(fill.gradient);
    return gradient ? { gradient, ...(opacity === undefined ? {} : { opacity }) } : undefined;
  }
  if (fillType === 4) {
    const image = imageRef(fill.image);
    return image ? { image, ...(opacity === undefined ? {} : { opacity }) } : undefined;
  }
  const ref = colorRef(fill.color);
  return ref ? { ...ref, ...(opacity === undefined ? {} : { opacity }) } : undefined;
}

const BORDER_POSITIONS: SketchBorder['position'][] = ['center', 'inside', 'outside'];

function bordersOf(style: Json): SketchBorder[] {
  const dash = asArray(asObject(style.borderOptions)?.dashPattern)
    .map(asNumber)
    .filter((n): n is number => n !== undefined)
    .map((n) => round(n));
  return asArray(style.borders).flatMap((value): SketchBorder[] => {
    const border = asObject(value);
    if (!border || border.isEnabled === false) return [];
    const base = {
      thickness: round(asNumber(border.thickness) ?? 1),
      position: BORDER_POSITIONS[asNumber(border.position) ?? 0] ?? 'center',
      ...(dash.length > 0 ? { dash } : {}),
    };
    if ((asNumber(border.fillType) ?? 0) === 1) {
      const gradient = gradientOf(border.gradient);
      return gradient ? [{ ...base, gradient }] : [];
    }
    const ref = colorRef(border.color);
    return ref ? [{ ...base, ...ref }] : [];
  });
}

function shadowsOf(list: unknown): SketchShadow[] {
  return asArray(list).flatMap((value): SketchShadow[] => {
    const shadow = asObject(value);
    if (!shadow || shadow.isEnabled === false) return [];
    const ref = colorRef(shadow.color);
    if (!ref) return [];
    return [
      {
        x: round(asNumber(shadow.offsetX) ?? 0),
        y: round(asNumber(shadow.offsetY) ?? 0),
        blur: round(asNumber(shadow.blurRadius) ?? 0),
        spread: round(asNumber(shadow.spread) ?? 0),
        ...ref,
      },
    ];
  });
}

const TEXT_ALIGN: NonNullable<SketchTextStyle['align']>[] = ['left', 'right', 'center', 'justified', 'natural'];

/** Text attributes as found in `textStyle.encodedAttributes` and in `attributedString.attributes[].attributes`. */
export function textStyleOf(value: unknown): SketchTextStyle | undefined {
  const attrs = asObject(value);
  if (!attrs) return undefined;
  const font = asObject(asObject(attrs.MSAttributedStringFontAttribute)?.attributes);
  const paragraph = asObject(attrs.paragraphStyle);
  const color = colorRef(attrs.MSAttributedStringColorAttribute);
  const text: SketchTextStyle = {};
  const name = asString(font?.name);
  if (name) text.font = name;
  const size = asNumber(font?.size);
  if (size !== undefined) text.size = round(size);
  const lineHeight = asNumber(paragraph?.maximumLineHeight) ?? asNumber(paragraph?.minimumLineHeight);
  if (lineHeight !== undefined && lineHeight > 0) text.lineHeight = round(lineHeight);
  const kerning = asNumber(attrs.kerning);
  if (kerning !== undefined && kerning !== 0) text.letterSpacing = round(kerning);
  if (color) Object.assign(text, color);
  const alignment = asNumber(paragraph?.alignment);
  if (alignment !== undefined) text.align = TEXT_ALIGN[alignment] ?? 'natural';
  if ((asNumber(attrs.underlineStyle) ?? 0) !== 0) text.underline = true;
  if ((asNumber(attrs.strikethroughStyle) ?? 0) !== 0) text.strikethrough = true;
  return Object.keys(text).length > 0 ? text : undefined;
}

function collapseRadii(values: number[]): number[] | undefined {
  const radii = values.map((n) => round(n));
  if (radii.every((n) => n === 0)) return undefined;
  return radii.every((n) => n === radii[0]) ? [radii[0]!] : radii;
}

export function normalizeStyle(value: unknown): SketchStyle | undefined {
  const style = asObject(value);
  if (!style) return undefined;
  const out: SketchStyle = {};
  const fills = asArray(style.fills)
    .map(fillOf)
    .filter((fill): fill is SketchFill => fill !== undefined);
  if (fills.length > 0) out.fills = fills;
  const borders = bordersOf(style);
  if (borders.length > 0) out.borders = borders;
  const shadows = shadowsOf(style.shadows);
  if (shadows.length > 0) out.shadows = shadows;
  const innerShadows = shadowsOf(style.innerShadows);
  if (innerShadows.length > 0) out.innerShadows = innerShadows;
  const opacity = contextOpacity(style.contextSettings);
  if (opacity !== undefined) out.opacity = opacity;
  const blur = asObject(style.blur) ?? asObject(asArray(style.blurs)[0]);
  if (blur && blur.isEnabled === true) out.blur = round(asNumber(blur.radius) ?? 0);
  const radii = asArray(asObject(style.corners)?.radii)
    .map(asNumber)
    .filter((n): n is number => n !== undefined);
  const radius = collapseRadii(radii);
  if (radius) out.radius = radius;
  const text = textStyleOf(asObject(style.textStyle)?.encodedAttributes);
  if (text) out.text = text;
  return Object.keys(out).length > 0 ? out : undefined;
}

// ---------------------------------------------------------------------------
// Layers

function frameOf(value: unknown, withOrigin: boolean): SketchFrame {
  const frame = asObject(value);
  const out: SketchFrame = { w: round(asNumber(frame?.width) ?? 0), h: round(asNumber(frame?.height) ?? 0) };
  if (withOrigin) {
    out.x = round(asNumber(frame?.x) ?? 0);
    out.y = round(asNumber(frame?.y) ?? 0);
  }
  return out;
}

function layoutOf(layer: Json): SketchLayout | undefined {
  const layout = asObject(layer.groupLayout);
  if (asString(layout?._class) !== 'MSImmutableFlexGroupLayout' || !layout) return undefined;
  const out: SketchLayout = { direction: (asNumber(layout.flexDirection) ?? 0) === 1 ? 'vertical' : 'horizontal' };
  const gap = asNumber(layout.allGuttersGap);
  if (gap) out.gap = round(gap);
  const crossGap = asNumber(layout.crossAxisGutterGap);
  if (crossGap) out.crossGap = round(crossGap);
  const justify = asNumber(layout.justifyContent);
  if (justify !== undefined) out.justify = justify;
  const align = asNumber(layout.alignItems);
  if (align !== undefined) out.align = align;
  if (layout.wrappingEnabled === true) out.wrap = true;
  return out;
}

function paddingOf(layer: Json): SketchPadding | undefined {
  const padding = {
    top: round(asNumber(layer.topPadding) ?? 0),
    right: round(asNumber(layer.rightPadding) ?? 0),
    bottom: round(asNumber(layer.bottomPadding) ?? 0),
    left: round(asNumber(layer.leftPadding) ?? 0),
  };
  return padding.top || padding.right || padding.bottom || padding.left ? padding : undefined;
}

function layerRadius(layer: Json): number[] | undefined {
  const points = asArray(layer.points);
  if (points.length > 0) {
    return collapseRadii(
      points.map((point) => asNumber(asObject(point)?.cornerRadius) ?? 0),
    );
  }
  const fixed = asNumber(layer.fixedRadius);
  return fixed ? collapseRadii([fixed]) : undefined;
}

function overrideValueString(value: unknown): string {
  if (typeof value === 'string') return value;
  const ref = imageRef(value);
  if (ref) return ref;
  const color = colorToHex(value);
  if (color) return color;
  if (value === null || value === undefined) return '';
  // Sketch writes font-descriptor overrides with an unstable key order.
  return typeof value === 'object' ? stableStringify(value, 0).trimEnd() : String(value);
}

function overridesOf(layer: Json): SketchOverrideValue[] | undefined {
  const overrides = asArray(layer.overrideValues)
    .map((value) => {
      const record = asObject(value);
      const name = asString(record?.overrideName);
      return name ? { name, value: overrideValueString(record?.value) } : undefined;
    })
    .filter((value): value is SketchOverrideValue => value !== undefined)
    .sort((a, b) => compareStrings(a.name, b.name));
  return overrides.length > 0 ? overrides : undefined;
}

function layerNode(value: unknown): SketchLayerNode | undefined {
  const layer = asObject(value);
  if (!layer) return undefined;
  const node: SketchLayerNode = {
    id: asString(layer.do_objectID) ?? '',
    class: asString(layer._class) ?? 'unknown',
    name: asString(layer.name) ?? '',
    frame: frameOf(layer.frame, true),
  };
  if (layer.isVisible === false) node.hidden = true;
  const style = normalizeStyle(layer.style);
  if (style) node.style = style;
  const sharedStyleId = asString(layer.sharedStyleID);
  if (sharedStyleId) node.sharedStyleId = sharedStyleId;
  const text = asString(asObject(layer.attributedString)?.string);
  if (text !== undefined) node.text = text;
  if (node.class === 'symbolInstance') {
    const symbolId = asString(layer.symbolID);
    if (symbolId) node.symbolId = symbolId;
    const overrides = overridesOf(layer);
    if (overrides) node.overrides = overrides;
  }
  const image = imageRef(layer.image);
  if (image) node.image = image;
  if (!style?.radius) {
    const radius = layerRadius(layer);
    if (radius) node.radius = radius;
  }
  const layout = layoutOf(layer);
  if (layout) node.layout = layout;
  const padding = paddingOf(layer);
  if (padding) node.padding = padding;
  // A shape group's / path's vector geometry is not part of the summary.
  if (node.class !== 'shapeGroup' && Array.isArray(layer.layers) && layer.layers.length > 0) {
    node.children = layer.layers.map(layerNode).filter((child): child is SketchLayerNode => child !== undefined);
  }
  return node;
}

function collectSymbolIds(nodes: SketchLayerNode[] | undefined, into: Set<string>): void {
  for (const node of nodes ?? []) {
    if (node.symbolId) into.add(node.symbolId);
    collectSymbolIds(node.children, into);
  }
}

function symbolEntry(master: Json, pageId: string): SketchSymbolEntry {
  const layers = asArray(master.layers)
    .map(layerNode)
    .filter((node): node is SketchLayerNode => node !== undefined);
  const childIds = new Set<string>();
  collectSymbolIds(layers, childIds);
  const entry: SketchSymbolEntry = {
    id: asString(master.symbolID) ?? asString(master.do_objectID) ?? '',
    objectId: asString(master.do_objectID) ?? '',
    name: asString(master.name) ?? '',
    page: pageId,
    frame: frameOf(master.frame, false),
    allowsOverrides: master.allowsOverrides !== false,
    overrideProperties: asArray(master.overrideProperties)
      .map((value) => {
        const record = asObject(value);
        const name = asString(record?.overrideName);
        return name ? { name, canOverride: record?.canOverride !== false } : undefined;
      })
      .filter((value): value is NonNullable<typeof value> => value !== undefined)
      .sort((a, b) => compareStrings(a.name, b.name)),
    childSymbolIds: [...childIds].sort(compareStrings),
    layers,
  };
  const style = normalizeStyle(master.style);
  if (style) entry.style = style;
  const layout = layoutOf(master);
  if (layout) entry.layout = layout;
  const padding = paddingOf(master);
  if (padding) entry.padding = padding;
  const variants = asArray(master.variantProperties)
    .map((value) => {
      const record = asObject(value);
      const name = asString(record?.name) ?? asString(record?.propertyName);
      return name ? { name, value: overrideValueString(record?.value) } : undefined;
    })
    .filter((value): value is NonNullable<typeof value> => value !== undefined)
    .sort((a, b) => compareStrings(a.name, b.name));
  if (variants.length > 0) entry.variantProperties = variants;
  return entry;
}

// ---------------------------------------------------------------------------
// Token usage

class TokenCollector {
  private readonly colors = new Map<string, number>();
  private readonly fonts = new Map<string, number>();
  private readonly typography = new Map<string, { value: SketchTypographyToken; count: number }>();
  private readonly radii = new Map<number, number>();
  private readonly spacing = new Map<number, number>();
  private readonly shadows = new Map<string, number>();
  private readonly images = new Map<string, number>();

  private static bump<K>(map: Map<K, number>, key: K): void {
    map.set(key, (map.get(key) ?? 0) + 1);
  }

  color(value: HexColor | undefined): void {
    if (value) TokenCollector.bump(this.colors, value);
  }

  text(text: SketchTextStyle | undefined): void {
    if (!text) return;
    this.color(text.color);
    if (text.font) TokenCollector.bump(this.fonts, text.font);
    if (text.font && text.size !== undefined) {
      const token: SketchTypographyToken = { font: text.font, size: text.size };
      if (text.lineHeight !== undefined) token.lineHeight = text.lineHeight;
      if (text.letterSpacing !== undefined) token.letterSpacing = text.letterSpacing;
      const key = `${token.font}/${token.size}/${token.lineHeight ?? '-'}/${token.letterSpacing ?? 0}`;
      const existing = this.typography.get(key);
      if (existing) existing.count += 1;
      else this.typography.set(key, { value: token, count: 1 });
    }
  }

  radius(values: number[] | undefined): void {
    for (const value of values ?? []) if (value > 0) TokenCollector.bump(this.radii, value);
  }

  space(value: number | undefined): void {
    if (value !== undefined && value > 0) TokenCollector.bump(this.spacing, value);
  }

  image(value: string | undefined): void {
    if (value) TokenCollector.bump(this.images, value);
  }

  private gradient(gradient: SketchGradient | undefined): void {
    for (const stop of gradient?.stops ?? []) this.color(stop.color);
  }

  style(style: SketchStyle | undefined): void {
    if (!style) return;
    for (const fill of style.fills ?? []) {
      this.color(fill.color);
      this.gradient(fill.gradient);
      this.image(fill.image);
    }
    for (const border of style.borders ?? []) {
      this.color(border.color);
      this.gradient(border.gradient);
    }
    for (const [list, inset] of [
      [style.shadows, false],
      [style.innerShadows, true],
    ] as const) {
      for (const shadow of list ?? []) {
        this.color(shadow.color);
        TokenCollector.bump(
          this.shadows,
          `${inset ? 'inset ' : ''}${shadow.x} ${shadow.y} ${shadow.blur} ${shadow.spread} ${shadow.color}`,
        );
      }
    }
    this.radius(style.radius);
    this.text(style.text);
  }

  /** Walk one raw Sketch layer and everything under it. */
  layer(value: unknown): void {
    const layer = asObject(value);
    if (!layer) return;
    this.style(normalizeStyle(layer.style));
    for (const run of asArray(asObject(layer.attributedString)?.attributes)) {
      const text = textStyleOf(asObject(run)?.attributes);
      if (text) this.text(text);
    }
    if (!asObject(asObject(layer.style)?.corners)) this.radius(layerRadius(layer));
    this.image(imageRef(layer.image));
    const layout = layoutOf(layer);
    this.space(layout?.gap);
    this.space(layout?.crossGap);
    const padding = paddingOf(layer);
    if (padding) for (const side of [padding.top, padding.right, padding.bottom, padding.left]) this.space(side);
    for (const child of asArray(layer.layers)) this.layer(child);
  }

  result(): SketchTokens {
    const counted = <K extends string | number>(map: Map<K, number>): Array<SketchTokenCount<K>> =>
      [...map.entries()]
        .map(([value, count]) => ({ value, count }))
        .sort((a, b) =>
          typeof a.value === 'number' && typeof b.value === 'number'
            ? a.value - b.value
            : compareStrings(String(a.value), String(b.value)),
        );
    return {
      colors: counted(this.colors),
      fonts: counted(this.fonts),
      typography: [...this.typography.entries()]
        .map(([key, { value, count }]) => ({ key, value, count }))
        .sort((a, b) => compareStrings(a.key, b.key)),
      radii: counted(this.radii),
      spacing: counted(this.spacing),
      shadows: counted(this.shadows),
      images: counted(this.images),
    };
  }
}

// ---------------------------------------------------------------------------
// Document-level collections

function sharedStyles(container: unknown, tokens: TokenCollector): SketchSharedStyleEntry[] {
  return asArray(asObject(container)?.objects)
    .map((value) => {
      const record = asObject(value);
      if (!record) return undefined;
      // An id-less entry is kept with id '' and keyed by ensureUniqueIds, never dropped.
      const id = asString(record.do_objectID) ?? '';
      const style = normalizeStyle(record.value) ?? {};
      tokens.style(style);
      return { id, name: asString(record.name) ?? '', style };
    })
    .filter((value): value is SketchSharedStyleEntry => value !== undefined)
    .sort(byId);
}

function swatches(container: unknown, tokens: TokenCollector): SketchSwatchEntry[] {
  return asArray(asObject(container)?.objects)
    .map((value) => {
      const record = asObject(value);
      const id = asString(record?.do_objectID) ?? '';
      const color = colorToHex(record?.value);
      if (!record || !color) return undefined;
      tokens.color(color);
      return { id, name: asString(record?.name) ?? '', color };
    })
    .filter((value): value is SketchSwatchEntry => value !== undefined)
    .sort(byId);
}

function colorAssets(assets: Json | undefined, tokens: TokenCollector): SketchColorAssetEntry[] {
  const solid = asArray(assets?.colorAssets).map((value) => {
    const record = asObject(value);
    if (!record) return undefined;
    const color = colorToHex(record.color);
    return { id: asString(record.do_objectID) ?? '', name: asString(record.name) ?? '', ...(color ? { color } : {}) };
  });
  const gradients = asArray(assets?.gradientAssets).map((value) => {
    const record = asObject(value);
    if (!record) return undefined;
    const gradient = gradientOf(record.gradient);
    return { id: asString(record.do_objectID) ?? '', name: asString(record.name) ?? '', ...(gradient ? { gradient } : {}) };
  });
  const entries = [...solid, ...gradients].filter((value): value is SketchColorAssetEntry => value !== undefined);
  for (const entry of entries) {
    if (entry.color) tokens.color(entry.color);
    for (const stop of entry.gradient?.stops ?? []) tokens.color(stop.color);
  }
  return entries.sort(byId);
}

function foreign(list: unknown, localKey: string, remoteIdOf: (record: Json) => string | undefined): SketchForeignEntry[] {
  return asArray(list)
    .map((value) => {
      const record = asObject(value);
      if (!record) return undefined;
      const local = asObject(record[localKey]);
      const id = (localKey === 'symbolMaster' ? asString(local?.symbolID) : undefined) ?? asString(local?.do_objectID) ?? '';
      return {
        id,
        remoteId: remoteIdOf(record) ?? '',
        name: asString(local?.name) ?? '',
        library: asString(record.sourceLibraryName) ?? '',
      };
    })
    .filter((value): value is SketchForeignEntry => value !== undefined)
    .sort(byId);
}

// ---------------------------------------------------------------------------
// Archive

interface Archive {
  source: ZipSource;
  entries: Map<string, ZipEntry>;
}

async function readJsonEntry(archive: Archive, name: string): Promise<Json> {
  const entry = archive.entries.get(name);
  if (!entry) throw new SketchExtractError('missing-entry', `Sketch archive has no ${name}`);
  let text: string;
  try {
    // The inflated buffer is not kept: only the string lives until JSON.parse.
    text = (await readEntry(archive.source, entry)).toString('utf8');
  } catch (error) {
    if (error instanceof ZipFormatError) throw new SketchExtractError('not-a-zip', error.message);
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new SketchExtractError('invalid-json', `${name} is not valid JSON: ${(error as Error).message}`);
  }
  const record = asObject(parsed);
  if (!record) throw new SketchExtractError('invalid-json', `${name} is not a JSON object`);
  return record;
}

function countLayers(value: unknown, counts: { layers: number; artboards: number; masters: number }): void {
  for (const child of asArray(asObject(value)?.layers)) {
    const layer = asObject(child);
    if (!layer) continue;
    counts.layers += 1;
    const cls = asString(layer._class);
    if (cls === 'artboard') counts.artboards += 1;
    if (cls === 'symbolMaster') counts.masters += 1;
    countLayers(layer, counts);
  }
}

function findSymbolMasters(value: unknown, into: Json[]): void {
  for (const child of asArray(asObject(value)?.layers)) {
    const layer = asObject(child);
    if (!layer) continue;
    // Masters sit at page level or inside a group/artboard; never inside another master.
    if (asString(layer._class) === 'symbolMaster') into.push(layer);
    else findSymbolMasters(layer, into);
  }
}

/** `Icon / 00_Action / add` and `Icon/00_Action/add` name the same family. */
function symbolPath(name: string): string {
  return name.replace(/\s*\/\s*/gu, '/').trim();
}

/**
 * A prefix names a family on `/` boundaries: `Icon` and `Icon/` both match
 * `Icon / add` and `Icon` itself, never `Iconography / …`.
 */
export function matchesSymbolFamily(name: string, prefix: string): boolean {
  const family = symbolPath(prefix).replace(/\/+$/u, '');
  if (family === '') return false;
  const path = symbolPath(name);
  return path === family || path.startsWith(`${family}/`);
}

/**
 * Give every entity a unique key so the diff never loses one: a repeated id
 * becomes `<id>@<secondary>` (or `<id>#<n>` without a secondary), an empty id
 * `@<secondary>` / `#<n>`, each recorded as a warning.
 */
function ensureUniqueIds<T extends { id: string }>(
  entities: T[],
  kind: string,
  warnings: SketchExtractWarning[],
  secondary?: (entity: T) => string,
): T[] {
  const groups = new Map<string, T[]>();
  for (const entity of entities) {
    const group = groups.get(entity.id);
    if (group) group.push(entity);
    else groups.set(entity.id, [entity]);
  }
  const taken = new Set(groups.keys());
  for (const [id, group] of groups) {
    if (id !== '' && group.length === 1) continue;
    const keys: string[] = [];
    group.forEach((entity, index) => {
      const second = secondary?.(entity);
      let key = second ? `${id}@${second}` : `${id}#${index + 1}`;
      for (let n = 2; taken.has(key); n += 1) key = `${id}#${index + 1}.${n}`;
      taken.add(key);
      entity.id = key;
      keys.push(key);
    });
    warnings.push({ code: id === '' ? 'empty-id' : 'duplicate-id', kind, id, keys });
  }
  return entities;
}

function layerIdWarnings(symbol: SketchSymbolEntry, warnings: SketchExtractWarning[]): void {
  const seen = new Map<string, number>();
  const walk = (nodes: SketchLayerNode[] | undefined): void => {
    for (const node of nodes ?? []) {
      seen.set(node.id, (seen.get(node.id) ?? 0) + 1);
      walk(node.children);
    }
  };
  walk(symbol.layers);
  for (const [id, count] of [...seen.entries()].sort((a, b) => compareStrings(a[0], b[0]))) {
    if (id === '') warnings.push({ code: 'empty-layer-id', kind: 'symbols', id, symbolId: symbol.id });
    else if (count > 1) warnings.push({ code: 'duplicate-layer-id', kind: 'symbols', id, symbolId: symbol.id });
  }
}

/** A label names a file version; it must not smuggle in a path. */
export function assertSketchLabel(label: string): void {
  if (label.trim() === '' || /[\\/]/u.test(label) || label === '.' || label === '..') {
    throw new SketchExtractError('invalid-label', `label must be a plain name without path separators: ${JSON.stringify(label)}`);
  }
}

/** Extract an in-memory `.sketch` archive (tests, small files). */
export async function extractSketch(bytes: Uint8Array, options: SketchExtractOptions): Promise<SketchExtract> {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return extractFromSource(bufferSource(bytes), sha256, options);
}

/**
 * Extract a `.sketch` file by path without loading it: the hash is streamed
 * and zip entries are read one at a time. The path is never recorded.
 */
export async function extractSketchFile(filePath: string, options: SketchExtractOptions): Promise<SketchExtract> {
  assertSketchLabel(options.label);
  const source = await fileSource(filePath);
  try {
    // Hash and extract through one handle, and refuse a file that changed meanwhile
    // (shared storage), so the recorded sha256 always describes what was extracted.
    const before = await source.fingerprint();
    const hash = createHash('sha256');
    await hashSource(source, (chunk) => hash.update(chunk));
    const extract = await extractArchive(source, hash.digest('hex'), options);
    const after = await source.fingerprint();
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.size !== source.size) {
      throw new SketchExtractError('file-changed', 'the Sketch file changed while it was being read; run extract again');
    }
    return extract;
  } catch (error) {
    if (error instanceof ZipFormatError) throw new SketchExtractError('not-a-zip', error.message);
    throw error;
  } finally {
    await source.close();
  }
}

async function extractFromSource(source: ZipSource, sha256: string, options: SketchExtractOptions): Promise<SketchExtract> {
  try {
    return await extractArchive(source, sha256, options);
  } finally {
    await source.close();
  }
}

async function extractArchive(source: ZipSource, sha256: string, options: SketchExtractOptions): Promise<SketchExtract> {
  assertSketchLabel(options.label);
  let archive: Archive;
  try {
    archive = { source, entries: await readCentralDirectory(source) };
  } catch (error) {
    if (error instanceof ZipFormatError) throw new SketchExtractError('not-a-zip', `not a Sketch archive (zip): ${error.message}`);
    throw error;
  }
  const document = await readJsonEntry(archive, 'document.json');
  const meta = archive.entries.has('meta.json') ? await readJsonEntry(archive, 'meta.json') : {};
  const pageRefs = asArray(document.pages)
    .map((ref) => asString(asObject(ref)?._ref))
    .filter((ref): ref is string => ref !== undefined);
  if (!Array.isArray(document.pages)) {
    throw new SketchExtractError('invalid-document', 'document.json has no pages[]');
  }

  const excludePrefixes = [...new Set(options.excludeSymbolPrefixes ?? [])].sort(compareStrings);
  const used = new TokenCollector();
  const defined = new TokenCollector();
  const warnings: SketchExtractWarning[] = [];
  const pages: SketchPageEntry[] = [];
  const symbols: SketchSymbolEntry[] = [];
  let excludedSymbolCount = 0;

  for (const [index, ref] of pageRefs.entries()) {
    const entryName = ref.endsWith('.json') ? ref : `${ref}.json`;
    const page = await readJsonEntry(archive, entryName);
    const id = asString(page.do_objectID) ?? entryName;
    const counts = { layers: 0, artboards: 0, masters: 0 };
    countLayers(page, counts);
    pages.push({
      id,
      name: asString(page.name) ?? '',
      index,
      layerCount: counts.layers,
      artboardCount: counts.artboards,
      symbolMasterCount: counts.masters,
    });
    for (const layer of asArray(page.layers)) used.layer(layer);
    const masters: Json[] = [];
    findSymbolMasters(page, masters);
    for (const master of masters) {
      const name = asString(master.name) ?? '';
      if (excludePrefixes.some((prefix) => matchesSymbolFamily(name, prefix))) {
        excludedSymbolCount += 1;
        continue;
      }
      const symbol = symbolEntry(master, id);
      layerIdWarnings(symbol, warnings);
      symbols.push(symbol);
    }
  }

  const assets = asObject(document.assets);
  const sketchVersion = asNumber(meta.version);
  const compatibilityVersion = asNumber(meta.compatibilityVersion);
  const appVersion = asString(meta.appVersion);
  const extract: SketchExtract = {
    schemaVersion: SKETCH_EXTRACT_SCHEMA,
    generator: { name: SKETCH_EXTRACT_GENERATOR, version: SKETCH_EXTRACT_VERSION },
    file: {
      label: options.label,
      sha256,
      sizeBytes: source.size,
      documentId: asString(document.do_objectID) ?? '',
      ...(sketchVersion === undefined ? {} : { sketchVersion }),
      ...(compatibilityVersion === undefined ? {} : { compatibilityVersion }),
      ...(appVersion === undefined ? {} : { appVersion }),
    },
    filters: { excludeSymbolPrefixes: excludePrefixes, excludedSymbolCount },
    pages: ensureUniqueIds(pages, 'pages', warnings).sort(byId),
    symbols: ensureUniqueIds(symbols, 'symbols', warnings, (s) => s.objectId).sort(byId),
    layerStyles: ensureUniqueIds(sharedStyles(document.layerStyles, defined), 'layerStyles', warnings).sort(byId),
    textStyles: ensureUniqueIds(sharedStyles(document.layerTextStyles, defined), 'textStyles', warnings).sort(byId),
    swatches: ensureUniqueIds(swatches(document.sharedSwatches, defined), 'swatches', warnings).sort(byId),
    colorAssets: ensureUniqueIds(colorAssets(assets, defined), 'colorAssets', warnings).sort(byId),
    foreign: {
      symbols: ensureUniqueIds(
        foreign(document.foreignSymbols, 'symbolMaster', (r) => asString(asObject(r.originalMaster)?.symbolID)),
        'foreignSymbols',
        warnings,
      ).sort(byId),
      layerStyles: ensureUniqueIds(
        foreign(document.foreignLayerStyles, 'localSharedStyle', (r) => asString(r.remoteStyleID)),
        'foreignLayerStyles',
        warnings,
      ).sort(byId),
      textStyles: ensureUniqueIds(
        foreign(document.foreignTextStyles, 'localSharedStyle', (r) => asString(r.remoteStyleID)),
        'foreignTextStyles',
        warnings,
      ).sort(byId),
      swatches: ensureUniqueIds(
        foreign(document.foreignSwatches, 'localSwatch', (r) => asString(r.remoteSwatchID)),
        'foreignSwatches',
        warnings,
      ).sort(byId),
    },
    tokens: { usedByLayers: used.result(), defined: defined.result() },
    warnings: warnings.sort((a, b) =>
      compareStrings(`${a.kind}\u0000${a.code}\u0000${a.symbolId ?? ''}\u0000${a.id}`, `${b.kind}\u0000${b.code}\u0000${b.symbolId ?? ''}\u0000${b.id}`),
    ),
  };
  return extract;
}
