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
    { type: 'SOLID', color: { r: channel(1), g: channel(3), b: channel(5), a: 1 }, visible: true, opacity: 1 },
  ];
}
function color(node: SceneNode) {
  const rgb = node.fills[0]?.color;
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
  const masters = new Map<string, string>();
  for (const [i, screen] of screens.entries()) {
    const frame = graph.createNode('FRAME', page.id, {
      name: screen.name,
      x: (i % 3) * 1120,
      y: Math.floor(i / 3) * 740,
      width: screen.width,
      height: screen.height,
      fills: paints('#f2f5f9'),
      pluginData: meta({ id: screen.id }),
    });
    for (const element of screen.elements) {
      const { x, y, width, height, fill, radius, text, fontSize, fontWeight, color: ink, ...binding } = element;
      const appearance = { width, height, cornerRadius: radius, fills: paints(fill) };
      function addLabel(node: SceneNode) {
        if (!text) return;
        const pad = element.kind === 'text' ? 0 : 12;
        graph.createNode('TEXT', node.id, {
          name: text.slice(0, 72),
          text,
          fontSize,
          fontWeight,
          fontFamily: 'Noto Sans SC',
          x: pad,
          y: Math.max(0, (height - fontSize * 1.45) / 2),
          width: Math.max(1, width - pad * 2),
          height: Math.ceil(fontSize * 1.5),
          textAlignHorizontal: element.kind === 'button' ? 'CENTER' : 'LEFT',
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
            y: masters.size * 96,
            pluginData: meta({ component: element.component, props: element.props }),
          });
          addLabel(component);
          master = component.id;
          masters.set(key, master);
        }
        const instance = graph.createInstance(master, frame.id);
        if (!instance) throw new Error('Cannot instantiate component');
        node = instance;
      } else node = graph.createNode('FRAME', frame.id, appearance);
      graph.updateNode(node.id, { ...appearance, x, y, name: element.name, pluginData: meta(binding) });
      if (!element.component) addLabel(node);
      else {
        const child = graph.getChildren(node.id)[0];
        if (child && child.text !== text) {
          graph.updateNode(child.id, { text });
          setInstanceOverride(node.instanceOverrides, node.id, child.id, 'text', text);
        }
      }
    }
  }
  return Buffer.from(await exportFigFile(graph));
}

/** Only decode bytes authored by this service. No untrusted archive upload. */
export async function decode(bytes: Buffer): Promise<FigScreen[]> {
  await initCodec();
  const graph = await parseFigFile(Uint8Array.from(bytes).buffer);
  const page = graph.getPages().find((p) => p.name === 'Prototype');
  if (!page) throw new Error('Missing FIG page');
  return graph.getChildren(page.id).map((frame) => {
    const { name, width, height } = frame;
    return {
      id: data<{ id: string }>(frame).id,
      name,
      width,
      height,
      elements: graph.getChildren(frame.id).map((node) => {
        const binding = data<FigElement>(node);
        const label = graph.getChildren(node.id).find((c) => c.type === 'TEXT');
        if (binding.component && (!node.componentId || graph.getNode(node.componentId)?.type !== 'COMPONENT'))
          throw new Error('Broken component reference');
        return {
          ...binding,
          x: node.x,
          y: node.y,
          width: node.width,
          height: node.height,
          radius: node.cornerRadius,
          fill: color(node),
          text: label?.text ?? '',
          fontSize: label?.fontSize ?? 14,
          fontWeight: label?.fontWeight ?? 400,
          color: label ? color(label) : '#293141',
        };
      }),
    };
  });
}
