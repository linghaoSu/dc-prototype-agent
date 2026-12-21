import { imageFillMatrix } from '@open-pencil/scene-graph/images';
import { vectorNetworkToSVGPaths } from '@open-pencil/scene-graph/vector-network';
import type { SceneGraph, SceneNode } from '@open-pencil/scene-graph';
import type { SVGExportOptions } from '@open-pencil/core/io/formats/svg';
import type { headlessRenderer } from '@open-pencil/core/io/formats/raster';

type Renderer = Awaited<ReturnType<typeof headlessRenderer>>;
type Path = ReturnType<Renderer['ck']['Path']['MakeFromSVGString']> & {};
type Outlines = NonNullable<SVGExportOptions['booleanOutlines']>;
export type SketchOutlines = Outlines & {
  centerStrokes?: ReadonlyMap<string, string>;
  bitmaps?: ReadonlyMap<string, BitmapSample>;
};
type Visit = (kit: Renderer['ck'], path: Path, visitor: (verb: number, args: Float32Array) => void) => void;

interface BitmapSample {
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
  png: string;
}
type Image = NonNullable<ReturnType<Renderer['ck']['MakeImageFromEncoded']>>;
type Sampling = {
  makeImageShader: (
    renderer: Renderer,
    image: Image,
    mode: 'CROP',
    matrix: number[],
    sampling: 'smooth',
  ) => ReturnType<Image['makeShaderOptions']>;
};

// The design sometimes places an original PNG under a live toolbar. Limit
// sampling to the image fill itself. Do not rasterize the containing frame,
// vectors, text or effects, or mutate the original image stored in the FIG.
function sampleBitmap(renderer: Renderer, graph: SceneGraph, node: SceneNode, api: Sampling) {
  const fill = node.fills.find((f) => f.visible && f.type === 'IMAGE');
  if (!fill?.imageHash || fill.imageScaleMode !== 'CROP') return;
  const width = Math.ceil(node.width),
    height = Math.ceil(node.height);
  const bytes = graph.images.get(fill.imageHash);
  if (
    !bytes ||
    bytes.length > 16 * 1024 * 1024 ||
    width < 1 ||
    height < 1 ||
    width > 4096 ||
    height > 4096 ||
    !Number.isSafeInteger(width * height)
  )
    return;
  const { ck } = renderer;
  const image = ck.MakeImageFromEncoded(bytes);
  if (!image) return;
  try {
    if (
      image.width() * image.height() > 32 * 1024 * 1024 ||
      width >= image.width() ||
      height >= image.height()
    )
      return;
    const matrix = imageFillMatrix(fill, node, image.width(), image.height());
    if (matrix[1] || matrix[3] || matrix[0]! <= 0 || matrix[4]! <= 0 || matrix[0]! >= 1 || matrix[4]! >= 1)
      return;
    // Match Skia's device pixel centers even when the designer has
    // moved the cropped image by a fractional pixel inside a mask.
    const pos = graph.getAbsolutePosition(node.id);
    const offsetX = Math.round(pos.x) - pos.x;
    const offsetY = Math.round(pos.y) - pos.y;
    const surface = ck.MakeSurface(width, height);
    if (!surface) throw Error('无法按原图层尺寸载入图片填充');
    try {
      const shader = api.makeImageShader(renderer, image, 'CROP', matrix, 'smooth');
      const paint = new ck.Paint();
      try {
        paint.setShader(shader);
        surface.getCanvas().translate(-offsetX, -offsetY);
        surface.getCanvas().drawPaint(paint);
        surface.flush();
        const snapshot = surface.makeImageSnapshot();
        try {
          const png = snapshot.encodeToBytes(ck.ImageFormat.PNG, 100);
          if (!png) throw Error('原始图片填充导出失败');
          return { width, height, offsetX, offsetY, png: Buffer.from(png).toString('base64') };
        } finally {
          snapshot.delete();
        }
      } finally {
        paint.delete();
        shader.delete();
      }
    } finally {
      surface.dispose();
    }
  } finally {
    image.delete();
  }
}

// CanvasKit's toSVGString converts even quarter circles into approximations.
// Emit the exact ellipse for axis-aligned quarters, keeping Skia's own
// conversion for other rational conics. Keep the original FIG path intact.
function svgPath(ck: Renderer['ck'], path: Path, visit: Visit) {
  let d = '',
    x = 0,
    y = 0,
    startX = 0,
    startY = 0,
    fallback = false;
  visit(ck, path, (verb, args) => {
    if (verb === ck.CLOSE_VERB) {
      d += 'Z';
      x = startX;
      y = startY;
      return;
    }
    if (verb === ck.CONIC_VERB) {
      const cx = args[0]!,
        cy = args[1]!,
        ex = args[2]!,
        ey = args[3]!,
        weight = args[4]!;
      const turn = (cx - x) * (ey - cy) - (cy - y) * (ex - cx);
      const near = (n: number) => Math.abs(n) < 1e-4;
      if (
        !near(weight - Math.SQRT1_2) ||
        !turn ||
        !((near(cx - x) && near(ey - cy)) || (near(cy - y) && near(ex - cx)))
      )
        fallback = true;
      d += 'A' + [Math.abs(ex - x), Math.abs(ey - y), 0, 0, turn > 0 ? 1 : 0, ex, ey].join(' ');
      x = ex;
      y = ey;
      return;
    }
    x = args[args.length - 2]!;
    y = args[args.length - 1]!;
    if (verb === ck.MOVE_VERB) {
      startX = x;
      startY = y;
    }
    d +=
      (verb === ck.MOVE_VERB ? 'M' : verb === ck.LINE_VERB ? 'L' : verb === ck.QUAD_VERB ? 'Q' : 'C') +
      args.join(' ');
  });
  return fallback ? path.toSVGString() : d;
}

// The public OpenPencil SVG exporter accepts a synchronous booleanOutlines
// service. 0.18 exposes the Skia resolver only inside its canvas module.
// Isolate that dependency here; recompute on each restored graph so edited
// or resized symbols never reuse the original master's icon geometry.
export async function sketchOutlines(
  graph: SceneGraph,
  roots: SceneNode[],
): Promise<SketchOutlines | undefined> {
  const nodes: SceneNode[] = [];
  const work = [...roots];
  const images: SceneNode[] = [];
  const seen = new Set<string>();
  while (work.length) {
    const node = work.pop()!;
    if (!node.visible || seen.has(node.id)) continue;
    seen.add(node.id);
    if (
      node.type === 'RECTANGLE' &&
      node.fills.some((f) => f.visible && f.type === 'IMAGE' && f.imageScaleMode === 'CROP')
    )
      images.push(node);
    if (
      node.type === 'BOOLEAN_OPERATION' ||
      (node.type === 'VECTOR' &&
        node.vectorNetwork &&
        !node.vectorNetwork.regions.length &&
        !node.cornerRadius &&
        !node.strokeGeometry.length &&
        node.strokes.some((s) => s.visible))
    )
      nodes.push(node);
    else for (const n of graph.getChildren(node.id)) work.push(n);
  }
  if (!nodes.length && !images.length) return;
  const base = import.meta.resolve('@open-pencil/core/canvas');
  const {
    makeBooleanOperationPath,
    windingRuleOf,
  }: {
    makeBooleanOperationPath(renderer: Renderer, node: SceneNode, graph: SceneGraph): Path | null;
    windingRuleOf(renderer: Renderer, path: Path): 'EVENODD' | 'NONZERO';
  } = await import(new URL('boolean.js', base).href);
  const { forEachVerb }: { forEachVerb: Visit } = await import(new URL('paths/verbs.js', base).href);
  const { withHeadlessExport } = await import('@open-pencil/core/io/formats/raster');
  const centerStrokes = new Map<string, string>();
  const data = new Map<string, ReturnType<Outlines>>();
  const bitmaps = new Map<string, BitmapSample>();
  await withHeadlessExport(async (renderer) => {
    if (images.length) {
      const api: Sampling = await import(new URL('images/sampling.js', base).href);
      for (const item of images) {
        const sample = sampleBitmap(renderer, graph, item, api);
        if (sample) bitmaps.set(item.id, sample);
      }
    }
    for (const node of nodes) {
      // OpenPencil expands undashed center strokes with CanvasKit before
      // painting. Browser hairline strokes can lose coverage on long rails
      // and open curves. Export the very same outline for the SVG view.
      if (node.type === 'VECTOR' && node.vectorNetwork) {
        const visible = node.strokes.filter((s) => s.visible);
        const s = visible[0];
        if (
          !s ||
          visible.length !== 1 ||
          s.type !== 'SOLID' ||
          s.align !== 'CENTER' ||
          s.dashPattern?.length ||
          (s.cap ?? node.strokeCap) !== 'NONE' ||
          !['MITER', 'ROUND', 'BEVEL'].includes(s.join ?? node.strokeJoin)
        )
          continue;
        const d = vectorNetworkToSVGPaths(node.vectorNetwork, 7);
        if (d.length !== 1 || !d[0] || d[0].includes('Z')) continue;
        const ck = renderer.ck;
        const path = ck.Path.MakeFromSVGString(d[0]);
        if (!path) continue;
        try {
          const border = path.makeStroked({
            width: s.weight,
            miter_limit: node.strokeMiterLimit,
            cap: ck.StrokeCap.Butt,
            join:
              (s.join ?? node.strokeJoin) === 'BEVEL'
                ? ck.StrokeJoin.Bevel
                : (s.join ?? node.strokeJoin) === 'ROUND'
                  ? ck.StrokeJoin.Round
                  : ck.StrokeJoin.Miter,
          });
          if (!border) continue;
          try {
            centerStrokes.set(node.id, svgPath(ck, border, forEachVerb));
          } finally {
            border.delete();
          }
        } finally {
          path.delete();
        }
        continue;
      }
      const path = makeBooleanOperationPath(renderer, node, graph);
      if (!path) {
        data.set(node.id, []);
        continue;
      }
      try {
        data.set(node.id, [
          { windingRule: windingRuleOf(renderer, path), d: svgPath(renderer.ck, path, forEachVerb) },
        ]);
      } finally {
        path.delete();
      }
    }
  });
  return Object.assign((node: SceneNode) => data.get(node.id) ?? [], { centerStrokes, bitmaps });
}
