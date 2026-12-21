import { expect, it } from 'vitest';
import { exportFigFile, parseFigFile } from '@open-pencil/core/io/formats/fig';
import { initCodec } from '@open-pencil/kiwi/fig/codec';
import { createDce6Library, encode } from '../../src/services/fig-prototype/codec.js';
import { usesSketchGlyphs } from '../../src/services/fig-prototype/symbol-text.js';
import { tags } from '../../src/services/fig-prototype/dce6.js';
import frames from '../../src/services/fig-prototype/dce6-frames.json' with { type: 'json' };
import { stateTemplates } from '../../src/services/fig-prototype/sketch-states.js';

it('ships the same versioned DCE6 masters in unrelated projects and an independent library', async () => {
  await initCodec();
  const library = await createDce6Library();
  const page = library.getPages()[0]!;
  const masters = library.getChildren(page.id).filter((n) => n.type === 'COMPONENT');
  const keys = masters.map((n) => JSON.parse(n.pluginData.find((p) => p.key === 'dce6')!.value).designKey);
  expect(
    masters.filter((n) => JSON.parse(n.pluginData.find((p) => p.key === 'dce6')!.value).symbolID),
  ).toHaveLength(123);
  expect(new Set(keys)).toEqual(new Set(Object.keys(tags)));
  expect(new Set(masters.map((n) => n.name)).size).toBe(masters.length);
  const dest = library.createNode('CANVAS', library.rootId, { name: 'Blank' });
  for (const master of masters) library.createInstance(master.id, dest.id);
  const saved = await parseFigFile(Uint8Array.from(await exportFigFile(library)).buffer);
  const instances = saved.getChildren(saved.getPages().find((n) => n.name === 'Blank')!.id);
  expect(instances).toHaveLength(masters.length);
  for (const instance of instances) {
    expect(instance.type).toBe('INSTANCE');
    expect(saved.getNode(instance.componentId!)?.type).toBe('COMPONENT');
    expect(saved.getChildren(instance.id).length).toBeGreaterThan(0);
  }
  for (const id of ['orders', 'billing']) {
    const bytes = await encode([{ id, name: id, width: 1040, height: 652, elements: [] }]);
    const doc = await parseFigFile(Uint8Array.from(bytes).buffer);
    const texts = [...doc.getAllNodes()].filter((node) => node.type === 'TEXT');
    expect(texts.some((node) => node.text.includes('暂无数据'))).toBe(true);
    // The exact Sketch contours travel with the unedited text. Any text
    // without matching contours must resolve to a bundled face. In the
    // embedded editor PingFang SC and Helvetica resolve to local fonts.
    expect(texts.some((n) => usesSketchGlyphs(n) && /\p{Script=Han}/u.test(n.text))).toBe(true);
    const faces = texts
      .filter((n) => !usesSketchGlyphs(n) && /\S/.test(n.text))
      .flatMap((node) => [node.fontFamily, ...node.styleRuns.map((r) => r.style.fontFamily)]);
    expect(
      faces
        .filter(Boolean)
        .filter((face) => !['Inter', 'Noto Sans SC', 'Nunito', 'PingFang SC', 'Helvetica'].includes(face!)),
    ).toEqual([]);
    expect(texts.some((node) => node.fontFamily === 'Noto Sans SC' && node.fontWeight === 600)).toBe(true);
    const shelf = doc.getPages().find((p) => p.name === page.name)!;
    // Only sourced Sketch masters travel on native prototype pages.
    // The independent catalogue also carries documented Preview samples.
    const linked = doc
      .getChildren(shelf.id)
      .filter((n) => n.type === 'COMPONENT')
      .map((n) => JSON.parse(n.pluginData.find((p) => p.key === 'dce6')!.value));
    const originals = masters
      .map((n) => JSON.parse(n.pluginData.find((p) => p.key === 'dce6')!.value))
      .filter((n) => n.symbolID || n.groupID);
    expect(linked).toEqual(originals);
    const groups = linked.flatMap((n) => (n.groupID ? [n.groupID] : []));
    const authored = frames.entries.flatMap((entry) => (entry.groupId ? [entry.groupId] : []));
    expect(groups).toHaveLength(126);
    expect(new Set(groups)).toEqual(new Set(authored));
    const parts = new Set(stateTemplates.flatMap((state) => state.parts));
    expect(parts.size).toBe(21);
    for (const part of parts) {
      const entry = frames.entries.find((frame) => frame.kind === part);
      expect(groups, part).toContain(entry?.groupId);
      expect(entry?.verified?.master, part).toBe(0);
      expect(entry?.verified?.max, part).toBeLessThanOrEqual(16);
    }
  }
});

it('derives project action masters from the mapped Sketch symbol', async () => {
  const bytes = await encode([
    {
      id: 'list',
      name: 'List',
      width: 1040,
      height: 652,
      elements: [
        {
          id: 'list/create',
          kind: 'button',
          name: '新建',
          text: '新建',
          x: 30,
          y: 30,
          width: 150,
          height: 32,
          color: '#ffffff',
          fontWeight: 500,
          fontSize: 13,
          fill: '#226bdb',
          radius: 6,
          component: 'dao-button',
          designKey: 'core/button',
          props: { size: 'md', type: 'primary', disabled: false },
        },
      ],
    },
  ]);
  const graph = await parseFigFile(Uint8Array.from(bytes).buffer);
  const instance = Array.from(graph.getAllNodes()).find((n) => n.type === 'INSTANCE' && n.name === '新建')!;
  const master = graph.getNode(instance.componentId!)!;
  const source = JSON.parse(master.pluginData.find((p) => p.key === 'dce6')!.value);
  expect(source).toMatchObject({
    designKey: 'core/button',
    component: 'dao-button',
    symbol: 'Button / 01_Big / 01_Primary@1_normal',
  });
  expect(graph.getChildren(instance.id)[0]?.text).toBe('新建');
  expect(instance.primaryAxisSizing).toBe('FIXED');
  expect(instance.counterAxisSizing).toBe('FIXED');
  expect(master.primaryAxisSizing).toBe('HUG');
});

it('matches scenario intent without learning private form text or suggesting rejected boards', async () => {
  const { sceneLibrary } = await import('../../src/services/fig-prototype/scenes.js');
  const page = { id: 'one', name: '新建部署', width: 1040, height: 652, elements: [] };
  const { templates, recommendations } = sceneLibrary([page]);
  expect(new Set(templates.map((t) => t.board)).size).toBe(26);
  expect(new Set(templates.flatMap((t) => t.components.map((c) => c.symbolID))).size).toBe(25);
  expect(templates.find((t) => t.scene === '表格状态')?.designKeys).toEqual(['core/empty']);
  expect(recommendations.map((r) => templates.find((t) => t.board === r.board)?.name)).toEqual([
    '优选模板部署',
    '通用模板部署',
  ]);
  expect(sceneLibrary([{ ...page, name: '订单列表' }]).recommendations).toEqual([]);
});

it('chooses deployment scenes from scoped requirements and keeps DCE6 bindings through FIG', async () => {
  const { composeScreens } = await import('../../src/services/fig-prototype/compose.js');
  const { decode } = await import('../../src/services/fig-prototype/codec.js');
  const { sceneCompatible, sceneLibrary } = await import('../../src/services/fig-prototype/scenes.js');
  const screens = composeScreens(
    '## 模型服务列表\n## 新建部署\n默认进入【预置模板】\n## 更新服务\n默认进入【通用模板】',
    '模型服务',
  );
  const restored = await decode(await encode(screens));
  const { templates, recommendations } = sceneLibrary(restored);
  expect(restored.map((s) => templates.find((t) => t.board === s.scene?.board)?.name)).toEqual([
    '模型服务列表',
    '优选模板部署',
    '通用模板部署',
  ]);
  for (const s of restored) {
    expect(sceneCompatible(s)).toBe(true);
    expect(recommendations.find((r) => r.screen === s.id)?.applied?.length).toBeGreaterThan(0);
    // This test exercises the planner. Only the source-verified assembly
    // stage may substitute native header and navigation instances.
    expect(s.elements.find((e) => e.id.endsWith('/bar'))).toMatchObject({
      x: 0,
      y: 0,
      width: s.width,
      height: 50,
    });
    expect(s.elements.find((e) => e.id.endsWith('/navigation'))).toMatchObject({
      x: 0,
      y: 50,
      width: 210,
      height: s.height - 50,
    });
    expect(
      s.elements.every((e) => e.x >= 0 && e.y >= 0 && e.x + e.width <= s.width && e.y + e.height <= s.height),
    ).toBe(true);
    expect(s.elements.filter((e) => e.id.includes('/nav-') || e.id.endsWith('/logo'))).toHaveLength(0);
  }
  const [list, create, update] = restored;
  expect(
    list!.elements.filter((e) => e.rowIndex !== undefined).every((e) => e.component === 'dao-card'),
  ).toBe(true);
  expect(create!.elements.find((e) => e.choice?.selected)?.choice?.value).toBe('预置模板');
  expect(update!.elements.find((e) => e.choice?.selected)).toMatchObject({
    readonly: true,
    choice: { value: '通用模板' },
  });
  expect(update!.elements.find((e) => e.dataKey === '服务名称')?.initialValue).toBeTruthy();
  expect(sceneCompatible({ ...update!, scene: { board: 'removed', terms: [] } })).toBe(false);
});

it('normalizes verified component aliases and refuses ambiguous or removed bindings', async () => {
  const { planUpgrade } = await import('../../src/services/fig-prototype/evolution.js');
  const { composeScreens } = await import('../../src/services/fig-prototype/compose.js');
  const screens = composeScreens('## 模型服务列表\n## 更新服务', '模型服务');
  const button = screens[1]!.elements.find((e) => e.operation === 'update')!;
  const original = button.props!;
  const { nativeType: value, ...rest } = original;
  button.props = { ...rest, 'native-type': value! };
  const next = planUpgrade(screens);
  expect(next.incompatible).toEqual([]);
  expect(next.changes).toContain('core/button · native-type → nativeType');
  expect(next.screens[1]!.elements.find((e) => e.id === button.id)?.props).toEqual(original);
  expect(button.props.nativeType).toBeUndefined();
  button.props.nativeType = 'button';
  expect(planUpgrade(screens).incompatible).toContain('core/button.native-type');
  button.props = { ...original, removed: true };
  expect(planUpgrade(screens).incompatible).toContain('core/button.removed');
});

it('reports affected boards and blocks a missing cross-board master before upgrade', async () => {
  const { planUpgrade } = await import('../../src/services/fig-prototype/evolution.js');
  const { composeScreens } = await import('../../src/services/fig-prototype/compose.js');
  const screens = composeScreens('## 模型服务列表\n## 更新服务', '模型服务');
  const master = screens[0]!.elements.find((e) => e.component === 'dao-button')!;
  const instance = screens[1]!.elements.find((e) => e.operation === 'update')!;
  master.variant = '业务主操作';
  instance.variant = master.variant;
  instance.masterId = master.id;
  const plan = planUpgrade(screens);
  expect(plan.impact.map((p) => p.derived)).toEqual([1, 1]);
  expect(plan.incompatible).toEqual([]);
  const partial = planUpgrade(screens.slice(1));
  expect(partial.incompatible).toContain(instance.name + ' · 母组件已失效');
  expect(partial.impact[0]?.issues).toEqual(partial.incompatible);
});

it('requires actual library masters for generic and Feishu initial controls and rejects missing mappings', async () => {
  const { composeScreens } = await import('../../src/services/fig-prototype/compose.js');
  const { prepareDraft, decode } = await import('../../src/services/fig-prototype/codec.js');
  const screens = [
    ...composeScreens('## 订单列表\n## 新建订单', '订单'),
    ...composeScreens('## 模型服务列表\n## 新建部署\n## Hydra 带参部署\n## 扩缩容', '模型服务'),
  ];
  await prepareDraft(screens);
  const bytes = await encode(screens);
  const graph = await parseFigFile(Uint8Array.from(bytes).buffer);
  const shelf = graph.getPages().find((p) => p.name.startsWith('DCE6 ·'))!;
  const masters = new Set(
    graph
      .getChildren(shelf.id)
      .filter((n) => n.type === 'COMPONENT')
      .map((n) => n.id),
  );
  const controls = (await decode(bytes)).flatMap((s) => s.elements).filter((e) => e.component);
  expect(controls.length).toBeGreaterThan(50);
  for (const control of controls) expect(control.librarySource?.key).toEqual(control.designKey);
  const instances = [...graph.getAllNodes()].filter(
    (n) => n.type === 'INSTANCE' && n.pluginData.some((p) => p.key === 'prototype'),
  );
  expect(instances).toHaveLength(controls.length);
  for (const n of instances) expect(masters.has(n.componentId!)).toBe(true);
  const button = screens[0]!.elements.find((n) => n.kind === 'button')!;
  button.designKey = 'core/nonexistent';
  await expect(prepareDraft(screens)).rejects.toThrow('组件库缺少匹配项');
  delete button.component;
  delete button.designKey;
  await expect(prepareDraft(screens)).rejects.toThrow('组件库缺少匹配项');
});

it('composes generic and testing tables with exact nested Sketch masters and refuses substitutes', async () => {
  const { composeScreens } = await import('../../src/services/fig-prototype/compose.js');
  const { prepareDraft, decode } = await import('../../src/services/fig-prototype/codec.js');
  const parts = (await import('../../src/services/fig-prototype/dce6-table.json', { with: { type: 'json' } }))
    .default;
  const screens = [
    ...composeScreens('## 订单列表', '订单'),
    ...composeScreens('- tests.html（模型测试列表）', '模型测试'),
  ];
  await prepareDraft(screens);
  const bytes = await encode(screens);
  const reopened = await decode(bytes);
  const graph = await parseFigFile(Uint8Array.from(bytes).buffer);
  const skins = new Map([
    [parts.header.id, 'INSTANCE'],
    [parts.row.id, 'INSTANCE'],
    [parts.heading.id, 'VECTOR'],
    [parts.more.id, 'GROUP'],
    [parts.success.id, 'ELLIPSE'],
    [parts.pager.id, 'INSTANCE'],
  ]);
  const seen = new Set<string>();
  for (const n of graph.getAllNodes()) {
    if (n.type !== 'INSTANCE' || !n.pluginData.some((p) => p.key === 'prototype')) continue;
    const master = graph.getNode(n.componentId!)!;
    const id = JSON.parse(master.pluginData.find((p) => p.key === 'dce6')!.value).symbolID;
    if (!skins.has(id)) continue;
    const skin = graph.getChildren(n.id).find((c) => c.type === skins.get(id) && c.visible);
    expect(skin, master.name).toBeDefined();
    if (id === parts.header.id || id === parts.row.id) expect(skin!.width).toBe(n.width);
    if (id === parts.heading.id) expect(skin!.x + skin!.width).toBe(n.width);
    seen.add(id);
  }
  expect(seen).toEqual(new Set(skins.keys()));
  for (const screen of reopened) {
    const ids = screen.elements.map((e) => e.librarySource?.symbolId);
    for (const part of [parts.header, parts.row, parts.cell, parts.heading, parts.table])
      expect(ids).toContain(part.id);
  }
  const list = reopened.find((s) => s.id === 'tests')!;
  for (const part of [parts.status, parts.more, parts.pager, parts.success, parts.warning, parts.error]) {
    expect(list.elements.some((e) => e.librarySource?.symbolId === part.id)).toBe(true);
  }
  const row = list.elements.find((e) => e.id.endsWith('/record-0'))!;
  row.hints = { sketchSymbolID: parts.pager.id };
  await expect(prepareDraft([list])).rejects.toThrow('指定 Symbol');
});
