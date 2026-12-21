import stepParts from './dce6-steps.json' with { type: 'json' };
import tableParts from './dce6-table.json' with { type: 'json' };
import aliases from './dce6-aliases.json' with { type: 'json' };
import frames from './dce6-frames.json' with { type: 'json' };
import scenes from './dce6-scenes.json' with { type: 'json' };
import { createHash } from 'node:crypto';
import { Worker, parentPort, workerData } from 'node:worker_threads';
import { setInstanceOverride } from '@open-pencil/scene-graph/instances/overrides';
import type { FigElement, FigScreen } from '@open-design/contracts';
import { SceneGraph, type SceneNode, type Fill } from '@open-pencil/scene-graph';
import { exportFigFile, parseFigFile } from '@open-pencil/core/io/formats/fig';
import { initCodec } from '@open-pencil/kiwi/fig/codec';

import componentTags from './dce6-tags.json' with { type: 'json' };
// readNative launches this module directly in Node, including from .ts in tests.
// Resolve its sibling with the same runtime extension in the isolated worker.
const symbolModule = new URL(
  import.meta.url.endsWith('.ts') ? './native-symbol.ts' : './native-symbol.js',
  import.meta.url,
);
const { nativeKind, instantiateSymbol, nativeProjection, symbolLabel }: typeof import('./native-symbol.js') =
  await import(symbolModule.href);

const textModule = new URL(
  import.meta.url.endsWith('.ts') ? './symbol-text.ts' : './symbol-text.js',
  import.meta.url,
);
const { usesSketchGlyphs }: typeof import('./symbol-text.js') = await import(textModule.href);
const pathsModule = new URL(
  import.meta.url.endsWith('.ts') ? './native-paths.ts' : './native-paths.js',
  import.meta.url,
);
const { sketchOutlines }: typeof import('./native-paths.js') = await import(pathsModule.href);

const tags: Record<string, string> = componentTags;

const pluginId = 'design-loom';
const meta = (value: unknown) => [{ pluginId, key: 'prototype', value: JSON.stringify(value) }];
function data<T>(node: SceneNode): T {
  const entry = node.pluginData.find((p) => p.pluginId === pluginId && p.key === 'prototype');
  if (!entry) throw new Error('Missing prototype binding');
  return JSON.parse(entry.value) as T;
}
export function paints(hex: string): Fill[] {
  if (hex === 'transparent') return [];
  const channel = (offset: number) => parseInt(hex.slice(offset, offset + 2), 16) / 255;
  return [
    {
      type: 'SOLID',
      color: { r: channel(1), g: channel(3), b: channel(5), a: 1 },
      visible: true,
      opacity: 1,
    },
  ];
}
function color(node: SceneNode, stroke = false) {
  const rgb = (stroke ? node.strokes : node.fills).find((p) => p.type === 'SOLID' && p.visible)?.color;
  return rgb
    ? '#' +
        [rgb.r, rgb.g, rgb.b]
          .map((c) =>
            Math.round(c * 255)
              .toString(16)
              .padStart(2, '0'),
          )
          .join('')
    : 'transparent';
}

// Portable native masters. Library metadata is separate from trusted business
// bindings, so the catalog never contributes screens or executable actions.
type Layer = [number, number, number, number, string, number, string, number, (1 | 2)?];
// Sketch exports PostScript face names as families. CanvasKit cannot use OS
// fallback faces. Only normalize imported masters, never native designer edits.
const sketchWeights: Record<string, number> = {
  'PingFangSC-Regular': 400,
  'PingFangSC-Medium': 500,
  'PingFangSC-Semibold': 600,
  'Nunito-Regular': 400,
  'Nunito-Medium': 500,
  'Nunito-SemiBold': 600,
  'Nunito-Bold': 700,
  Helvetica: 400,
};
function bundledFace(fontFamily?: string) {
  if (!fontFamily || !Object.hasOwn(sketchWeights, fontFamily)) return {};
  return { fontFamily: 'Noto Sans SC', fontWeight: sketchWeights[fontFamily]! };
}

// A projection depends on both the FIG and the installed catalogue. Only
// the former is an immutable property of a publication.
const catalogue = JSON.stringify([
  tableParts,
  stepParts,
  frames.previewSha256,
  tags,
  scenes,
  frames,
  aliases,
  sketchWeights,
  'Noto Sans SC',
  'library-instances-v3',
]);
export const libraryFingerprint = (sha256: string) =>
  createHash('sha256').update(sha256).update(catalogue).digest('hex').slice(0, 12);
export const libraryRevision = libraryFingerprint(frames.librarySha256);
export type FigLibraryAsset = { revision: string; bytes: Buffer };
export async function createDce6Library(nativeSymbolsOnly = false, asset?: FigLibraryAsset) {
  await initCodec();
  // The projection worker only reads a saved document. Resolve the private
  // library lazily on the generation path, never during CLI startup or playback.
  const { loadFigLibrary, loadPreviewSamples } = await import('./sketch-source.js');
  const graph = await parseFigFile(
    asset ? Uint8Array.from(asset.bytes).buffer : await loadFigLibrary(frames.librarySha256),
  );
  // The native seed includes the authored FIG glyphs, line boxes, backgrounds
  // and overrides. A master can also carry signatures for a different label
  // placed by an instance. Only matching contours can replace a bundled face.
  for (const node of graph.getAllNodes()) {
    if (node.type !== 'TEXT' || usesSketchGlyphs(node)) continue;
    graph.updateNode(node.id, {
      ...bundledFace(node.fontFamily),
      styleRuns: node.styleRuns.map((run) => ({
        ...run,
        style: { ...run.style, ...bundledFace(run.style.fontFamily) },
      })),
    });
  }
  const revision = asset?.revision ?? libraryRevision;
  const library = graph.getPages()[0]!;
  graph.updateNode(library.id, { name: 'DCE6 · ' + revision });
  const heights = [0, 0, 0, 0];
  function place(name: string, height: number) {
    const column = heights.indexOf(Math.min(...heights));
    const x = column * 1700;
    const y = heights[column]!;
    heights[column] = y + height + 104;
    graph.createNode('TEXT', library.id, {
      name,
      text: name,
      x,
      y,
      width: 1050,
      height: 28,
      fontSize: 16,
      fontFamily: 'Noto Sans SC',
      fills: paints('#586783'),
    });
    return { x, y: y + 40 };
  }
  for (const node of graph.getChildren(library.id).slice()) {
    const binding = node.pluginData.find((p) => p.key === 'dce6')!;
    const data = JSON.parse(binding.value);
    if (tags[data.designKey] !== data.component) throw Error('Stale DCE6 mapping');
    graph.updateNode(node.id, {
      ...place(node.name, node.height),
      ...(data.groupID && data.symbol?.startsWith('PageTitle /')
        ? { name: node.name + ' · ' + data.groupID.slice(0, 8) }
        : {}),
      pluginData: [{ ...binding, value: JSON.stringify({ ...data, revision }) }],
    });
  }
  if (nativeSymbolsOnly) return graph;
  const catalog = (await loadPreviewSamples(frames.previewSha256)) as {
    key: string;
    label: string;
    width: number;
    height: number;
    props: Record<string, unknown>;
    layers: Layer[];
  }[];
  for (const sample of catalog) {
    const component = tags[sample.key];
    if (!component) throw Error('Unknown DCE6 key ' + sample.key);
    const name = 'DCE6 / ' + sample.key + ' / ' + sample.label;
    const master = graph.createNode('COMPONENT', library.id, {
      name,
      ...place(name, sample.height),
      width: sample.width,
      height: sample.height,
      fills: [],
      pluginData: [
        {
          pluginId,
          key: 'dce6',
          value: JSON.stringify({
            revision,
            designKey: sample.key,
            component,
            exampleProps: sample.props,
            package: sample.key.startsWith('core/') ? '@dao-style/core' : '@dao-style/extend',
          }),
        },
      ],
    });
    for (const layer of sample.layers) {
      const [x, y, width, height, hex, size, value, weight, kind] = layer as Layer;
      const box = { x, y, width, height };
      const fills = hex ? paints(hex) : [];
      if (kind === 1) {
        graph.createNode('TEXT', master.id, {
          ...box,
          name: value,
          text: value,
          fontSize: size,
          fontWeight: weight,
          fontFamily: 'Noto Sans SC',
          textAutoResize: 'NONE',
          fills,
        });
      } else if (kind === 2) {
        const bytes = Buffer.from(value, 'base64');
        const hash = createHash('sha1').update(bytes).digest('hex');
        graph.images.set(hash, new Uint8Array(bytes));
        graph.createNode('RECTANGLE', master.id, {
          ...box,
          name: 'Icon',
          fills: [{ ...paints('#ffffff')[0]!, type: 'IMAGE', imageHash: hash, imageScaleMode: 'FIT' }],
        });
      } else {
        graph.createNode('RECTANGLE', master.id, {
          ...box,
          name: 'Surface',
          cornerRadius: size,
          fills,
          strokes: value ? paints(value).map((p) => ({ ...p, weight, align: 'INSIDE' as const })) : [],
        });
      }
    }
  }
  return graph;
}

function libraryPicker(graph: SceneGraph) {
  // Resolve only masters imported into the DCE6 page. A project component
  // cannot become the default source of another project's first draft.
  const sources = new Map<
    string,
    {
      node: SceneNode;
      props: URLSearchParams;
      symbolID?: string;
      groupID?: string;
      symbol?: string;
      state?: string;
    }[]
  >();
  for (const node of graph.getChildren(graph.getPages()[0]!.id)) {
    const entry = node.pluginData.find((p) => p.pluginId === pluginId && p.key === 'dce6');
    if (!entry || node.type !== 'COMPONENT') continue;
    const { designKey, component, symbol, symbolID, groupID, exampleProps, state } = JSON.parse(entry.value);
    if (tags[designKey] !== component) throw Error('Invalid DCE6 master ' + node.name);
    const bucket = sources.get(designKey) ?? [];
    bucket.push({
      node,
      props: new URLSearchParams((exampleProps ?? '').replaceAll(';', '&')),
      symbol,
      symbolID,
      groupID,
      state,
    });
    sources.set(designKey, bucket);
  }
  function selectMaster(element: FigElement, screen: FigScreen) {
    const key = element.designKey ?? Object.keys(tags).find((key) => tags[key] === element.component);
    const candidates = key && tags[key] === element.component ? sources.get(key) : undefined;
    const group = element.hints?.sketchGroupID;
    if (group) {
      const source = candidates?.find((c) => c.groupID === group);
      if (!source || element.hints?.sketchSymbolID)
        throw Error('组件库缺少指定 Sketch 组 · ' + screen.name + ' / ' + element.name + ' / ' + group);
      return source.node;
    }
    const part = element.hints?.sketchSymbolID;
    if (part) {
      const source = candidates?.find((c) => c.symbolID === part);
      if (!source)
        throw Error('组件库缺少指定 Symbol · ' + screen.name + ' / ' + element.name + ' / ' + part);
      return source.node;
    }
    const props = element.props ?? {};
    const match =
      candidates?.find(({ symbol, props: p, state }) => {
        if (!symbol) return false;
        if ((p.get('disabled') === 'true') !== (props.disabled === true)) return false;
        if ((p.get('size') ?? 'md') !== (props.size ?? 'md')) return false;
        if (element.component === 'dao-button')
          return (p.get('type') ?? 'primary') === (props.type ?? 'tertiary');
        if (element.component === 'dao-input')
          return (
            (p.get('type') ?? 'text') === (props.type ?? 'text') &&
            (!state?.includes('placeholder') || props.disabled)
          );
        if (element.component === 'dao-text-button') return symbol.endsWith('P-Blue @1_normal');
        return true;
      }) ??
      candidates?.find((c) => !!c.symbol) ??
      candidates?.[0];
    if (!match || !key || !Object.hasOwn(tags, key))
      throw Error(
        '组件库缺少匹配项 · ' + screen.name + ' / ' + element.name + ' / ' + (key ?? element.component),
      );
    return match.node;
  }
  return selectMaster;
}

// Resolve design-system defaults before applying the designer's edit journal.
// Dimensions and text belong to the page, control styling belongs to its master.
export async function prepareDraft(screens: FigScreen[], asset?: FigLibraryAsset) {
  const graph = await createDce6Library(
    screens.every((s) => s.elements.every((e) => nativeKind(e))),
    asset,
  );
  const select = libraryPicker(graph);
  for (const screen of screens)
    for (const e of screen.elements) {
      if (
        !e.component &&
        !e.designKey &&
        !e.action &&
        !e.command &&
        !e.choice &&
        !['button', 'input', 'select'].includes(e.kind)
      )
        continue;
      if (!e.designKey || !e.component) throw Error('组件库缺少匹配项 · ' + screen.name + ' / ' + e.name);
      const master = select(e, screen);
      if (nativeKind(e)) continue;
      const children = graph.getChildren(master.id);
      const label = children.find((n) => n.type === 'TEXT');
      const bg = children.find((n) => n.type === 'INSTANCE' && /Bg/i.test(n.name));
      const rect = bg && graph.getChildren(bg.id).find((n) => n.type === 'RECTANGLE');
      if (!['dao-button', 'dao-input', 'dao-select', 'dao-text-button'].includes(e.component!)) continue;
      if (rect) {
        e.fill = color(rect);
        e.radius = rect.cornerRadius;
        if (rect.strokes[0]) {
          e.border = color(rect, true);
          e.borderWidth = rect.strokes[0].weight;
        }
      }
      if (label) {
        e.fontSize = label.fontSize;
        e.fontWeight = label.fontWeight;
        if (e.kind === 'button' && !e.id.includes('/nav-')) e.color = color(label);
      }
    }
}

export async function encode(screens: FigScreen[], asset?: FigLibraryAsset): Promise<Buffer> {
  const graph = await createDce6Library(
    screens.every((s) => s.elements.every((e) => nativeKind(e))),
    asset,
  );
  const selectMaster = libraryPicker(graph);
  const variants = new Map<string, SceneNode>();
  // The imported first page already uses the lowest order key. Regenerate
  // all page keys together so the new first page survives a FIG round trip.
  for (const p of graph.getPages()) graph.updateNode(p.id, { source: { ...p.source, orderKey: null } });
  const page = graph.addPage('Prototype');
  graph.insertChildAt(page.id, graph.rootId, 0);

  for (const [i, screen] of screens.entries()) {
    const frame = graph.createNode('FRAME', page.id, {
      name: screen.name,
      x: (i % 3) * (Math.max(...screens.map((s) => s.width)) + 80),
      y: Math.floor(i / 3) * (Math.max(...screens.map((s) => s.height)) + 88),
      width: screen.width,
      height: screen.height,
      // A Sketch artboard clips the header and footer shadows at its edges.
      clipsContent: true,
      fills: paints(screen.background ?? '#f2f5f9'),
      pluginData: meta({ id: screen.id, screen: screen.id, scene: screen.scene }),
    });
    // Keep element ids stable, but model actual containment in the native scene.
    // A row frame owns both its label and its control. Positions in the
    // interaction projection remain relative to the screen.
    const containers = new Map<string, { id: string; x: number; y: number }>();
    const root = { id: frame.id, x: 0, y: 0 };
    const section = (name: string, members: FigElement[], parent = root) => {
      let group = containers.get(name);
      if (group) return group;
      const x = Math.min(...members.map((m) => m.x));
      const y = Math.min(...members.map((m) => m.y));
      const box = graph.createNode('FRAME', parent.id, {
        name,
        x: x - parent.x,
        y: y - parent.y,
        fills: [],
        clipsContent: false,
        width: Math.max(...members.map((m) => m.x + m.width)) - x,
        height: Math.max(...members.map((m) => m.y + m.height)) - y,
      });
      group = { id: box.id, x, y };
      containers.set(name, group);
      return group;
    };
    const keyOf = (e: FigElement) => e.id.slice(screen.id.length + 1);
    for (const element of screen.elements) {
      const part = keyOf(element);
      const content = containers.get('body') ?? root;
      const pair = part.match(/^(?:label|field)-(.+)$/)?.[1];
      const row = part.match(/^(?:row|status|open)(\d+)$/)?.[1];
      let parent = root;
      if (element.parent) parent = containers.get(element.parent) ?? root;
      else if (part === 'product') parent = containers.get('bar') ?? root;
      else if (pair)
        parent = section(
          pair,
          screen.elements.filter((e) => ['label-' + pair, 'field-' + pair].includes(keyOf(e))),
          content,
        );
      else if (row)
        parent = section(
          '行 ' + (Number(row) + 1),
          screen.elements.filter((e) => ['row' + row, 'status' + row, 'open' + row].includes(keyOf(e))),
          content,
        );
      else if (part.startsWith('column'))
        parent = section(
          '表头',
          screen.elements.filter((e) => keyOf(e).startsWith('column')),
          content,
        );
      else if (part === 'filter' || part.startsWith('detail')) parent = content;
      else if (part === 'back' || part === 'submit')
        parent = section(
          '操作栏',
          screen.elements.filter((e) => ['back', 'submit'].includes(keyOf(e))),
        );
      const {
        x,
        y,
        width,
        height,
        fill,
        radius,
        text,
        fontSize,
        fontWeight,
        color: ink,
        ...binding
      } = element;
      const { border, borderWidth, iconPng, clip } = binding;
      const partId = element.hints?.sketchSymbolID;
      // Vector-only symbols expose an accessible text equivalent in playback.
      const vectorOnly =
        partId === tableParts.more.id || partId === tableParts.arrow.id || partId === stepParts.done.dotID;
      if (vectorOnly) binding.hints = { ...binding.hints, iconLabel: text };
      delete binding.iconPng;
      delete binding.border;
      delete binding.borderWidth;
      delete binding.nativePreview;
      if (nativeKind(element)) {
        const native = instantiateSymbol(graph, selectMaster(element, screen), parent.id, element);
        graph.updateNode(native.id, {
          x: x - parent.x,
          y: y - parent.y,
          name: element.name,
          pluginData: meta(binding),
        });
        continue;
      }
      const fills = paints(fill);
      if (iconPng) {
        const bytes = Buffer.from(iconPng, 'base64');
        const hash = createHash('sha1').update(bytes).digest('hex');
        graph.images.set(hash, new Uint8Array(bytes));
        fills.push({ ...paints('#ffffff')[0]!, type: 'IMAGE', imageHash: hash, imageScaleMode: 'FIT' });
      }
      const appearance = {
        width,
        height,
        cornerRadius: radius,
        fills,
        effects: element.shadow
          ? [
              {
                type: 'DROP_SHADOW' as const,
                color: { r: 0, g: 0, b: 0, a: 0.1 },
                offset: { x: 0, y: 3 },
                radius: 10,
                spread: 0,
                visible: true,
              },
            ]
          : [],
        strokes:
          border && borderWidth
            ? paints(border).map((p) => ({ ...p, weight: borderWidth, align: 'INSIDE' as const }))
            : [],
      };
      // A composite has a reusable component surface and a content slot.
      // Keep arbitrary nested children out of instance override internals.
      const composite = element.component && element.kind === 'panel';
      const wrapper = composite
        ? graph.createNode('FRAME', parent.id, {
            width,
            height,
            x: x - parent.x,
            y: y - parent.y,
            fills: [],
            clipsContent: !!clip,
            name: element.component + ' · ' + element.name,
          })
        : null;

      function addLabel(node: SceneNode, slot?: SceneNode) {
        if (!text) return;
        const plain = element.kind === 'text' || (element.component === 'dao-text-button' && !element.action);
        const pad = plain || element.kind === 'button' ? 0 : Math.min(10, width / 8);
        const attrs: Partial<SceneNode> = {
          name: text.slice(0, 72),
          text,
          fontSize,
          fontWeight,
          fontFamily: 'Noto Sans SC',
          x: element.align ? 0 : pad,
          y: text.includes('\n')
            ? 10
            : plain && element.id.startsWith('dom/')
              ? 0
              : Math.max(0, (height - fontSize * 1.45) / 2),
          width: Math.max(1, width - pad * 2) * (plain && !element.align ? 1.15 : 1),
          height: Math.max(height, Math.ceil(fontSize * 1.5)),
          textAlignHorizontal:
            element.align === 'right'
              ? 'RIGHT'
              : element.align === 'left'
                ? 'LEFT'
                : !plain && element.kind === 'button'
                  ? 'CENTER'
                  : 'LEFT',
          textAutoResize: 'NONE',
          fills: paints(ink),
          styleRuns: [],
        };
        if (slot) {
          graph.updateNode(slot.id, attrs);
          for (const [field, v] of Object.entries(attrs))
            setInstanceOverride(node.instanceOverrides, node.id, slot.id, field, v);
        } else graph.createNode('TEXT', node.id, attrs);
      }
      let node: SceneNode;
      if (element.component) {
        let source = selectMaster(element, screen);
        if (element.variant) {
          const id = element.masterId ?? element.id;
          let variant = variants.get(id);
          if (!variant) {
            const shelf =
              graph.getPages().find((p) => p.name === 'Components') ?? graph.addPage('Components');
            variant =
              graph.cloneTree(source.id, shelf.id, {
                name: element.variant,
                x: 0,
                y: variants.size * 1200,
              }) ?? undefined;
            if (!variant) throw Error('无法从组件库派生 ' + element.variant);
            variants.set(id, variant);
          }
          source = variant;
        }
        if (text && !vectorOnly && !graph.getChildren(source.id).some((c) => c.type === 'TEXT'))
          graph.createNode('TEXT', source.id, { name: 'Content', text: '', fontFamily: 'Noto Sans SC' });
        const instance = graph.createInstance(source.id, wrapper?.id ?? parent.id);
        if (!instance) throw new Error('Cannot instantiate component');
        node = instance;
        // A positioned instance has already allocated padding. Keep HUG on the
        // library master, but prevent a nudge from inflating the instance.
        if (node.layoutMode !== 'NONE') {
          const fixed = { primaryAxisSizing: 'FIXED', counterAxisSizing: 'FIXED' } as const;
          graph.updateNode(node.id, fixed);
          for (const field of Object.keys(fixed))
            setInstanceOverride(node.instanceOverrides, node.id, node.id, field, 'FIXED');
        }
      } else node = graph.createNode('FRAME', parent.id, appearance);
      if (element.component) {
        // Empty fills inherit a nonempty master background on FIG import.
        if (!appearance.fills.length && node.fills.length)
          appearance.fills = [{ ...paints('#ffffff')[0]!, visible: false }];
      }
      graph.updateNode(node.id, {
        ...appearance,
        x: wrapper ? 0 : x - parent.x,
        y: wrapper ? 0 : y - parent.y,
        clipsContent: !!clip,
        name: element.name,
        pluginData: meta(binding),
      });
      if (element.kind === 'panel')
        containers.set(element.id, {
          id: wrapper?.id ?? node.id,
          x,
          y,
        });
      if (element.kind === 'panel' && !element.id.startsWith('dom/'))
        containers.set(part, containers.get(element.id)!);
      if (!element.component) addLabel(node);
      else {
        // Business rows and columns replace the sample data in a composite.
        // Keep the Sketch skin and resize its nested background with the slot.
        const parts = graph.getChildren(node.id);
        const label = text && !vectorOnly ? parts.find((c) => c.type === 'TEXT') : undefined;
        const master = graph.getNode(node.componentId!)!;
        const symbol = element.hints?.sketchSymbolID;
        function override(part: SceneNode, patch: Partial<SceneNode>) {
          graph.updateNode(part.id, patch);
          for (const [key, value] of Object.entries(patch))
            setInstanceOverride(node.instanceOverrides, node.id, part.id, key, value);
        }
        function stretch(part: SceneNode, w: number, h: number) {
          const dw = w - part.width,
            dh = h - part.height;
          for (const layer of graph.getChildren(part.id)) {
            if (layer.type === 'TEXT') continue;
            if (layer.width >= part.width - 2)
              stretch(layer, Math.max(1, layer.width + dw), Math.max(1, layer.height + dh));
            else if (layer.y >= part.height - 2) override(layer, { y: layer.y + dh });
          }
          override(part, { width: w, height: h });
        }
        for (const child of parts) {
          if (child === label || !child.visible) continue;
          if (partId === tableParts.more.id || partId === tableParts.arrow.id) {
            override(child, {
              x: (width - child.width) / 2,
              y: (height - child.height) / 2,
              flipX: element.command === 'nextPage',
            });
            continue;
          }
          if (
            partId === stepParts.done.dotID ||
            partId === stepParts.active.dotID ||
            partId === stepParts.pending.dotID
          )
            continue;
          if (
            /^(Table|Toolbar|Input|Button|Search) \/ Bg \/ /i.test(child.name) ||
            child.name === 'bg-white'
          ) {
            stretch(child, width, height);
          } else if (symbol === tableParts.table.id && child.name === 'content-bg') {
            override(child, { x: 0, y: 0, width, height });
          } else if (symbol === tableParts.heading.id && child.type === 'VECTOR') {
            override(child, { x: width - child.width, height });
          } else if (child.type === 'ELLIPSE' && element.designKey === 'extend/state-icon') {
            stretch(child, width, height);
          } else if (
            child.type === 'INSTANCE' &&
            child.name.startsWith('Icon /') &&
            (element.component === 'dao-select' ||
              symbol === tableParts.size.id ||
              element.designKey === 'core/search') &&
            width >= child.width
          ) {
            override(child, {
              x: child.x > master.width / 2 ? width - (master.width - child.x) : child.x,
              y: (height - child.height) / 2,
            });
          } else if (symbol === stepParts.line.id && child.type === 'VECTOR') {
            override(child, { width });
          } else if (symbol === stepParts.empty.id && child.type === 'RECTANGLE' && child.y === 0) {
            stretch(child, width, height);
          } else override(child, { visible: false });
        }
        if (!vectorOnly) addLabel(node, label);
      }
    }
  }
  return Buffer.from(await exportFigFile(graph));
}

function bound(node: SceneNode) {
  return node.pluginData.some((p) => p.pluginId === pluginId && p.key === 'prototype');
}

export async function decode(bytes: Buffer): Promise<FigScreen[]> {
  await initCodec();
  const graph = await parseFigFile(Uint8Array.from(bytes).buffer);
  const page = graph
    .getPages()
    .find((p) => graph.getChildren(p.id).some((n) => n.type === 'FRAME' && bound(n)));
  if (!page) throw new Error('Missing FIG page');
  const native = Array.from(graph.getAllNodes()).filter(
    (n) => n.type === 'INSTANCE' && bound(n) && nativeKind(data<FigElement>(n)),
  );
  const outlines = await sketchOutlines(graph, native);
  return graph
    .getChildren(page.id)
    .filter((frame) => frame.type === 'FRAME' && bound(frame))
    .map((frame) => {
      const elements: FigElement[] = [];
      function visit(parent: SceneNode, dx: number, dy: number, depth: number) {
        if (depth > 64) throw Error('Excessive frame nesting');
        for (const node of graph.getChildren(parent.id)) {
          const x = dx + node.x,
            y = dy + node.y;
          if (!bound(node)) {
            if (node.type !== 'TEXT') visit(node, x, y, depth + 1);
            continue;
          }
          const binding = data<FigElement>(node);
          delete binding.nativePreview;
          const label = symbolLabel(graph, node, binding);
          if (
            binding.component &&
            (!node.componentId || graph.getNode(node.componentId)?.type !== 'COMPONENT')
          )
            throw new Error('Broken component reference');
          if (binding.component) {
            const source = graph
              .getNode(node.componentId!)!
              .pluginData.find((p) => p.pluginId === pluginId && p.key === 'dce6');
            if (!source) throw Error('缺少组件库来源 · ' + binding.name);
            const ref = JSON.parse(source.value);
            if (
              (binding.hints?.sketchSymbolID && binding.hints.sketchSymbolID !== ref.symbolID) ||
              (binding.hints?.sketchGroupID && binding.hints.sketchGroupID !== ref.groupID) ||
              ref.component !== binding.component ||
              (binding.designKey && binding.designKey !== ref.designKey)
            )
              throw Error('组件库绑定不一致 · ' + binding.name);
            binding.librarySource = {
              key: ref.designKey,
              revision: ref.revision,
              master: ref.symbol ?? graph.getNode(node.componentId!)!.name,
              ...(ref.groupID ? { groupId: ref.groupID } : {}),
              ...(ref.symbolID ? { symbolId: ref.symbolID } : {}),
            };
          }
          // Single page titles have one editable label. The stored layer name
          // predates native edits, so use the live label for links, review pins
          // and the accessible preview. A breadcrumb names the whole group.
          const title =
            binding.component === 'dao-header' && binding.hints?.heading && binding.hints.type === '2nd'
              ? label?.text.trim()
              : undefined;
          const imageHash = node.fills.find((p) => p.type === 'IMAGE')?.imageHash;
          const image = imageHash && graph.images.get(imageHash);
          elements.push({
            ...binding,
            ...nativeProjection(graph, page!.id, node, binding, outlines),
            name: title || binding.name,
            ...(image ? { iconPng: Buffer.from(image).toString('base64') } : {}),
            x,
            y,
            width: node.width,
            height: node.height,
            radius: node.cornerRadius,
            fill: color(node),
            ...(node.strokes[0] ? { border: color(node, true), borderWidth: node.strokes[0].weight } : {}),
            text:
              label?.text ?? (typeof binding.hints?.iconLabel === 'string' ? binding.hints.iconLabel : ''),
            fontSize: label?.fontSize ?? 14,
            fontWeight: label?.fontWeight ?? 400,
            color: label ? color(label) : '#293141',
          });
          if (binding.kind === 'panel') visit(node, x, y, depth + 1);
        }
      }
      visit(frame, 0, 0, 0);
      return {
        libraryRevision:
          graph
            .getPages()
            .find((p) => /^DCE6 · [a-f0-9]{12}$/.test(p.name))
            ?.name.slice(-12) ?? 'unversioned',
        id: data<{ id: string }>(frame).id,
        ...(data<FigScreen>(frame).scene ? { scene: data<FigScreen>(frame).scene! } : {}),
        name: frame.name,
        background: color(frame),
        width: frame.width,
        height: frame.height,
        elements,
      };
    });
}

// Parse user-provided archives off the daemon's event loop. Only the validated
// binding metadata may survive a native save. Reopen every new archive before publication.
if (parentPort && workerData?.job === 'read-loom-fig') {
  void decode(Buffer.from(workerData.bytes)).then(
    (screens) => parentPort!.postMessage(screens),
    () => parentPort!.postMessage(null),
  );
}

// The service and testing documents have tens of thousands of editable
// descendants. Parse one upload at a time so simultaneous reviewer reads
// don't multiply the peak heap of the OpenPencil graph and path exporter.
let readerReady = Promise.resolve();
export function readNative(bytes: Buffer): Promise<FigScreen[]> {
  return queueReader(bytes, 20_000);
}

// A cold library comparison reopens every FIG in the project. Use the
// same serialized worker queue for generated archives and native uploads,
// allowing trusted drafts more time on a shared CPU.
export function readDraft(bytes: Buffer): Promise<FigScreen[]> {
  return queueReader(bytes, 60_000);
}

function queueReader(bytes: Buffer, timeout: number): Promise<FigScreen[]> {
  const pending = readerReady.then(() => readIsolated(bytes, timeout));
  readerReady = pending.then(
    () => {},
    () => {},
  );
  return pending;
}

function readIsolated(bytes: Buffer, timeout: number): Promise<FigScreen[]> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { job: 'read-loom-fig', bytes },
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 384 },
    });
    const timer = setTimeout(() => {
      void worker.terminate();
    }, timeout);
    worker.once('message', (screens) => {
      clearTimeout(timer);
      void worker.terminate();
      if (Array.isArray(screens)) resolve(screens);
      else reject(Error('Invalid FIG'));
    });
    worker.once('error', reject);
    worker.once('exit', () => {
      clearTimeout(timer);
      reject(Error('FIG reader exited'));
    });
  });
}
