import { createHash } from 'node:crypto';
import { Worker, parentPort, workerData } from 'node:worker_threads';
import { setInstanceOverride } from '@open-pencil/scene-graph/instances/overrides';
import type { FigElement, FigScreen } from '@open-design/contracts';
import { SceneGraph, type SceneNode, type Fill } from '@open-pencil/scene-graph';
import { exportFigFile, parseFigFile } from '@open-pencil/core/io/formats/fig';
import { initCodec } from '@open-pencil/kiwi/fig/codec';

const pluginId = 'design-loom';
const meta = (value: unknown) => [{ pluginId, key: 'prototype', value: JSON.stringify(value) }];
function data<T>(node: SceneNode): T {
  const entry = node.pluginData.find((p) => p.pluginId === pluginId && p.key === 'prototype');
  if (!entry) throw new Error('Missing prototype binding');
  return JSON.parse(entry.value) as T;
}
function paints(hex: string): Fill[] {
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

export async function encode(screens: FigScreen[]): Promise<Buffer> {
  await initCodec();
  const graph = new SceneGraph();
  const page = graph.getPages()[0]!;
  graph.updateNode(page.id, { name: 'Prototype' });
  const library = graph.createNode('CANVAS', graph.rootId, { name: 'Components' });
  let libraryY = 0;
  const masters = new Map<string, string>();
  for (const [i, screen] of screens.entries()) {
    const frame = graph.createNode('FRAME', page.id, {
      name: screen.name,
      x: (i % 3) * 1120,
      y: Math.floor(i / 3) * 740,
      width: screen.width,
      height: screen.height,
      fills: paints('#f2f5f9'),
      pluginData: meta({ id: screen.id, screen: screen.id }),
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
      delete binding.iconPng;
      delete binding.border;
      delete binding.borderWidth;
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

      function addLabel(node: SceneNode) {
        if (!text) return;
        const plain = element.kind === 'text' || element.component === 'dao-text-button';
        const pad = plain || element.kind === 'button' ? 0 : Math.min(10, width / 8);
        graph.createNode('TEXT', node.id, {
          name: text.slice(0, 72),
          text,
          fontSize,
          fontWeight,
          fontFamily: 'Noto Sans SC',
          x: pad,
          y: text.includes('\n') ? 10 : plain ? 0 : Math.max(0, (height - fontSize * 1.45) / 2),
          width: Math.max(1, width - pad * 2) * (plain ? 1.15 : 1),
          height: Math.max(height, Math.ceil(fontSize * 1.5)),
          textAlignHorizontal: !plain && element.kind === 'button' ? 'CENTER' : 'LEFT',
          textAutoResize: 'NONE',
          fills: paints(ink),
        });
      }
      let node: SceneNode;
      if (element.component) {
        const key = JSON.stringify([
          element.component,
          element.variant,
          element.props,
          border,
          borderWidth,
          iconPng,
          Boolean(text),
          element.shadow,
          width,
          height,
          radius,
          fill,
          fontSize,
          fontWeight,
          ink,
        ]);
        let master = masters.get(key);
        if (!master) {
          const component = graph.createNode('COMPONENT', library.id, {
            ...appearance,
            name: element.variant || element.component + ' / ' + String(element.props?.type ?? 'base'),
            x: 0,
            y: libraryY,
            pluginData: meta({ component: element.component, props: element.props }),
          });
          libraryY += height + 48;
          addLabel(component);
          master = component.id;
          masters.set(key, master);
        }
        const instance = graph.createInstance(master, wrapper?.id ?? parent.id);
        if (!instance) throw new Error('Cannot instantiate component');
        node = instance;
      } else node = graph.createNode('FRAME', parent.id, appearance);
      graph.updateNode(node.id, {
        ...appearance,
        x: wrapper ? 0 : x - parent.x,
        y: wrapper ? 0 : y - parent.y,
        clipsContent: !!clip,
        name: element.name,
        pluginData: meta(binding),
      });
      if (element.kind === 'panel')
        containers.set(element.id.startsWith('dom/') ? element.id : part, {
          id: wrapper?.id ?? node.id,
          x,
          y,
        });
      if (!element.component) addLabel(node);
      else {
        const child = graph.getChildren(node.id)[0];
        if (child && child.text !== text) {
          graph.updateNode(child.id, { text, name: text.slice(0, 72) });
          setInstanceOverride(node.instanceOverrides, node.id, child.id, 'name', text.slice(0, 72));
          setInstanceOverride(node.instanceOverrides, node.id, child.id, 'text', text);
        }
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
          const label = graph.getChildren(node.id).find((c) => c.type === 'TEXT');
          if (
            binding.component &&
            (!node.componentId || graph.getNode(node.componentId)?.type !== 'COMPONENT')
          )
            throw new Error('Broken component reference');
          elements.push({
            ...binding,
            x,
            y,
            width: node.width,
            height: node.height,
            radius: node.cornerRadius,
            fill: color(node),
            ...(node.strokes[0] ? { border: color(node, true), borderWidth: node.strokes[0].weight } : {}),
            text: label?.text ?? '',
            fontSize: label?.fontSize ?? 14,
            fontWeight: label?.fontWeight ?? 400,
            color: label ? color(label) : '#293141',
          });
          if (binding.kind === 'panel') visit(node, x, y, depth + 1);
        }
      }
      visit(frame, 0, 0, 0);
      return {
        id: data<{ id: string }>(frame).id,
        name: frame.name,
        width: frame.width,
        height: frame.height,
        elements,
      };
    });
}

// Parse user-provided archives off the daemon's event loop. Only the validated
// binding metadata may survive a native save. Reopen the FIG on every read.
if (parentPort && workerData?.job === 'read-loom-fig') {
  void decode(Buffer.from(workerData.bytes)).then(
    (screens) => parentPort!.postMessage(screens),
    () => parentPort!.postMessage(null),
  );
}

export function readNative(bytes: Buffer): Promise<FigScreen[]> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { job: 'read-loom-fig', bytes },
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 192 },
    });
    const timer = setTimeout(() => {
      void worker.terminate();
    }, 10000);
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
