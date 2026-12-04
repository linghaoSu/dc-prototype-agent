import { crc32, deflateRawSync } from 'node:zlib';

import JSZip from 'jszip';

/**
 * Hand-built `.sketch` archives for the extractor tests: document.json,
 * meta.json and one JSON file per page, with knobs for page layout, key-order
 * shuffling, zip entry order and compression.
 */

export interface FixtureSymbol {
  symbolID: string;
  name: string;
  fill: { red: number; green: number; blue: number; swatchID?: string };
  radius?: number;
  text?: string;
  nested?: string;
  /** Instance overrides on the nested icon, by override name. */
  overrides?: Record<string, string>;
  /** Defaults to `<symbolID>-master`. */
  objectId?: string;
}

export interface FixtureStyle {
  id: string;
  name: string;
  fill?: { red: number; green: number; blue: number };
  font?: { name: string; size: number; lineHeight: number };
}

export interface FixturePage {
  id: string;
  name: string;
  symbols: FixtureSymbol[];
  /** Raw page-level layers appended after the symbols (anything Sketch can hold). */
  raw?: unknown[];
}

export interface FixtureSpec {
  symbols?: FixtureSymbol[];
  /** When set, replaces `symbols` with several pages. */
  pages?: FixturePage[];
  layerStyles?: FixtureStyle[];
  textStyles?: FixtureStyle[];
  swatches?: Array<{ id: string; name: string; red: number; green: number; blue: number; alpha?: number }>;
  /** Write zip entries in reverse order: the extraction must not depend on it. */
  reverseEntries?: boolean;
  /** Shuffle every object's key order and each page's symbol order with this seed. */
  shuffleSeed?: number;
  compression?: 'STORE' | 'DEFLATE';
}

export const PAGE_ID = 'PAGE-0001';

function color(c: { red: number; green: number; blue: number; alpha?: number; swatchID?: string }) {
  return { _class: 'color', alpha: c.alpha ?? 1, red: c.red, green: c.green, blue: c.blue, ...(c.swatchID ? { swatchID: c.swatchID } : {}) };
}

export function rawStyle(style: FixtureStyle) {
  return {
    _class: 'style',
    do_objectID: `${style.id}-value`,
    fills: style.fill ? [{ _class: 'fill', isEnabled: true, fillType: 0, color: color(style.fill) }] : [],
    borders: [],
    shadows: [{ _class: 'shadow', isEnabled: true, offsetX: 0, offsetY: 2, blurRadius: 4, spread: 0, color: color({ red: 0, green: 0, blue: 0, alpha: 0.15 }) }],
    ...(style.font
      ? {
          textStyle: {
            _class: 'textStyle',
            encodedAttributes: {
              MSAttributedStringFontAttribute: { _class: 'fontDescriptor', attributes: { name: style.font.name, size: style.font.size } },
              MSAttributedStringColorAttribute: color({ red: 0.4, green: 0.4, blue: 0.4 }),
              paragraphStyle: { _class: 'paragraphStyle', maximumLineHeight: style.font.lineHeight, minimumLineHeight: style.font.lineHeight, alignment: 0 },
            },
          },
        }
      : {}),
  };
}

export function rawSymbol(symbol: FixtureSymbol, index: number) {
  const layers: unknown[] = [
    {
      _class: 'rectangle',
      do_objectID: `${symbol.symbolID}-bg`,
      name: 'Bg',
      isVisible: true,
      frame: { _class: 'rect', x: 0, y: 0, width: 80, height: 32 },
      fixedRadius: symbol.radius ?? 4,
      points: [],
      style: { _class: 'style', fills: [{ _class: 'fill', isEnabled: true, fillType: 0, color: color(symbol.fill) }] },
    },
    {
      _class: 'text',
      do_objectID: `${symbol.symbolID}-label`,
      name: 'Label',
      isVisible: true,
      frame: { _class: 'rect', x: 12.0000001, y: 6, width: 56, height: 20 },
      attributedString: { _class: 'attributedString', string: symbol.text ?? 'OK', attributes: [] },
      style: { _class: 'style', textStyle: rawStyle({ id: 'x', name: '', font: { name: 'PingFangSC-Regular', size: 14, lineHeight: 22 } }).textStyle },
    },
  ];
  if (symbol.nested) {
    const overrides = { X_stringValue: 'hi', ...symbol.overrides };
    layers.push({
      _class: 'symbolInstance',
      do_objectID: `${symbol.symbolID}-icon`,
      name: 'Icon',
      isVisible: true,
      frame: { _class: 'rect', x: 4, y: 8, width: 16, height: 16 },
      symbolID: symbol.nested,
      overrideValues: Object.entries(overrides).map(([overrideName, value]) => ({ _class: 'overrideValue', overrideName, value })),
    });
  }
  return {
    _class: 'symbolMaster',
    do_objectID: symbol.objectId ?? `${symbol.symbolID}-master`,
    symbolID: symbol.symbolID,
    name: symbol.name,
    frame: { _class: 'rect', x: index * 100, y: 0, width: 80, height: 32 },
    allowsOverrides: true,
    overrideProperties: [{ _class: 'MSImmutableOverrideProperty', canOverride: true, overrideName: `${symbol.symbolID}-label_stringValue` }],
    groupLayout: { _class: 'MSImmutableFlexGroupLayout', flexDirection: 0, allGuttersGap: 8, justifyContent: 0, alignItems: 1 },
    leftPadding: 12,
    rightPadding: 12,
    topPadding: 0,
    bottomPadding: 0,
    layers,
  };
}

/** Deterministic PRNG (mulberry32) so a shuffled fixture is reproducible. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled<T>(list: T[], random: () => number): T[] {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** Same JSON, every object's keys in a random order (arrays keep their order). */
function shuffleKeys(value: unknown, random: () => number): unknown {
  if (Array.isArray(value)) return value.map((item) => shuffleKeys(item, random));
  if (value === null || typeof value !== 'object') return value;
  const entries = shuffled(Object.entries(value as Record<string, unknown>), random);
  return Object.fromEntries(entries.map(([key, item]) => [key, shuffleKeys(item, random)]));
}

export async function buildSketch(spec: FixtureSpec): Promise<Uint8Array> {
  const random = spec.shuffleSeed === undefined ? undefined : rng(spec.shuffleSeed);
  const pages: FixturePage[] = spec.pages ?? [{ id: PAGE_ID, name: 'Symbols', symbols: spec.symbols ?? [] }];
  const document = {
    _class: 'document',
    do_objectID: 'DOC-0001',
    assets: { _class: 'assetCollection', colorAssets: [], gradientAssets: [], images: [] },
    layerStyles: {
      _class: 'sharedStyleContainer',
      objects: (spec.layerStyles ?? []).map((s) => ({ _class: 'sharedStyle', do_objectID: s.id, name: s.name, value: rawStyle(s) })),
    },
    layerTextStyles: {
      _class: 'sharedTextStyleContainer',
      objects: (spec.textStyles ?? []).map((s) => ({ _class: 'sharedStyle', do_objectID: s.id, name: s.name, value: rawStyle(s) })),
    },
    sharedSwatches: {
      _class: 'swatchContainer',
      objects: (spec.swatches ?? []).map((s) => ({ _class: 'swatch', do_objectID: s.id, name: s.name, value: color(s) })),
    },
    foreignSymbols: [],
    foreignLayerStyles: [],
    foreignTextStyles: [],
    foreignSwatches: [],
    pages: pages.map((page) => ({ _class: 'MSJSONFileReference', _ref_class: 'MSImmutablePage', _ref: `pages/${page.id}` })),
  };
  const meta = {
    version: 196,
    compatibilityVersion: 99,
    appVersion: '2026.3.1',
    created: { app: 'com.bohemiancoding.sketch3' },
    saveHistory: ['sketch.123'],
  };
  const pageEntries: Array<[string, unknown]> = pages.map((page) => {
    const masters = page.symbols.map(rawSymbol);
    return [
      `pages/${page.id}.json`,
      { _class: 'page', do_objectID: page.id, name: page.name, layers: [...(random ? shuffled(masters, random) : masters), ...(page.raw ?? [])] },
    ];
  });
  const entries: Array<[string, unknown]> = [['document.json', document], ['meta.json', meta], ...pageEntries];
  const ordered = random ? shuffled(entries, random) : spec.reverseEntries ? [...entries].reverse() : entries;
  const zip = new JSZip();
  for (const [name, content] of ordered) zip.file(name, JSON.stringify(random ? shuffleKeys(content, random) : content));
  return zip.generateAsync({ type: 'uint8array', compression: spec.compression ?? 'DEFLATE' });
}

export const BASE: FixtureSpec = {
  symbols: [
    { symbolID: 'SYM-BUTTON', name: 'Button / Primary', fill: { red: 0.13, green: 0.42, blue: 0.86, swatchID: 'SW-BLUE' }, nested: 'SYM-ICON' },
    { symbolID: 'SYM-ICON', name: 'Icon / add', fill: { red: 0, green: 0, blue: 0 } },
  ],
  layerStyles: [{ id: 'LS-PRIMARY', name: 'PrimaryBlue', fill: { red: 0.13, green: 0.42, blue: 0.86 } }],
  textStyles: [{ id: 'TS-BODY', name: 'Body / 14', font: { name: 'PingFangSC-Regular', size: 14, lineHeight: 22 } }],
  swatches: [{ id: 'SW-BLUE', name: 'Blue 06', red: 0.13, green: 0.42, blue: 0.86 }],
};

// ---------------------------------------------------------------------------
// A raw zip writer, for archives JSZip will not produce (lying headers, bad CRCs).

export interface RawZipEntry {
  name: string;
  data: Buffer;
  method?: 0 | 8;
  /** Declared uncompressed size, when it should differ from the truth. */
  declaredSize?: number;
  /** Declared CRC-32, when it should differ from the truth. */
  declaredCrc?: number;
}

export function rawZip(entries: RawZipEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const method = entry.method ?? 0;
    const payload = method === 8 ? deflateRawSync(entry.data) : entry.data;
    const name = Buffer.from(entry.name, 'utf8');
    const crc = entry.declaredCrc ?? crc32(entry.data);
    const size = entry.declaredSize ?? entry.data.byteLength;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc >>> 0, 14);
    local.writeUInt32LE(payload.byteLength, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(name.byteLength, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc >>> 0, 16);
    central.writeUInt32LE(payload.byteLength, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(name.byteLength, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, payload);
    centrals.push(central, name);
    offset += local.byteLength + name.byteLength + payload.byteLength;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length & 0xffff, 8);
  eocd.writeUInt16LE(entries.length & 0xffff, 10);
  eocd.writeUInt32LE(cd.byteLength, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}
