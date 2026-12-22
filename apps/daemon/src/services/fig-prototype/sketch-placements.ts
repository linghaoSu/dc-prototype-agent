// Both the catalogue and the assembler verify the current source, using
// the same occurrence, fingerprint and accepted native master checks.
import type { FigElement, FigSceneOrigin } from '@open-design/contracts';
import { bindDce6 } from './dce6.js';
import frames from './dce6-frames.json' with { type: 'json' };
import references from './dce6-provenance.json' with { type: 'json' };
import {
  digest,
  designFingerprint,
  visiblePlacements,
  type SketchLayer,
  type SketchSource,
} from './sketch-source.js';
import type { SketchSlot } from './sketch-patterns.js';

type Placed = FigSceneOrigin['placements'][number];
type Frame = (typeof frames.entries)[number];
export function placement(role: string, slot: SketchSlot, item: Frame): Placed {
  const { master, layer, path, x, y, width, height } = slot;
  const verified = item.verified;
  const content = item.content;
  const expectedWidth = content?.[2] ?? item.width;
  const expectedHeight = content?.[3] ?? item.height;
  if (
    item.sourceId !== (item.occurrence ? layer : (master ?? layer)).do_objectID ||
    (item.occurrence
      ? !master ||
        master.do_objectID !== item.occurrence.master ||
        layer.symbolID !== item.occurrence.symbolId
      : master && item.symbolId !== layer.symbolID) ||
    (!master && item.groupId !== layer.do_objectID) ||
    item.name !== (item.occurrence ? layer.name : slot.name) ||
    (item.occurrence ? layer : (master ?? layer)).frame.width !== expectedWidth ||
    (item.occurrence ? layer : (master ?? layer)).frame.height !== expectedHeight ||
    !verified.saved ||
    verified.master !== 0 ||
    !Number.isFinite(verified.max) ||
    verified.max > 16
  )
    throw Error('组件与已验收的 Sketch 母版不一致 · ' + slot.name);
  return {
    role,
    path,
    rect: [x, y, width, height],
    overrides: digest(JSON.stringify(layer.overrideValues ?? [])),
    ...(master ? { symbolId: layer.symbolID! } : { groupId: item.groupId! }),
    maximumChannelDifference: verified.max,
    sketchPixelsOver16: verified.sketch,
  };
}

export function checkSlot(role: 'bar' | 'sidebar' | 'title', slot: SketchSlot | undefined) {
  if (!slot)
    throw Error(
      '原始画板缺少可见的 ' +
        { bar: '顶栏', sidebar: '整栏导航', title: '页标题' }[role] +
        '，请先核对该位置的先例',
    );
  // An artboard can override a whole breadcrumb, including its icon and
  // trailing actions. Prefer the exact placement over the master defaults.
  const item =
    frames.entries.find((e) => e.groupId === slot.layer.do_objectID) ??
    frames.entries.find((e) => e.sourceId === slot.master?.do_objectID);
  const allowed = {
    bar: ['GlobalBar'],
    sidebar: ['Sidebar', 'KpandaRail'],
    title: ['PageTitle', 'CreateTitle', 'Breadcrumb', 'ServiceTitle', 'KpandaTitle'],
  };
  if (!item || !allowed[role].includes(item.kind)) throw Error('该位置的组件尚未通过验收 · ' + slot.name);
  return { item, record: placement(role, slot, item), slot };
}

export function useFrame(e: FigElement, item: Frame, options: NonNullable<FigElement['hints']> = {}) {
  e.designKey =
    item.designKey ??
    (item.kind === 'Sidebar'
      ? 'core/nav'
      : item.kind === 'StepFooter'
        ? 'extend/step-layout'
        : item.kind === 'StepFlow'
          ? 'extend/stepper'
          : item.kind === 'TemplateSettings'
            ? 'core/form'
            : item.kind === 'TemplateYaml'
              ? 'extend/code-editor'
              : 'core/header');
  e.hints = {
    nativeSymbol: true,
    ...(item.groupId ? { sketchGroupID: item.groupId } : { sketchSymbolID: item.symbolId! }),
    ...options,
  };
  Object.assign(e, bindDce6(e));
}

// A placed group can include sibling instances, a background and an
// independent toolbar. Never rebuild these from similar looking controls.
export function placedObject(
  slot: SketchSlot,
  item: Frame,
  role: string,
  seed: FigElement,
  origin: FigSceneOrigin,
  hints: NonNullable<FigElement['hints']> = {},
) {
  const { x, y, width, height } = slot;
  const el: FigElement = {
    id: seed.id,
    kind: 'panel',
    name: seed.name,
    text: '',
    x,
    y,
    width,
    height,
    fill: 'transparent',
    radius: 0,
    fontWeight: seed.fontWeight,
    fontSize: seed.fontSize,
    color: seed.color,
  };
  const source = placement(role, slot, item);
  origin.placements.push(source);
  useFrame(el, item, hints);
  return el;
}

export type KitItem = { slot: SketchSlot; item: Frame };

// A Sketch Symbol with artboard overrides retains its master in the source
// record, but the FIG component is the specific, verified occurrence.
export function matchesPlacement(entry: KitItem, ref: Placed, hints: FigElement['hints']) {
  const original = placement(ref.role, entry.slot, entry.item);
  return original.symbolId === ref.symbolId && original.groupId === ref.groupId &&
    hints?.sketchSymbolID === entry.item.symbolId && hints?.sketchGroupID === entry.item.groupId;
}

export function placedKit(layer: SketchLayer, masters: Map<string, SketchLayer>): KitItem[] {
  return visiblePlacements(layer).flatMap((position) => {
    const node = position.layer;
    const item = frames.entries.find((n) => n.groupId === node.do_objectID);
    if (!item) return [];
    const master = node._class === 'symbolInstance' ? masters.get(node.symbolID ?? '') : undefined;
    return [
      {
        item,
        slot: {
          ...position,
          master,
          name: master?.name ?? node.name,
          width: node.frame.width,
          height: node.frame.height,
        },
      },
    ];
  });
}

export function boardVerifier(source: SketchSource, masters: Map<string, SketchLayer>) {
  const proof: Readonly<Record<string, string>> = references;
  const verified = new Set<string>();
  const verify = async (id: string) => {
    const { layer, page } = await source.board(id);
    if (layer.do_objectID !== id || layer.isVisible === false) throw Error('原稿画板已停用或来源不匹配');
    if (!verified.has(layer.do_objectID)) {
      if (
        !Object.hasOwn(proof, layer.do_objectID) ||
        designFingerprint(layer, masters) !== proof[layer.do_objectID]
      )
        throw Error('该画板或引用的 Sketch Symbol 已变更，请先复核受影响的组件');
      verified.add(layer.do_objectID);
    }
    return { layer, page };
  };
  return verify;
}
