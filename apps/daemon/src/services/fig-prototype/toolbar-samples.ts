import type { FigToolbarReport, FigToolbarTemplate } from '@open-design/contracts';
import frames from './dce6-frames.json' with { type: 'json' };
import catalogue from './dce6-toolbars.json' with { type: 'json' };
import { runLibraryJob } from './library-worker.js';
import { boardVerifier } from './sketch-placements.js';
import { isReferenceBoard, sketchMasters } from './sketch-patterns.js';
import { designFingerprint, loadToolbarFile, visiblePlacements, type SketchSource } from './sketch-source.js';
import { toolbarSpec } from './dce6.js';
import { toolbarMetrics } from './toolbar-layout.js';

// This catalogue contains no public copies of the FIG or of the rendered
// layers. Validate the current design source even on a cached file read.
export async function toolbarReport(source: SketchSource, includeFig: boolean): Promise<FigToolbarReport> {
  const masters = sketchMasters(await source.page(frames.symbolsPage));
  const verify = boardVerifier(source, masters);
  const bytes = await loadToolbarFile(catalogue.sha256);
  const previews = await runLibraryJob(bytes, { kind: 'toolbars' });
  if (previews.length !== 2 * catalogue.entries.length) throw Error('工具栏样板数量与验收记录不一致');
  const templates: FigToolbarTemplate[] = [];
  for (const entry of catalogue.entries) {
    const { title, id, width, height, original, frontend, maxSource, maxFrontend, sourceOver16 } = entry;
    const master = masters.get(id);
    if (
      !master ||
      master.isVisible === false ||
      master.do_objectID !== entry.master ||
      master.frame.width !== width ||
      master.frame.height !== height ||
      designFingerprint(master, masters) !== entry.fingerprint
    )
      throw Error(title + ' 的 Sketch 原始组件已变化，请重新核对');
    const rules = toolbarMetrics(height === 42);
    if (
      Math.max(maxSource, maxFrontend) > 16 ||
      original.select.length !== frontend.select.length ||
      frontend.select.some((w) => w !== rules.selectWidth) ||
      frontend.search < rules.searchMin ||
      frontend.search > rules.searchMax
    )
      throw Error(title + ' 与已验收的工具栏规格不一致');
    const precedents: FigToolbarTemplate['precedents'] = [];
    for (const example of entry.predecessors) {
      const { layer: board } = await verify(example.board);
      const placed = visiblePlacements(board).find((p) => p.layer.do_objectID === example.layer);
      const type = example.reference === 'instance' ? 'instance' : 'group';
      if (
        !isReferenceBoard(board) ||
        !placed ||
        (type === 'instance'
          ? placed.layer._class !== 'symbolInstance' || placed.layer.symbolID !== id
          : placed.layer._class !== 'group') ||
        [placed.x, placed.y, placed.layer.frame.width, placed.layer.frame.height].some(
          (n, i) => n !== example.rect[i],
        )
      )
        throw Error(title + ' 的原始使用位置已变化，请重新核对');
      precedents.push({
        board: example.board,
        name: board.name,
        layer: example.layer,
        rect: example.rect,
        type,
      });
    }
    function svg(page: string) {
      const image = previews.find(
        (p) => p.id === id && p.page === page && p.width === width && p.height === height,
      );
      if (!image?.svg) throw Error(title + ' 的 FIG 与原始组件不匹配');
      return image.svg;
    }
    templates.push({
      symbolId: id,
      sourceName: master.name,
      title,
      width,
      height,
      rules,
      precedents,
      handoff: toolbarSpec({
        compact: rules.compact,
        filter: frontend.select.length > 0,
        search: true,
        conditions: frontend.select.length === 0,
      }),
      original: { ...original, svg: svg('原始尺寸'), maxDelta: maxSource, sketchOver16: sourceOver16 },
      frontend: { ...frontend, svg: svg('前端规格'), maxDelta: maxFrontend },
    });
  }
  return {
    sourceDigest: source.sha256,
    sha256: catalogue.sha256,
    templates,
    ...(includeFig ? { fileBase64: bytes.toString('base64') } : {}),
  };
}
