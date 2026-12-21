import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { parseFigFile, exportFigFile } from '@open-pencil/core/io/formats/fig';
import { initCodec } from '@open-pencil/kiwi/fig/codec';
import type { SceneGraph, SceneNode } from '@open-pencil/scene-graph';
import { setInstanceOverride } from '@open-pencil/scene-graph/instances/overrides';
import type { FigElement, FigScreen, FigChange } from '@open-design/contracts';
import { symbolLabel } from './native-symbol.js';
import { paints } from './codec.js';

const pluginId = 'design-loom';
const plugin = (n: SceneNode, key: string) =>
  n.pluginData.find((p) => p.key === key && p.pluginId === pluginId);
const sourceKey = (e: FigElement) => e.hints?.sketchSymbolID ?? e.hints?.sketchGroupID;
export function sameMaster(a: FigElement, b: FigElement) {
  return (
    a.component === b.component &&
    a.designKey === b.designKey &&
    ((!a.hints?.nativeSymbol && !b.hints?.nativeSymbol) ||
      (a.hints?.nativeSymbol === true &&
        b.hints?.nativeSymbol === true &&
        !!sourceKey(a) &&
        sourceKey(a) === sourceKey(b)))
  );
}

function change(g: SceneGraph, root: SceneNode, n: SceneNode, attrs: Partial<SceneNode>) {
  if (!Object.keys(attrs).length) return;
  g.updateNode(n.id, attrs);
  if (root.type !== 'INSTANCE') return;
  for (const [key, value] of Object.entries(attrs))
    setInstanceOverride(root.instanceOverrides, root.id, n.id, key, value);
}
function boundInstances(g: SceneGraph) {
  const result = new Map<string, SceneNode>();
  for (const node of g.getAllNodes()) {
    if (node.type !== 'INSTANCE') continue;
    const binding = plugin(node, 'prototype');
    if (!binding) continue;
    const e = JSON.parse(binding.value) as FigElement;
    if (e.hints?.nativeSymbol) result.set(e.id, node);
  }
  return result;
}
async function graphOf(file: Buffer) {
  await initCodec();
  return parseFigFile(Uint8Array.from(file).buffer);
}
function collection(g: SceneGraph, root: SceneNode) {
  const result: SceneNode[] = [];
  const stack = [root];
  while (stack.length) {
    const node = stack.pop()!;
    result.push(node);
    stack.push(...g.getChildren(node.id).reverse());
  }
  return result;
}

const layout = ['x', 'y', 'width', 'height', 'vectorNetwork'] as const;
const originalShape = (n: SceneNode) => [n.type, n.childIds.length] as const;

// OpenPencil reapplies layout constraints during a swap. A differently sized
// instance can stretch nested logo vectors even if both masters match.
// Keep the placed layer geometry, including fractional vector coordinates.
function link(g: SceneGraph, root: SceneNode, master: SceneNode) {
  if (root.componentId === master.id) return;
  const before = collection(g, root).map((n) => ({
    shape: originalShape(n),
    layout: structuredClone(Object.fromEntries(layout.map((k) => [k, n[k]]))),
  }));
  g.swapInstanceComponent(root.id, master.id, { keepName: true });
  if (root.componentId !== master.id) throw Error('无法关联原始 Symbol');
  const current = collection(g, root);
  if (current.length !== before.length) throw Error('组件图层数量发生变化，请复核原稿');
  for (const [i, n] of current.entries()) {
    const prev = before[i]!;
    if (!isDeepStrictEqual(prev.shape, originalShape(n))) throw Error('组件图层结构发生变化，请复核原稿');
    change(
      g,
      root,
      n,
      Object.fromEntries(
        layout.filter((k) => !isDeepStrictEqual(prev.layout[k], n[k])).map((k) => [k, prev.layout[k]]),
      ),
    );
  }
}
const editable = [
  'name',
  'visible',
  'opacity',
  'rotation',
  'x',
  'y',
  'width',
  'height',
  'cornerRadius',
  'fills',
  'strokes',
  'effects',
  'text',
  'fontFamily',
  'fontWeight',
  'fontSize',
  'fontStyle',
  'italic',
  'letterSpacing',
  'lineHeight',
  'textAlignHorizontal',
  'textAlignVertical',
  'styleRuns',
] as const;
type VisualKey = (typeof editable)[number];
// A journal entry only identifies the changed fields. The FIG revision owns
// their values, including text, fills and typography. No parallel drawing.
export type NativeSelection = {
  owner: string;
  source: string;
  index: number;
  shape: string;
  fields: VisualKey[];
};
const shape = (nodes: SceneNode[]) =>
  createHash('sha256')
    .update(nodes.map((n) => n.type + '-' + n.childIds.length).join('/'))
    .digest('hex');

export async function recordNativeChanges(previous: Buffer, incoming: Buffer, prior: NativeSelection[]) {
  if (previous.equals(incoming)) return prior;
  const before = await graphOf(previous);
  const after = await graphOf(incoming);
  const old = boundInstances(before);
  const records = new Map(prior.map((item) => [item.owner + '#' + item.index, item]));
  for (const [owner, instance] of boundInstances(after)) {
    const original = old.get(owner);
    if (!original) throw Error('缺少原始实例 ' + owner);
    const a = collection(before, original),
      b = collection(after, instance);
    const previousShape = shape(a);
    if (previousShape !== shape(b)) throw Error('请保留组件原有图层结构，或先派生项目组件 · ' + owner);
    const key = String(sourceKey(JSON.parse(plugin(original, 'prototype')!.value)));
    for (const [i, n] of b.entries()) {
      const fields = editable.filter((k) => !isDeepStrictEqual(n[k], a[i]![k]));
      if (!fields.length) continue;
      const id = owner + '#' + i;
      records.set(id, {
        owner,
        source: key,
        index: i,
        shape: previousShape,
        fields: [...new Set([...(records.get(id)?.fields ?? []), ...fields])],
      });
    }
  }
  return [...records.values()];
}

async function carryOver(
  g: SceneGraph,
  roots: Map<string, SceneNode>,
  previous: Buffer,
  changes: NativeSelection[],
) {
  if (!changes.length) return;
  const original = await graphOf(previous);
  const prior = boundInstances(original);
  const groups = new Map<string, NativeSelection[]>();
  for (const edit of changes) {
    const group = groups.get(edit.owner) ?? [];
    group.push(edit);
    groups.set(edit.owner, group);
  }
  for (const [id, group] of groups) {
    const root = roots.get(id),
      old = prior.get(id);
    if (!old || !root) throw Error('修改过的实例已移除 · ' + id);
    const dest = collection(g, root),
      source = collection(original, old);
    const signature = shape(dest);
    const symbol = String(sourceKey(JSON.parse(plugin(root, 'prototype')!.value)));
    if (signature !== shape(source) || group.some((r) => r.shape !== signature || r.source !== symbol)) {
      throw Error('修改过的实例已更换 Symbol 或图层结构 · ' + id);
    }
    for (const record of group) {
      const n = source[record.index]!;
      change(
        g,
        root,
        dest[record.index]!,
        Object.fromEntries(record.fields.map((k) => [k, structuredClone(n[k])])),
      );
    }
  }
}

function applyControl(
  g: SceneGraph,
  root: SceneNode,
  e: FigElement,
  a: FigChange['attributes'],
  styleOnly = false,
) {
  const patch: Partial<SceneNode> = {};
  if (a.fill !== undefined) patch.fills = paints(a.fill);
  if (a.radius !== undefined) patch.cornerRadius = a.radius;
  if (!styleOnly) {
    for (const k of ['x', 'y', 'width', 'height'] as const) if (a[k] !== undefined) patch[k] = a[k];
  }
  change(g, root, root, patch);
  const label = symbolLabel(g, root, e);
  if (!label) {
    if (a.text !== undefined) throw Error('请在 OpenPencil 选择原始文字图层 · ' + e.name);
    return;
  }
  const text: Partial<SceneNode> = {};
  if (a.color !== undefined) text.fills = paints(a.color);
  if (!styleOnly && a.text !== undefined) text.text = a.text;
  if (a.fontSize !== undefined) text.fontSize = a.fontSize;
  if (a.fontWeight !== undefined) text.fontWeight = a.fontWeight;
  change(g, root, label, text);
}

export async function updateNativeDocument(
  bytes: Buffer,
  screens: FigScreen[],
  edits: FigChange[],
  recovery?: { previous: Buffer; changes: NativeSelection[] },
  resetId?: string,
) {
  const g = await graphOf(bytes);
  const roots = boundInstances(g);
  if (recovery) await carryOver(g, roots, recovery.previous, recovery.changes);
  const elements = new Map(screens.flatMap((s) => s.elements).map((e) => [e.id, e]));
  const journal = new Map(edits.map((e) => [e.id, e.attributes]));
  const masters = new Map<string, SceneNode>(),
    originals = new Map<string, SceneNode>();
  let shelf: SceneNode | undefined;
  for (const n of g.getAllNodes()) {
    if (n.type !== 'COMPONENT') continue;
    const owner = plugin(n, 'derived')?.value;
    if (owner) {
      masters.set(owner, n);
      shelf = g.getNode(n.parentId!) ?? undefined;
      continue;
    }
    const data = plugin(n, 'dce6');
    if (data) {
      const info = JSON.parse(data.value);
      const id = info.symbolID ?? info.groupID;
      if (id) originals.set(id, n);
    }
  }
  for (const [id, e] of elements) {
    if (!e.variant || e.masterId || !e.hints?.nativeSymbol) continue;
    let base = masters.get(id);
    if (!base) {
      const original = originals.get(String(sourceKey(e)));
      if (!original) throw Error('找不到母组件来源 · ' + e.name);
      shelf ??= g.addPage('项目组件');
      const x = Math.max(0, ...g.getChildren(shelf.id).map((n) => n.x + n.width + 96));
      base =
        g.cloneTree(original.id, shelf.id, {
          x,
          y: 0,
          name: e.variant,
          pluginData: [...original.pluginData, { pluginId, key: 'derived', value: id }],
        }) ?? undefined;
      if (!base) throw Error('无法派生当前组件');
      masters.set(id, base);
    }
    if (base.name !== e.variant) g.updateNode(base.id, { name: e.variant });
    applyControl(g, base, e, journal.get(id) ?? {}, true);
  }
  for (const [id, n] of roots) {
    const e = elements.get(id);
    if (!e) continue;
    const binding = plugin(n, 'prototype')!;
    const saved = JSON.parse(binding.value) as FigElement;
    if (!e.variant && !saved.variant && !journal.has(id)) continue;
    const owner = e.masterId ?? id;
    const derived = e.variant ? masters.get(owner) : undefined;
    if (e.variant && !derived) throw Error('项目组件已移除 · ' + id);
    const source = derived ?? originals.get(String(sourceKey(e)));
    if (!source) throw Error('缺少组件来源 · ' + id);
    link(g, n, source);
    delete saved.masterId;
    delete saved.variant;
    if (e.variant) saved.variant = e.variant;
    if (e.masterId) saved.masterId = e.masterId;
    const data = n.pluginData.filter((p) => p.pluginId !== pluginId || p.key !== 'prototype');
    g.updateNode(n.id, { pluginData: [...data, { ...binding, value: JSON.stringify(saved) }] });
    if (e.masterId) {
      const shared = journal.get(e.masterId) ?? {};
      applyControl(
        g,
        n,
        e,
        id === resetId
          ? { fill: e.fill, radius: e.radius, color: e.color, fontSize: e.fontSize, fontWeight: e.fontWeight }
          : shared,
        true,
      );
    }
    applyControl(g, n, e, journal.get(e.id) ?? {});
  }
  for (const [id, n] of masters) {
    if (elements.get(id)?.variant) continue;
    if (Array.from(g.getAllNodes()).some((m) => m.componentId === n.id)) throw Error('项目组件仍有实例');
    g.deleteNode(n.id);
  }
  return Buffer.from(await exportFigFile(g));
}
