import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { FigLibraryMaster, FigLibraryChange, FigLibraryPreview } from '@open-design/contracts';
import { exportFigFile, parseFigFile } from '@open-pencil/core/io/formats/fig';
import { initCodec } from '@open-pencil/kiwi/fig/codec';
import type { SceneGraph, SceneNode } from '@open-pencil/scene-graph';
import { setInstanceOverride } from '@open-pencil/scene-graph/instances/overrides';
import frames from './dce6-frames.json' with { type: 'json' };
import { setIdSession } from '@open-pencil/scene-graph';
import { parentPort, workerData } from 'node:worker_threads';

// The worker also runs against source modules under Node's type stripping in tests.
const moduleUrl = (name: string) =>
  new URL('./' + name + (import.meta.url.endsWith('.ts') ? '.ts' : '.js'), import.meta.url).href;
const { tags }: typeof import('./dce6.js') = await import(moduleUrl('dce6'));
const { renderSymbol }: typeof import('./native-symbol.js') = await import(moduleUrl('native-symbol'));
const { sketchOutlines }: typeof import('./native-paths.js') = await import(moduleUrl('native-paths'));

export const librarySha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
export function libraryError(message: string, status = 422): never {
  throw Object.assign(new Error(message), {
    status,
    code:
      status === 409
        ? 'CONFLICT'
        : status === 403
          ? 'FORBIDDEN'
          : status >= 500
            ? 'INTERNAL_ERROR'
            : 'BAD_REQUEST',
  });
}
export async function openLibrary(bytes: Buffer) {
  await initCodec();
  try {
    return await parseFigFile(Uint8Array.from(bytes).buffer);
  } catch {
    return libraryError('组件库 FIG 无法打开，请使用下载的原始文件重试。');
  }
}

type Source = {
  designKey: string;
  component: string;
  symbolID?: string;
  groupID?: string;
  package?: string;
  exampleProps?: string;
};
function binding(n: SceneNode): Source | undefined {
  const item = n.pluginData.find((p) => p.key === 'dce6' && p.pluginId === 'design-loom');
  return item ? JSON.parse(item.value) : undefined;
}
const roots = (g: SceneGraph) => g.getPages().flatMap((p) => g.getChildren(p.id));
function findRoot(g: SceneGraph, id: string) {
  const master = g.getNode(id);
  if (master?.type !== 'COMPONENT' || !g.getPages().some((p) => p.id === master.parentId))
    libraryError('请选择组件库中的母版。', 400);
  return master;
}

export function catalogue(graph: SceneGraph): FigLibraryMaster[] {
  const masters = roots(graph);
  const index = new Map<string, FigLibraryMaster>();
  for (const n of masters) {
    const src = binding(n);
    if (n.type !== 'COMPONENT' || (src && (!tags[src.designKey] || tags[src.designKey] !== src.component)))
      libraryError('组件库映射不完整。');
    const sourceId = src?.symbolID ?? src?.groupID;
    index.set(n.id, {
      id: n.id,
      name: n.name,
      kind: src?.symbolID ? 'symbol' : src?.groupID ? 'group' : 'part',
      width: n.width,
      height: n.height,
      ...(sourceId ? { sourceId } : {}),
      ...(src
        ? {
            designKey: src.designKey,
            component: src.component,
            package: src.designKey.startsWith('core/') ? '@dao-style/core' : '@dao-style/extend',
            ...(src.exampleProps ? { exampleProps: src.exampleProps } : {}),
          }
        : {}),
      scenes: [
        ...new Set(
          frames.entries
            .filter((f) => sourceId && ('groupId' in f ? f.groupId : f.symbolId) === sourceId)
            .map((f) => f.kind),
        ),
      ],
      owners: [],
    });
  }
  // Parts are reused by multiple groups. Track the actual FIG links, including a
  // nested component within another instance, rather than matching display names.
  for (const m of masters) {
    const todo = [m];
    const seen = new Set<string>();
    for (let n = todo.pop(); n; n = todo.pop()) {
      if (seen.has(n.id)) continue;
      seen.add(n.id);
      if (n.componentId) {
        const dependency = index.get(n.componentId);
        if (dependency && m.id !== dependency.id && !dependency.owners.includes(m.id))
          dependency.owners.push(m.id);
      }
      todo.push(...graph.getChildren(n.id));
    }
  }
  return [...index.values()];
}

export async function previewMaster(graph: SceneGraph, id: string): Promise<FigLibraryPreview> {
  const master = findRoot(graph, id);
  const outlines = await sketchOutlines(graph, [master]);
  return { master: id, svg: renderSymbol(graph, master.parentId!, master, outlines) };
}

// Move the original component to the opening page for native focus. The staging
// page and focus marker are never accepted as part of a published library.
export async function focusMaster(graph: SceneGraph, id: string): Promise<Buffer> {
  const n = findRoot(graph, id);
  for (const p of graph.getPages()) graph.updateNode(p.id, { source: { ...p.source, orderKey: null } });
  const page = graph.addPage('DCE6 · ' + n.name);
  graph.insertChildAt(page.id, graph.rootId, 0);
  graph.reparentNode(n.id, page.id);
  graph.updateNode(n.id, {
    x: 0,
    y: 0,
    pluginData: [
      ...n.pluginData,
      { pluginId: 'design-loom', key: 'prototype', value: JSON.stringify({ screen: id }) },
    ],
  });
  return Buffer.from(await exportFigFile(graph));
}

const styles = [
  'fills',
  'strokes',
  'opacity',
  'effects',
  'cornerRadius',
  'topLeftRadius',
  'topRightRadius',
  'bottomLeftRadius',
  'bottomRightRadius',
  'independentCorners',
  'cornerSmoothing',
  'fontFamily',
  'fontWeight',
  'fontStyle',
  'italic',
  'fontSize',
  'lineHeight',
  'letterSpacing',
  'textDecoration',
  'textAlignHorizontal',
  'textAlignVertical',
] as const;
type StyleKey = (typeof styles)[number];
const layout = [
  'type',
  'name',
  'visible',
  'width',
  'height',
  'rotation',
  'text',
  'clipsContent',
  'layoutMode',
  'textAutoResize',
  'componentId',
  'styleRuns',
] as const;
type Update = {
  node: SceneNode;
  key: StyleKey;
  value: unknown;
  inherited: boolean;
  owner: SceneNode;
  ancestors: SceneNode[];
};
function describe(value: unknown): string {
  if (value === null || value === undefined) return '—';
  if (Array.isArray(value))
    return (
      value
        .map((v) => {
          if (!v.color) return String(v.type);
          const hex = [v.color.r, v.color.g, v.color.b]
            .map((c) =>
              Math.round(c * 255)
                .toString(16)
                .padStart(2, '0'),
            )
            .join('');
          const alpha = (v.color.a ?? 1) * (v.opacity ?? 1);
          return [
            '#' + hex,
            alpha < 1 ? Math.round(100 * alpha) + '%' : '',
            v.weight !== undefined ? v.weight + 'px ' + v.align : '',
            v.visible === false ? '隐藏' : '',
          ]
            .filter(Boolean)
            .join(' ');
        })
        .join('、') || '无'
    );
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

function validateStyle(key: StyleKey, value: unknown, node: SceneNode) {
  if (typeof value === 'number' && !Number.isFinite(value)) libraryError('样式数值无效。');
  if (
    key === 'fontFamily' &&
    !['Nunito', 'Noto Sans SC', 'DaoCloudIconFont', 'Inter'].includes(String(value))
  )
    libraryError('请选择服务器已内置的字体 · ' + node.name);
  if (key === 'fontWeight' && (!Number.isInteger(value) || Number(value) < 100 || Number(value) > 900))
    libraryError('请检查文字字重 · ' + node.name);
  if (key === 'fontSize' && (Number(value) < 4 || Number(value) > 256))
    libraryError('请检查文字大小 · ' + node.name);
  if (key === 'fills' || key === 'strokes') {
    if (!Array.isArray(value) || value.length > 16 || value.some((v) => v.type !== 'SOLID' || v.imageHash))
      libraryError('只支持同步纯色填充与边框，请单独迁移图片或渐变。');
  }
  if (key === 'effects' && (!Array.isArray(value) || value.length > 16)) libraryError('请检查图层效果。');
}

function differences(a: SceneGraph, b: SceneGraph, record: boolean) {
  const updates: Update[] = [];
  const changes: FigLibraryChange[] = [];
  const base = roots(a),
    input = roots(b);
  const mismatch = (n: SceneNode): never =>
    libraryError('图层结构、内容或绑定已变更，请保留原稿层级，单独迁移 · ' + n.name, 409);
  if (
    input.length !== base.length ||
    input.some((n) => n.type !== 'COMPONENT' || !base.some((o) => o.id === n.id))
  )
    libraryError('母版数量已变化，需要单独迁移。', 409);
  for (const owner of base) {
    const copy = b.getNode(owner.id);
    if (!copy || !isDeepStrictEqual(binding(owner), binding(copy))) return mismatch(owner);
    function visit(
      left: SceneNode,
      right: SceneNode,
      ancestors: SceneNode[],
      path: string,
      parentRefreshed = false,
    ) {
      if (!right) return mismatch(left);
      const source = left.componentId && a.getNode(left.componentId);
      const master = right.componentId && b.getNode(right.componentId);
      // Opening a composite on the first page changes the order in which
      // OpenPencil expands instances. An expanded child has no file GUID.
      // Match it only inside the same instance at the same child index and
      // with the same source component. Never copy the session id back.
      const expanded =
        !record &&
        ancestors.length > 0 &&
        left.source.id === null &&
        right.source.id === null &&
        /^0:\d+$/.test(left.id) &&
        /^0:\d+$/.test(right.id) &&
        source &&
        master &&
        source.id === master.id;
      if (left.id !== right.id && !expanded) return mismatch(left);
      // OpenPencil refreshes a component's instances when a descendant is
      // edited. In that single refresh it also resets local clipping and
      // sometimes the background to the parent defaults. Never publish those
      // resets. Require the exact unchanged defaults and check the rebuilt
      // archive again without this exception.
      const reset =
        !record &&
        left.type === 'INSTANCE' &&
        source &&
        master &&
        source.type === 'COMPONENT' &&
        source.id === master.id &&
        left.clipsContent !== right.clipsContent &&
        right.clipsContent === master.clipsContent &&
        source.clipsContent === master.clipsContent;
      // When the parent instance was refreshed, OpenPencil also centres
      // narrower text overrides in the original label box. Keep the exact
      // Sketch x coordinate in the rebuilt graph, down to the half pixel.
      const recentered =
        !record &&
        source &&
        master &&
        left.type === 'TEXT' &&
        parentRefreshed &&
        left.width !== source.width &&
        source.width === master.width &&
        left.x === source.x &&
        source.x === master.x &&
        right.x === source.x + (source.width - left.width) / 2;
      if (
        layout.some((k) => !(reset && k === 'clipsContent') && !isDeepStrictEqual(left[k], right[k])) ||
        (left !== owner && ((!recentered && left.x !== right.x) || left.y !== right.y)) ||
        left.childIds.length !== right.childIds.length
      )
        return mismatch(left);
      const inside = left.type === 'INSTANCE' ? [...ancestors, left] : ancestors;
      for (const key of styles) {
        if (isDeepStrictEqual(left[key], right[key])) continue;
        if (
          reset &&
          key === 'fills' &&
          isDeepStrictEqual(source.fills, master.fills) &&
          isDeepStrictEqual(right.fills, master.fills)
        )
          continue;
        validateStyle(key, right[key], left);
        // The FIG decoder resolves inheritance for us. Do not turn a propagated
        // value into an explicit override every time the document is saved.
        const inherited =
          !!source &&
          !!master &&
          isDeepStrictEqual(source[key], left[key]) &&
          isDeepStrictEqual(master[key], right[key]);
        updates.push({ node: left, key, value: right[key], inherited, owner, ancestors: inside });
        if (record)
          changes.push({
            master: owner.id,
            name: owner.name,
            layer: path,
            property: key,
            before: describe(left[key]),
            after: describe(right[key]),
            inherited,
          });
      }
      const children = b.getChildren(right.id);
      if (children.length !== left.childIds.length) mismatch(left);
      for (const [i, n] of a.getChildren(left.id).entries())
        visit(n, children[i]!, inside, path + ' / ' + n.name, !!reset);
    }
    visit(owner, copy, [], owner.name);
  }
  return { updates, changes };
}

// Never publish uploaded bytes directly. Reapply only the visual deltas to
// the trusted archive, then reopen it and verify the saved fields and inheritance.
export async function reviewLibrary(current: Buffer, candidate: Buffer, selection?: string) {
  const a = await openLibrary(current);
  const b = await openLibrary(candidate);
  const { updates } = differences(a, b, false);
  if (!updates.length) libraryError('没有可发布的样式变更。', 409);
  for (const { node, key, value, ancestors, inherited } of updates) {
    if (inherited) continue;
    a.updateNode(node.id, { [key]: structuredClone(value) });
    for (const root of ancestors) setInstanceOverride(root.instanceOverrides, root.id, node.id, key, value);
  }
  const bytes = Buffer.from(await exportFigFile(a));
  const reopened = await openLibrary(bytes);
  const original = await openLibrary(current);
  const { changes } = differences(original, reopened, true);
  for (const update of updates) {
    const saved = reopened.getNode(update.node.id);
    if (!saved || !isDeepStrictEqual(saved[update.key], update.value))
      libraryError('重新打开 FIG 后样式不一致 · ' + update.node.name);
  }
  const affected = [...new Set(changes.map((c) => c.master))];
  const selected = selection ?? changes.find((c) => !c.inherited)?.master ?? affected[0];
  if (!selected) libraryError('没有可发布的样式变更。', 409);
  return {
    bytes,
    sha256: librarySha(bytes),
    changes,
    affected,
    before: await previewMaster(original, selected),
    after: await previewMaster(reopened, selected),
  };
}

// The palette has two named pages of real instances. Resolve both through
// their master, never by the frame name, thumbnail or position in the file.
function previewToolbarsAfterOpen(graph: SceneGraph) {
  const pages = graph.getPages();
  const samples = pages.filter(p=>p.name==='原始尺寸'||p.name==='前端规格');
  if(samples.length!==2)libraryError('工具栏样板应包含原始尺寸与前端规格');
  return sketchOutlines(graph, pages).then(outlines => samples.flatMap(page=>
    graph.getChildren(page.id).map(frame=>{
      const [instance,...extra]=graph.getChildren(frame.id);
      const master=instance?.componentId && graph.getNode(instance.componentId);
      const binding=master && master.pluginData.find(p=>p.pluginId==='design-loom'&&p.key==='dce6');
      if(!instance||instance.type!=='INSTANCE'||!instance.visible||!binding||extra.length)
        libraryError('工具栏缺少已绑定的原始实例');
      const {symbolID}=JSON.parse(binding.value);
      return {id:String(symbolID),page:page.name,width:instance.width,height:instance.height,
        svg:renderSymbol(graph,frame.id,instance,outlines)};
    })
  ));
}
export type ToolbarPreviews = Awaited<ReturnType<typeof previewToolbarsAfterOpen>>;

export type LibraryJob =
  | { kind: 'toolbars' }
  | { kind: 'index' }
  | { kind: 'master' | 'focus'; id: string }
  | { kind: 'review'; candidate: Uint8Array; selected?: string };
export type ReviewedArchive = Awaited<ReturnType<typeof reviewLibrary>>;

// Run each review in a clean codec session. The editor and the server use
// different processes, so preserve authored ids and mint no project nodes.
async function processJob(bytes: Buffer, job: LibraryJob) {
  setIdSession(1703311061);
  if (job.kind === 'review') return reviewLibrary(bytes, Buffer.from(job.candidate), job.selected);
  const graph = await openLibrary(bytes);
  if (job.kind === 'toolbars') return previewToolbarsAfterOpen(graph);
  if (job.kind === 'index') return catalogue(graph);
  if (job.kind === 'master') return previewMaster(graph, job.id);
  return focusMaster(graph, job.id);
}

if (parentPort && workerData?.task === 'fig-library') {
  void processJob(Buffer.from(workerData.bytes), workerData.job).then(
    (value) => parentPort!.postMessage({ value }),
    (err) =>
      parentPort!.postMessage({
        error: err?.status ? err.message : '组件库处理失败，请核对原始 FIG 文件。',
        status: err?.status ?? 422,
      }),
  );
}
