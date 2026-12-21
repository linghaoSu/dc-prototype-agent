import { paintOrder } from '@open-pencil/scene-graph/layout';
import nestedSymbols from './dce6-symbol-paths.json' with { type: 'json' };
import { expect, it } from 'vitest';
import { parseFigFile } from '@open-pencil/core/io/formats/fig';
import type { FigElement, FigScreen } from '@open-design/contracts';
import { createDce6Library, encode, decode } from '../../src/services/fig-prototype/codec.js';
import { bindDce6, handoff } from '../../src/services/fig-prototype/dce6.js';
import { updateNativeDocument } from '../../src/services/fig-prototype/native-edits.js';
import { sketchOutlines } from '../../src/services/fig-prototype/native-paths.js';
import { nativeParts, renderSymbol } from '../../src/services/fig-prototype/native-symbol.js';

async function fixture() {
  const g = await createDce6Library(true);
  const expected = new Map<string, string>();
  const roots = g.getChildren(g.getPages()[0]!.id).filter(n=>n.pluginData.some(p=>Object.values(nativeParts).includes(JSON.parse(p.value).symbolID)));
  const outlines = await sketchOutlines(g,roots);
  const screens: FigScreen[] = Object.entries(nativeParts).map(([name, symbolID]) => {
    const n = g
      .getChildren(g.getPages()[0]!.id)
      .find((n) => n.pluginData.some((p) => JSON.parse(p.value).symbolID === symbolID))!;
    const { designKey } = JSON.parse(n.pluginData.find((p) => p.key === 'dce6')!.value);
    const { width, height } = n;
    const disabled = name === 'DisabledPagination';
    const e: FigElement = {
      id: name + '/symbol',
      kind: 'panel',
      name,
      x: 0,
      y: 0,
      width,
      height,
      designKey,
      fill: 'transparent',
      text: '',
      color: '#333333',
      radius: 0,
      fontWeight: 400,
      fontSize: 13,
      hints: {
        nativeSymbol: true,
        sketchSymbolID: symbolID,
        total: disabled ? 3 : 100,
        currentPage: disabled ? 1 : 3,
        pageSize: 10,
        heading: true,
        type: '2nd',
        selectable: true,
        activeIndex: 0,
      },
    };
    Object.assign(e, bindDce6(e));
    expected.set(name, renderSymbol(g, g.getPages()[0]!.id, n, outlines, undefined, e.id));
    return { name, id: name, width, height, elements: [e] };
  });
  return { screens, expected };
}
it('keeps complete DCE6 masters, original nested drawings and handoff after FIG serialization', async () => {
  const { screens, expected } = await fixture();
  const bytes = await encode(screens);
  const reopened = await decode(bytes);
  const g = await parseFigFile(Uint8Array.from(bytes).buffer);
  expect(reopened).toHaveLength(6);
  // CanvasKit loads the named face even when the numerical weight disagrees.
  // Master/instance equality alone misses a stale Regular on both sides.
  expect(g.getPages()[0]?.name).toBe('Prototype');
  const faces = new Set<string>();
  let authoredLabels = 0;
  for (const s of reopened) {
    const e = s.elements[0]!;
    expect(s.elements).toHaveLength(1);
    expect(e.librarySource?.symbolId).toBe(nativeParts[s.name as keyof typeof nativeParts]);
    expect(e.nativePreview?.svg).toBe(expected.get(s.name));
    const svg = e.nativePreview!.svg;
    expect(svg).not.toMatch(/<image\b|id="loom|<text\b/);
    const labelCount = {
      Pagination: 5,
      DisabledPagination: 5,
      Table: 34,
      Steps: 2,
      Navigation: 1,
      PageTitle: 1,
    };
    expect(svg.match(/<title>/g)).toHaveLength(labelCount[s.name as keyof typeof labelCount]);
    const root = [...g.getAllNodes()].find((n) =>
      n.pluginData.some((p) => p.key === 'prototype' && JSON.parse(p.value).id === e.id),
    )!;
    // The fixture is read from the Sketch archive including nested symbolID
    // overrides. Stack order in OpenPencil can differ from paint order.
    const references: Record<string, string> = {};
    function visit(id: string, path: string, shown = true) {
      const n = g.getNode(id)!;
      if (shown && n.visible && n.type === 'TEXT' && n.text) {
        expect(n.derivedTextGlyphs, n.text).toHaveLength([...n.text].length);
        expect(n.pluginData.some((p) => p.pluginId === 'design-loom' && p.key === 'sketch-glyphs')).toBe(
          true,
        );
        faces.add([n.fontFamily, n.fontWeight, n.fontStyle].join('/'));
        authoredLabels++;
      }
      if (n.type === 'INSTANCE') {
        const master = g.getNode(n.componentId!)!;
        const source = master.pluginData.find((p) => p.key === 'dce6' || p.key === 'sketch')!;
        references[path] = JSON.parse(source.value).symbolID;
      }
      paintOrder(n).forEach((child, index) => visit(child, path + '/' + index, shown && n.visible));
    }
    visit(root.id, '');
    expect(references).toEqual({
      '': e.librarySource!.symbolId,
      ...nestedSymbols[s.name as keyof typeof nestedSymbols],
    });
    expect(root.type).toBe('INSTANCE');
    expect(g.getNode(root.componentId!)?.type).toBe('COMPONENT');
    const layers = (id: string): unknown =>
      g
        .getChildren(id)
        .map((n) => [
          n.type,
          n.visible,
          n.x,
          n.y,
          n.width,
          n.height,
          n.text,
          n.fontFamily,
          n.fontWeight,
          n.fontStyle,
          n.derivedTextGlyphs,
          n.leadingTrim,
          n.textAlignVertical,
          n.lineHeight,
          n.fills,
          n.strokes,
          layers(n.id),
        ]);
    expect(layers(root.id)).toEqual(layers(root.componentId!));
    expect(handoff(s)[0]?.component).toEqual(e.component);
  }
  expect(faces).toEqual(
    new Set([
      'Nunito/400/Regular',
      'Nunito/500/Medium',
      'Nunito/600/SemiBold',
      'PingFang SC/400/Regular',
      'PingFang SC/600/SemiBold',
    ]),
  );
  expect(authoredLabels).toBe(48);
}, 30000);
it('projects the current page title into the preview label, links and handoff after a native edit', async () => {
  const { screens } = await fixture();
  const screen = screens.find((s) => s.id === 'PageTitle')!;
  const original = screen.elements[0]!;
  original.name = '集群列表';
  const file = await encode([screen]);
  const edited = await updateNativeDocument(file, await decode(file), [
    { id: original.id, attributes: { text: '集群目录' } },
  ]);
  const [saved] = await decode(edited);
  const instance = saved!.elements[0]!;
  expect(instance.id).toBe(original.id);
  expect(instance.text).toBe('集群目录');
  expect(instance.name).toBe('集群目录');
  expect(instance.nativePreview?.svg).toContain('<title>集群目录</title>');
  expect(handoff(saved!)[0]?.props.title).toBe('集群目录');
}, 30000);

it('requires the original disabled variant for single-page data and retains nested controls', async () => {
  const { screens } = await fixture();
  const s = screens.find((s) => s.id === 'DisabledPagination')!;
  const e = s.elements[0]!;
  e.hints!.locale = 'zh';
  const [result] = await decode(await encode([s]));
  const projection = result!.elements[0]!.nativePreview!;
  expect(projection.svg).toContain('总共 3 条');
  expect(projection.svg).toContain('10 条 / 页');
  expect(projection.controls.map((c) => c.action)).toEqual(['previous', 'next', 'size']);
  expect(handoff(result!)[0]?.props).toMatchObject({ currentPage: 1, pageSize: 10, total: 3 });
  e.hints!.sketchSymbolID = nativeParts.Pagination;
  await expect(encode([s])).rejects.toThrow('分页状态与 Symbol 不匹配');
}, 30000);

it('preserves Sketch border bounds, shadow-only content, and text slots without mutating the master', async () => {
  const g = await createDce6Library(true);
  const masters = g.getChildren(g.getPages()[0]!.id);
  const table = masters.find((n) => n.pluginData.some((p) => p.value.includes(nativeParts.Table)))!;
  expect(table.fills).toEqual([]);
  const nodes = [...g.getAllNodes()];
  const snapshot = JSON.stringify(nodes);
  const svg = renderSymbol(g, '', table);
  // Two instances of one master in a composed screen must never share
  // viewport clips or filter definitions when exported as inline SVG.
  const second = renderSymbol(g, '', table, undefined, undefined, '另一张表/2');
  const ids = (drawing: string) => new Set(Array.from(drawing.matchAll(/\sid="([^"]+)"/g), match => match[1]));
  const firstIds = ids(svg);
  const secondIds = ids(second);
  expect(firstIds.size).toBeGreaterThan(1);
  expect(secondIds.size).toBe(firstIds.size);
  for (const id of firstIds) expect(secondIds.has(id)).toBe(false);
  for (const drawing of [svg, second]) {
    const local = ids(drawing);
    const refs = Array.from(drawing.matchAll(/url\(#([\w-]+)\)/g), match => match[1]);
    expect(refs.length).toBeGreaterThan(1);
    for (const id of refs) expect(local.has(id)).toBe(true);
  }
  expect(svg).toContain('filterUnits="userSpaceOnUse"');
  expect(svg).toContain('stdDeviation="3.44"');
  expect(svg).toContain('slope="' + 26 / 256 + '"');
  expect(svg).toContain('intercept="' + 26 / 256 / 255 + '"');
  expect(svg).toContain('width="1010" height="258" result="hardAlpha"');
  expect(svg).toContain('M8 0L1002 0A8 8');
  // Preserve the 3px radius for the original clip, fill, and inside outline.
  expect(svg).toContain('width="170" height="30" rx="3" ry="3" fill="none" stroke=');
  expect(svg.match(/width="18" height="18" rx="3" ry="3" fill="none" stroke=/g)).toHaveLength(4);
  expect(svg).toContain('<title>名称</title><path transform="translate(0 15)');
  expect(svg).toContain('<title>Total 3 Records</title><path transform="translate(0 11)');
  expect(svg).not.toContain('<image');
  expect(JSON.stringify(nodes)).toEqual(snapshot);
});
it('uses live text after edits even if the editor has not cleared its original glyph cache', async () => {
  const g = await createDce6Library(true);
  const page = g.getPages()[0]!;
  const title = g
    .getChildren(page.id)
    .find((n) => n.pluginData.some((p) => p.value.includes(nativeParts.PageTitle)))!;
  const label = g.getChildren(title.id).find((n) => n.type === 'TEXT')!;
  const before = renderSymbol(g, page.id, title);
  expect(before).toContain('<title>集群列表</title>');
  const glyphs = label.derivedTextGlyphs;
  for (const edit of [
    { fontSize: label.fontSize + 1 },
    { fontWeight: 500 },
    { width: label.width + 10 },
    { text: '改名 & <测试>' },
  ]) {
    const copy = g.createInstance(title.id, page.id)!;
    const text = g.getChildren(copy.id).find((n) => n.type === 'TEXT')!;
    g.updateNode(text.id, { ...edit, derivedTextGlyphs: glyphs });
    const svg = renderSymbol(g, page.id, copy);
    g.updateNode(text.id, { derivedTextGlyphs: null });
    expect(renderSymbol(g, page.id, copy)).toBe(svg);
    if (edit.text) expect(svg).toContain('<title>改名 &amp; &lt;测试&gt;</title>');
    else if (edit.width) expect(svg).toContain('<title>集群列表</title>');
    else expect(svg).toContain('<text ');
  }
  expect(renderSymbol(g, page.id, title)).toBe(before);
});

it('keeps both complete step flows centered in the modal and exports edited labels in reading order', async () => {
  const { screens } = await fixture();
  const sample = screens.find((s) => s.id === 'Steps')!;
  const flow = (activeIndex: number, width: number, exportMode: boolean): FigScreen => {
    const id = (exportMode ? 'export' : 'import') + activeIndex;
    const group = ['A46F8C8E-4B19-466C-AD96-8754C5BF6D29', 'BA0C8A28-D611-4EE5-9041-A2D1F46CCA0A'][
      activeIndex
    ]!;
    const e: FigElement = {
      ...sample.elements[0]!,
      id: id + '/steps',
      width,
      height: 86,
      hints: {
        nativeSymbol: true,
        sketchGroupID: group,
        activeIndex,
        ...(exportMode ? { step0: '配置信息', step1: '模板信息' } : {}),
      },
    };
    Object.assign(e, bindDce6(e));
    return { id, name: id, width, height: e.height, elements: [e] };
  };
  const states = [flow(0, 1030, false), flow(1, 1030, false), flow(0, 1190, true), flow(1, 1190, true)];
  const fig = await encode(states);
  const g = await parseFigFile(Uint8Array.from(fig).buffer);
  for (const [i, s] of (await decode(fig)).entries()) {
    const instance = g.getChildren(g.getChildren(g.getPages()[0]!.id)[i]!.id)[0]!;
    const [bg, , first, second] = g.getChildren(instance.id);
    expect(instance.type).toBe('INSTANCE');
    expect(instance.width).toBe(s.width);
    expect(bg?.width).toBe(s.width);
    expect(first?.x).toBe(270 + (s.width - 1030) / 2);
    expect(second?.x).toBe(first!.x + 170);
    expect(first?.clipsContent).toBe(false);
    expect(second?.clipsContent).toBe(false);
    const e = s.elements[0]!;
    expect(e.librarySource?.groupId).toBe(states[i]!.elements[0]!.hints!.sketchGroupID);
    expect(e.librarySource?.symbolId).toBeUndefined();
    const steps = i < 2 ? ['YAML 配置', '模版信息'] : ['配置信息', '模板信息'];
    for (const text of steps) expect(e.nativePreview?.svg).toContain('<title>' + text + '</title>');
    expect(e.nativePreview?.svg).not.toMatch(/<text\b|<image\b/);
    expect(handoff(s)).toMatchObject([{ component: 'dao-stepper', props: { steps, activeIndex: i % 2 } }]);
  }
  const invalid = flow(1, 1030, false);
  invalid.elements[0]!.props!.activeIndex = 0;
  await expect(encode([invalid])).rejects.toThrow('步骤状态与 Sketch 组不匹配');
}, 30000);
