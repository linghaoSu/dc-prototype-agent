import type { SceneNode } from '@open-pencil/scene-graph';
import type * as HarfBuzz from 'harfbuzzjs';

type Glyphs = NonNullable<SceneNode['derivedTextGlyphs']>;
type Engine = typeof HarfBuzz;
type FontData = (family: 'Nunito' | 'Noto Sans SC', style: string) => ArrayBuffer | null;

// FIG already holds the authored contours. Keep the text live as soon as
// its content or typography changes. Match the SVG projection in Design Loom.
export function usesSketchGlyphs(n: SceneNode): boolean {
  if (!n.derivedTextGlyphs?.length) return false;
  const hint = n.pluginData.find((p) => p.pluginId === 'design-loom' && p.key === 'sketch-glyphs');
  if (!hint) return false;
  try {
    const signatures: unknown = JSON.parse(hint.value);
    const key = JSON.stringify([
      n.text,
      n.fontFamily,
      n.fontWeight,
      n.fontSize,
      n.width,
      n.height,
      n.fontStyle,
      n.italic,
      n.letterSpacing?.unit,
      n.letterSpacing?.value,
      n.textAlignHorizontal,
      n.textAlignVertical,
      n.lineHeight?.unit,
      n.lineHeight?.value,
      n.leadingTrim,
      n.textCase,
      n.styleRuns.map(({ start, length, style }) => [
        start,
        length,
        style.fontFamily,
        style.fontWeight,
        style.fontSize,
        style.italic ?? n.italic,
        style.letterSpacing?.unit,
        style.letterSpacing?.value,
      ]),
    ]);
    return Array.isArray(signatures) && signatures.some((s) => JSON.stringify(s) === key);
  } catch {
    return false;
  }
}

// CanvasKit and SVG both accept the FIG glyph record. Only shape changed,
// single-line DCE controls here. The editor retains ownership of the text,
// selection, wrapping, decoration, multi-style runs and caret.
const styles = new Map([
  [400, 'Regular'],
  [500, 'Medium'],
  [600, 'SemiBold'],
  [700, 'Bold'],
]);
const verbs = new Map([
  ['Z', 0],
  ['M', 1],
  ['L', 2],
  ['Q', 3],
  ['C', 4],
]);
function outline(font: HarfBuzz.Font, id: number, em: number) {
  const path = font.glyphToJson(id);
  const bytes = new Uint8Array(path.reduce((sum, c) => sum + 1 + c.values.length * 4, 0));
  const view = new DataView(bytes.buffer);
  let i = 0;
  for (const c of path) {
    const op = verbs.get(c.type);
    if (op === undefined) return null;
    bytes[i++] = op;
    for (const value of c.values) {
      view.setFloat32(i, value / em, true);
      i += 4;
    }
  }
  return bytes;
}

function baseline(n: SceneNode) {
  const hint = n.pluginData.find((p) => p.pluginId === 'design-loom' && p.key === 'sketch-baseline');
  if (!hint) return null;
  const current = JSON.stringify([
    n.fontFamily,
    n.fontSize,
    n.fontWeight,
    n.height,
    n.lineHeight,
    n.textAlignVertical,
    n.leadingTrim,
  ]);
  function match(entry: string) {
    const [value, signature] = entry.split('|');
    const size = Number(value);
    return signature === current && size >= 0 && size <= n.height ? size : null;
  }
  const primary = match(hint.value);
  if (primary !== null) return primary;
  // A shared label can appear in multiple differently sized instances.
  // Match a measured baseline only for the same typography and line box.
  const extra = n.pluginData.find((p) => p.pluginId === 'design-loom' && p.key === 'sketch-baselines');
  if (!extra) return null;
  try {
    const variants: unknown = JSON.parse(extra.value);
    if (Array.isArray(variants))
      for (const entry of variants) {
        if (typeof entry !== 'string') continue;
        const measured = match(entry);
        if (measured !== null) return measured;
      }
  } catch {
    /* Untrusted FIG metadata. Use the regular text layout. */
  }
  return null;
}

// Reuse the same HarfBuzz version and font bytes in the embedded OpenPencil
// build and in the FIG projection. A system font with the same name can have
// different weights and metrics. Never resolve a path from a document.
export function symbolShaper(hb: Engine, read: FontData) {
  const faces = new WeakMap<ArrayBuffer, HarfBuzz.Face>();
  const instances = new Map<
    string,
    { face: HarfBuzz.Face; font: HarfBuzz.Font; paths: Map<number, Uint8Array> }
  >();
  function get(cjk: boolean, weight: number) {
    const style = styles.get(weight);
    if (!style) return null;
    const key = (cjk ? 'SC' : 'Nunito') + style;
    const existing = instances.get(key);
    if (existing) return existing;
    const data = cjk ? read('Noto Sans SC', 'Regular') : read('Nunito', style);
    if (!data) return null;
    const face = faces.get(data) ?? new hb.Face(new hb.Blob(data));
    faces.set(data, face);
    const font = new hb.Font(face);
    if (cjk) font.setVariations([new hb.Variation('wght', weight)]);
    const entry = { face, font, paths: new Map<number, Uint8Array>() };
    instances.set(key, entry);
    return entry;
  }

  return (n: SceneNode): Glyphs | null => {
    if (
      !n.text ||
      n.styleRuns.length ||
      n.italic ||
      n.textCase !== 'ORIGINAL' ||
      n.textPathData ||
      n.textDecoration !== 'NONE' ||
      n.letterSpacing.value !== 0 ||
      n.text.length > 512 ||
      !['Nunito', 'PingFang SC', 'Noto Sans SC'].includes(n.fontFamily) ||
      !/^[\p{Script=Han}\u3000-\u303f\uff01-\uff60\u0020-\u007e·…—]+$/u.test(n.text)
    )
      return null;
    const y = baseline(n);
    if (y === null) return null;
    const glyphs: Glyphs = [];
    let x = 0;
    // Keep the authored Latin face in mixed Nunito text and shape complete
    // script runs (including kerning and ligatures) with cluster indices.
    const runs = n.fontFamily === 'Nunito' ? /[ -~]+|[^ -~]+/gu : /.+/gu;
    for (const run of n.text.matchAll(runs)) {
      const entry = get(n.fontFamily !== 'Nunito' || run[0].charCodeAt(0) > 126, n.fontWeight);
      if (!entry) return null;
      const { face, font, paths } = entry;
      const scale = n.fontSize / face.upem;
      const buffer = new hb.Buffer();
      buffer.addText(run[0]);
      buffer.guessSegmentProperties();
      hb.shape(font, buffer);
      for (const glyph of buffer.getGlyphInfosAndPositions()) {
        const id = glyph.codepoint;
        if (!id || glyph.yAdvance) return null;
        const commandsBlob = paths.get(id) ?? outline(font, id, face.upem);
        if (!commandsBlob) return null;
        if (paths.size < 4096) paths.set(id, commandsBlob);
        const advance = (glyph.xAdvance ?? 0) * scale;
        glyphs.push({
          firstCharacter: run.index! + glyph.cluster,
          commandsBlob,
          fontSize: n.fontSize,
          x: Math.fround(x + (glyph.xOffset ?? 0) * scale),
          y: y - (glyph.yOffset ?? 0) * scale,
          advance,
          rotation: 0,
        });
        x += advance;
      }
    }
    if (x > n.width + 0.01 && n.textAutoResize !== 'WIDTH_AND_HEIGHT') return null;
    const dx =
      n.textAlignHorizontal === 'CENTER'
        ? (n.width - x) / 2
        : n.textAlignHorizontal === 'RIGHT'
          ? n.width - x
          : 0;
    if (dx) for (const g of glyphs) g.x = Math.fround(g.x + dx);
    return glyphs;
  };
}
