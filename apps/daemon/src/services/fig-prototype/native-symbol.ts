import type { SketchOutlines } from './native-paths.js';
import { load } from 'cheerio/slim';
import { existsSync, readFileSync } from 'node:fs';
import * as hb from 'harfbuzzjs';
import { blurSigma } from '@open-pencil/scene-graph/blur';
import { getNodeRotationOrigin } from '@open-pencil/scene-graph/coordinate';
import { GeometryCommand, readGeometryBlob } from '@open-pencil/scene-graph/geometry';
import { vectorNetworkToSVGPaths } from '@open-pencil/scene-graph/vector-network';
import { geometryBlobToSVGPath, renderNodesToSVG } from '@open-pencil/core/io/formats/svg';
import type { SceneGraph, SceneNode } from '@open-pencil/scene-graph';
import { setInstanceOverride } from '@open-pencil/scene-graph/instances/overrides';
import type { FigElement } from '@open-design/contracts';
// The isolated FIG reader also runs these modules directly in Node during tests.
const bindingModule = new URL(import.meta.url.endsWith('.ts') ? './dce6.ts' : './dce6.js', import.meta.url);
const { bindDce6 }: typeof import('./dce6.js') = await import(bindingModule.href);
import table from './dce6-table.json' with { type: 'json' };
import frames from './dce6-frames.json' with { type: 'json' };
import steps from './dce6-steps.json' with { type: 'json' };

const tableModule = new URL(
  import.meta.url.endsWith('.ts') ? './native-table.ts' : './native-table.js',
  import.meta.url,
);
const recordModule = new URL(import.meta.url.endsWith('.ts') ? './native-record.ts' : './native-record.js',import.meta.url);
const { recordMaster, fillRecord, recordProjection, sizeToolbarFilters }: typeof import('./native-record.js') = await import(recordModule.href);
const formModule = new URL(
  import.meta.url.endsWith('.ts') ? './native-form.ts' : './native-form.js',
  import.meta.url,
);
const { formProjection }: typeof import('./native-form.js') = await import(formModule.href);
const {
  slotProjection,
  tableProjection,
  collectionProjection,
  resourceProjection,
  podProjection,
}: typeof import('./native-table.js') = await import(tableModule.href);
const textModule = new URL(
  import.meta.url.endsWith('.ts') ? './symbol-text.ts' : './symbol-text.js',
  import.meta.url,
);
const { usesSketchGlyphs, symbolShaper }: typeof import('./symbol-text.js') = await import(textModule.href);
const fonts = new Map<string, ArrayBuffer>();
const shape = symbolShaper(hb, (family, style) => {
  const name = family === 'Nunito' ? 'Nunito-' + style + '.ttf' : 'NotoSansSC.ttf';
  const loaded = fonts.get(name);
  if (loaded) return loaded;
  // The server bundle includes Next's exported public files under web/out.
  for (const dir of ['public', 'out']) {
    const path = new URL('../../../../web/' + dir + '/fonts/' + name, import.meta.url);
    if (!existsSync(path)) continue;
    const data = Uint8Array.from(readFileSync(path)).buffer;
    fonts.set(name, data);
    return data;
  }
  throw Error('Missing bundled DCE6 font · ' + name);
});

// DCE 6 Working On / Symbols. The master export and its placed instances
// have independent background settings in Sketch.
export const nativeParts = {
  Pagination: table.pager.id,
  DisabledPagination: '73036B76-69D5-4BB0-B4BA-88EAAE52E1B1',
  Table: table.table.id,
  PageTitle: 'CC88A640-F2BF-4A7F-8960-E95BD2280967',
  Steps: steps.active.id,
  Navigation: '591D73D4-7697-47A3-AF0F-661D3F0A52C5',
};
export function nativeKind(e: FigElement) {
  if (e.hints?.nativeSymbol !== true) return;
  const frame = frames.entries.find((s) =>
    s.symbolId ? s.symbolId === e.hints?.sketchSymbolID : !!s.groupId && s.groupId === e.hints?.sketchGroupID,
  );
  if (frame) {
    if (
      frame.kind === 'StepFlow' &&
      steps.groups.indexOf(String(e.hints.sketchGroupID)) !== e.props?.activeIndex
    )
      throw Error('步骤状态与 Sketch 组不匹配');
    if (
      (e.hints.sketchGroupID && e.hints.sketchSymbolID) ||
      !frame.verified.saved ||
      frame.verified.master !== 0 ||
      frame.verified.max > 16
    )
      throw Error('未验收的页面组件');
    return frame.kind;
  }
  if (e.hints.sketchGroupID) {
    const index = steps.groups.indexOf(String(e.hints.sketchGroupID));
    if (index < 0 || e.hints.sketchSymbolID || index !== e.props?.activeIndex)
      throw Error('步骤状态与 Sketch 组不匹配');
    return 'StepFlow';
  }
  const kind = (Object.keys(nativeParts) as (keyof typeof nativeParts)[]).find(
    (k) => nativeParts[k] === e.hints?.sketchSymbolID,
  );
  if (!kind) throw Error('未验证的 Sketch Symbol');
  return kind;
}
function child(graph: SceneGraph, parent: SceneNode, index: number, type: string) {
  const node = graph.getChildren(parent.id)[index];
  if (!node || node.type !== type) throw Error('Sketch 插槽结构已变化 · ' + parent.name);
  return node;
}
function visibleDescendants(g: SceneGraph, parent: SceneNode) {
  const out: { node: SceneNode; x: number; y: number }[] = [];
  function walk(p: SceneNode, x: number, y: number, depth: number) {
    if (depth > 64) throw Error('嵌套组件层级异常');
    for (const c of g.getChildren(p.id)) {
      if (!c.visible || c.opacity === 0) continue;
      out.push({ node: c, x: x + c.x, y: y + c.y });
      walk(c, x + c.x, y + c.y, depth + 1);
    }
  }
  walk(parent, 0, 0, 0);
  return out;
}
function sectionFooter(g: SceneGraph, n: SceneNode, e: FigElement) {
  return e.hints?.section === 'Footer' ? child(g, n, 0, 'INSTANCE') : n;
}
function footerActions(g: SceneGraph, root: SceneNode) {
  const stack = child(g, root, 1, 'FRAME');
  return g
    .getChildren(stack.id)
    .filter((n) => n.visible && n.type === 'INSTANCE')
    .map((n) => {
      const label = child(g, n, 0, 'TEXT');
      if (!label.visible) throw Error('步骤按钮缺少可见标签');
      return { stack, button: n, label, x: stack.x + n.x, y: stack.y + n.y };
    })
    .sort((a, b) => a.x - b.x);
}

function crumbs(g: SceneGraph, root: SceneNode) {
  const node = visibleDescendants(g, root).find(
    ({ node: n }) => n.type === 'INSTANCE' && n.name.startsWith('PageTitle / 03_'),
  )?.node;
  if (!node?.visible) return [];
  return visibleDescendants(g, node)
    .filter((s) => s.node.type === 'TEXT' && s.node.name === 'Title1')
    .sort((a, b) => a.x - b.x);
}

// Resolve a slot against the current instance, including nested overrides.
// The header of a Table is its own caption, not one of the column labels.
export function symbolLabel(graph: SceneGraph, root: SceneNode, e: FigElement) {
  const kind = nativeKind(e);
  if (kind === 'TableEmpty') {
    const slot = child(graph, root, 0, 'INSTANCE');
    const title = child(graph, slot, 0, 'TEXT');
    return slot.visible && title.visible ? title : undefined;
  }
  if (kind === 'ScaleSimple')
    return graph.getChildren(graph.getChildren(graph.getChildren(root.id)[0]!.id)[1]!.id)[2];
  if (kind === 'GlobalBar' || kind === 'Sidebar' || kind === 'TemplateSettings' || kind === 'TemplateYaml')
    return;
  if (kind === 'StepFooter' || e.hints?.section === 'Footer')
    return footerActions(graph, sectionFooter(graph, root, e)).at(-1)?.label;
  if (kind === 'Breadcrumb' || kind === 'ServiceTitle') return crumbs(graph, root).at(-1)?.node;
  if (kind === 'Navigation') {
    const item = child(graph, root, 1, 'INSTANCE');
    const label = child(graph, item, 0, 'INSTANCE');
    const text = child(graph, label, 0, 'TEXT');
    return item.visible && label.visible && text.visible ? text : undefined;
  }
  return graph.getChildren(root.id).find((c) => c.type === 'TEXT' && c.visible);
}

function tableColumns(graph: SceneGraph, n: SceneNode) {
  const header = child(graph, n, 5, 'GROUP');
  if (!header.visible) return [];
  // Layers in Sketch stack by drawing order. Columns are read left to right.
  return graph
    .getChildren(header.id)
    .flatMap((cell, i) => {
      if (!cell.visible || cell.type !== 'GROUP') return [];
      const label = graph.getChildren(cell.id).find((c) => c.visible && c.type === 'TEXT');
      return label
        ? [{ x: cell.x, column: { id: 'column' + i, header: label.text, defaultWidth: cell.width } }]
        : [];
    })
    .sort((a, b) => a.x - b.x)
    .map(({ column }) => column);
}

function stepLabels(graph: SceneGraph, root: SceneNode) {
  return [2, 3].map((index) => {
    const item = child(graph, root, index, 'INSTANCE');
    const label = child(graph, item, 0, 'TEXT');
    if (!item.visible || !label.visible) throw Error('缺少步骤标题');
    return label;
  });
}

export function instantiateSymbol(graph: SceneGraph, master: SceneNode, parent: string, e: FigElement) {
  const kind = nativeKind(e);
  const flow = kind === 'StepFlow';
  const pager = kind === 'Pagination' || kind === 'DisabledPagination' || kind === 'ServicePager';
  // FIG point sizes are float32. Sketch arithmetic may leave a residue
  // smaller than one representable unit (e.g. 600.000000000002).
  const dx = Math.fround(e.width) - Math.fround(master.width);
  const dy = Math.fround(e.height) - Math.fround(master.height);
  const sidebar = kind === 'Sidebar';
  const header =
    kind === 'GlobalBar' ||
    kind === 'PageTitle' ||
    kind === 'CreateTitle' ||
    kind === 'Breadcrumb' ||
    kind === 'ServiceTitle' ||
    kind === 'StepFooter' ||
    kind === 'NewTestFooter' ||
    kind === 'YamlFooter';
  if (
    !kind ||
    !Number.isFinite(dx) ||
    (flow ? e.width < 400 : pager ? e.width < 520 : header ? e.width < 600 : dx !== 0) ||
    (sidebar || kind === 'ScaleBackdrop' || (e.hints?.recordRole==='surface'&&kind==='NewTestSurface')
      ? !Number.isFinite(dy) || e.height < 400 : e.hints?.recordRole==='summary'&&kind==='TestDetails' ? false : dy !== 0) ||
    e.variant
  )
    throw Error(
      '请先验证 Symbol 的尺寸或变体 · ' +
        kind +
        ' ' +
        e.width +
        '×' +
        e.height +
        ' → ' +
        master.width +
        '×' +
        master.height,
    );
  if (kind === 'TableEmpty') {
    // The initial conversion baked the Sketch canvas into this otherwise
    // transparent Symbol. The source excludes it in both export and instances.
    const [fill] = master.fills;
    if (master.fills.length === 1 && fill?.type === 'SOLID' && fill.visible && fill.opacity === 1 &&
        fill.color.r === 1 && fill.color.g === 1 && fill.color.b === 1 && fill.color.a === 1)
      graph.updateNode(master.id, { fills: [] });
    // The original text export measures y=14. Preserve published overrides
    // and allow other type settings to use their own line metrics.
    const text = symbolLabel(graph, master, e);
    if (!text) throw Error('表格空态缺少原始文字插槽');
    for (const node of [text, text.componentId && graph.getNode(text.componentId)]) {
      if (!node || node.type !== 'TEXT' ||
          node.pluginData.some(p => p.pluginId === 'design-loom' && p.key === 'sketch-baseline')) continue;
      // Text overrides in FIG resolve a named face ahead of semantic weight.
      // The imported PingFangSC-Semibold incorrectly carried "Regular".
      graph.updateNode(node.id, {
        ...(node.fontStyle === 'Regular' && node.fontWeight === 600 ? { fontStyle: 'SemiBold' } : {}),
        pluginData: [...node.pluginData, {
        pluginId: 'design-loom', key: 'sketch-baseline',
        value: '14|["Noto Sans SC",13,600,20,{"value":20,"unit":"PIXELS"},"CENTER","NONE"]',
      }] });
    }
  }
  const root = graph.createInstance(recordMaster(graph,master,e).id, parent);
  if (!root) throw Error('无法创建 Sketch 实例');
  function change(n: SceneNode, patch: Partial<SceneNode>) {
    graph.updateNode(n.id, patch);
    for (const [key, value] of Object.entries(patch))
      setInstanceOverride(root!.instanceOverrides, root!.id, n.id, key, value);
  }
  function text(n: SceneNode, value: string) {
    if (value !== n.text) change(n, { text: value });
  }
  function fit(n: SceneNode, value: string) {
    const glyphs = shape({ ...n, text: value, width: 4096, textAlignHorizontal: 'LEFT' });
    const width = Math.ceil(
      glyphs?.reduce((w, g) => w + (g.advance ?? 0), 0) ?? [...value].length * n.fontSize,
    );
    change(n, { text: value, width: Math.max(1, width) });
    return width;
  }
  // Apply Sketch's pinning rules to the existing layers. Width changes
  // reposition the group or the trailing controls, never scale their text.
  if (dx !== 0 && root.layoutMode !== 'NONE')
    change(root, { primaryAxisSizing: 'FIXED', counterAxisSizing: 'FIXED' });
  if (dx !== 0) change(root, { width: e.width });
  if (kind === 'ConfirmDialog' && e.hints?.interactionDialog && !e.hints.recordRole) {
    const dialog = child(graph, root, 0, 'INSTANCE');
    text(child(graph, child(graph, dialog, 2, 'INSTANCE'), 1, 'TEXT'), '暂停更新');
    text(child(graph, dialog, 3, 'TEXT'), '确认暂停当前服务的更新？暂停后，服务的资源状态将变为资源异常。');
  } else if (kind === 'RetryDialog' && e.hints?.repeatPitch) {
    // The original group's unused space is exactly one choice high. Grow
    // its existing alert background and pin the original footer below it.
    const dialog = child(graph, root, 0, 'INSTANCE');
    const surface = child(graph, dialog, 0, 'INSTANCE');
    const bg = child(graph, surface, 0, 'RECTANGLE');
    const footer = child(graph, dialog, 1, 'INSTANCE');
    const pitch = Number(e.hints.repeatPitch);
    if (dialog.height + pitch !== root.height) throw Error('重试选项超出原稿画板');
    for (const n of [dialog, surface, bg]) change(n, { height: n.height + pitch });
    change(footer, { y: footer.y + pitch });
  } else if (kind === 'RetryOption' && e.hints?.section) {
    const card = child(graph, root, 0, 'INSTANCE');
    const title = child(graph, card, 2, 'TEXT');
    const help = child(graph, child(graph, card, 3, 'INSTANCE'), 1, 'TEXT');
    change(title, { width: 104, text: e.name });
    change(help, { width: 424, text: '基于当前任务重新选择测试项，确认后覆盖原有测试项并重新执行。' });
  } else if (kind === 'UnhealthyTag' && e.hints?.section) {
    text(child(graph, child(graph, root, 0, 'INSTANCE'), 0, 'TEXT'), '资源异常');
  } else if (kind === 'ScaleBackdrop') {
    const mask = child(graph, root, 0, 'RECTANGLE');
    change(root, { height: e.height });
    change(mask, { height: mask.height + dy });
  } else if (kind === 'ScaleSimple') {
    // Pin the existing footer to the group's actual bottom. In the
    // source artboard the inner dialog is one footer shorter than its
    // group, leaving the hint on top of the action separator.
    const panel = graph.getChildren(root.id)[0]!;
    const children = graph.getChildren(panel.id);
    const back = children[0]!,
      footer = children[3]!;
    const surface = child(graph, back, 0, 'RECTANGLE');
    const caption = child(graph, children[1]!, 2, 'TEXT');
    change(panel, { height: root.height });
    change(back, { height: root.height });
    change(surface, { height: root.height });
    change(footer, { y: root.height - footer.height });
    text(caption, e.text);
  } else if (e.hints?.recordRole && !header && !sidebar) {
    fillRecord(graph,root,e,change);
    if (kind === 'ConfirmDialog' && typeof e.hints.confirm === 'string') {
      const footer = child(graph, child(graph, root, 0, 'INSTANCE'), 1, 'INSTANCE');
      const stack = child(graph, footer, 2, 'INSTANCE');
      const button = child(graph, stack, 1, 'INSTANCE');
      const caption = child(graph, button, 0, 'TEXT');
      const before = caption.width;
      const delta = fit(caption, e.hints.confirm) - before;
      if (delta > stack.x) throw Error('确认文案超出原始按钮组可用宽度');
      const width = button.width + delta;
      const bg = child(graph, button, 1, 'INSTANCE');
      change(stack, { x: stack.x - delta, width: stack.width + delta });
      change(button, { width });
      change(bg, { width });
      change(child(graph, bg, 0, 'RECTANGLE'), { width });
    }
  } else if (sidebar) {
    const bg = graph.getChildren(root.id).find((c) => c.name === 'nav-bg-p' && c.type === 'RECTANGLE');
    if (!bg) throw Error('整栏导航缺少原始背景');
    if (dy) {
      change(root, { height: e.height });
      change(bg, { height: bg.height + dy });
      for (const c of graph.getChildren(root.id))
        if (['Nav-admin', 'Nav-back', 'admin'].includes(c.name)) change(c, { y: c.y + dy });
    }
    for (const { node } of visibleDescendants(graph, root)) {
      if (node.type !== 'TEXT') continue;
      if (
        typeof e.hints?.workspace === 'string' &&
        (node.name === 'Workspace-01' || node.name === 'mcamel-test')
      )
        text(node, e.hints.workspace);
      if (typeof e.hints?.object === 'string' && node.name === 'Text' && node.text.includes('deepseek'))
        text(node, e.hints.object);
    }
    if(e.hints?.recordRole)fillRecord(graph,root,e,change);
  } else if (header) {
    if (dx) {
      const inner = graph.getChildren(root.id)[0]!;
      const source = kind === 'ServiceTitle' && inner.type === 'INSTANCE' ? inner : root;
      if (source !== root) change(source, { width: e.width });
      const bg = child(graph, source, 0, 'RECTANGLE');
      change(bg, { width: bg.width + dx });
      for (const c of graph.getChildren(source.id).slice(1)) {
        if (c.x > master.width / 2) change(c, { x: c.x + dx });
      }
    }
    if ((kind === 'StepFooter' || kind === 'NewTestFooter' || kind === 'YamlFooter') && e.text) {
      const buttons = footerActions(graph, sectionFooter(graph, root, e));
      const primary = buttons.at(-1);
      if (!primary) throw Error('原稿缺少步骤确认按钮');
      const stack = primary.stack;
      let delta = 0;
      for (const [index, { label, button }] of buttons.entries()) {
        const value =
          button === primary.button
            ? e.text
            : e.hints?.templateOverview
              ? e.links?.[index]?.label
              : undefined;
        if (delta) change(button, { x: button.x + delta });
        if (!value || label.text === value) continue;
        const before = label.width;
        const growth = fit(label, value) - before;
        if (growth) {
          const width = button.width + growth;
          const bg = child(graph, button, 1, 'INSTANCE');
          change(button, { width });
          change(bg, { width });
          change(child(graph, bg, 0, 'RECTANGLE'), { width });
          delta += growth;
        }
      }
      if (delta) change(stack, { x: stack.x - delta, width: stack.width + delta });
    } else if ((kind === 'Breadcrumb'|| (kind==='ServiceTitle'&&e.hints?.recordRole)) && e.text) {
      const wrap = visibleDescendants(graph,root).find((c) => c.node.name.startsWith('PageTitle / 03_'))?.node;
      if (!wrap) throw Error('缺少原始面包屑');
      const [a, b] = graph.getChildren(wrap.id);
      if (!a || !b) throw Error('缺少面包屑标题与分隔线');
      const prefix = child(graph, a, 0, 'TEXT'),
        divider = child(graph, b, 0, 'TEXT'),
        label = child(graph, b, 1, 'TEXT');
      const gap = b.x - a.x - a.width;
      const left = fit(prefix, typeof e.hints?.prefix === 'string' ? e.hints.prefix : prefix.text);
      const right = fit(label, e.text);
      // A Sketch smart layout can carry a per-instance offset inside the
      // original separator glyph. Once text changes the groups own that
      // offset. Re-shape the same divider in its new line box.
      const fixed = { primaryAxisSizing: 'FIXED', counterAxisSizing: 'FIXED' } as const;
      const width = Math.ceil(divider.width) + 1;
      const labelX = label.x + width - divider.width;
      change(divider, { width });
      change(label, { x: labelX });
      change(a, { ...fixed, width: left });
      change(b, { ...fixed, x: a.x + left + gap, width: labelX + right });
      change(wrap, { ...fixed, width: a.x + left + gap + labelX + right });
      if(kind==='ServiceTitle'&&e.hints?.recordRole) {
        const frame=child(graph,root,0,'INSTANCE');
        const button=graph.getChildren(frame.id).find(n=>n.visible&&n.name.startsWith('Button / 01_Big'));
        if(typeof e.hints.trigger==='string'&&button) {
          const title=child(graph,button,0,'TEXT');
          const prev=title.width;
          const delta=fit(title,e.hints.trigger)-prev;
          const bg=child(graph,button,1,'INSTANCE');
          const width=button.width+delta;
          change(button,{x:button.x-delta,width});
          change(bg,{width});
          change(child(graph,bg,0,'RECTANGLE'),{width});
        } else if(e.hints.trigger)throw Error('原稿标题缺少操作按钮');
        else for(const n of graph.getChildren(frame.id)) if(n.visible&&n.x>frame.width/2)change(n,{visible:false});
      }
    } else if ((kind === 'PageTitle' || kind === 'CreateTitle') && e.text) {
      const slot = symbolLabel(graph, root, e);
      if (!slot) throw Error('缺少可见的标题插槽');
      if (kind === 'CreateTitle' && slot.text !== e.text) fit(slot, e.text);
      else text(slot, e.text);
    }
  } else if (kind === 'ModelTests' || kind === 'ServiceTests') {
    const toolbar = graph.getChildren(root.id).find(c=>c.visible && c.name.startsWith('Toolbar /'));
    if (!toolbar) throw Error('原始表格缺少工具栏');
    sizeToolbarFilters(graph,toolbar,change);
    const rows = graph.getChildren(root.id).filter((c) => c.visible && /^row/i.test(c.name));
    const pager = graph
      .getChildren(root.id)
      .find((c) => c.visible && c.name.startsWith('Table / 05_Pagination'));
    const total = pager && graph.getChildren(pager.id).find((c) => c.visible && c.type === 'TEXT');
    if (!total) throw Error('缺少原稿的分页总数');
    text(total, total.text.replace(/\d+/, String(rows.length)));
  } else if (
    (kind === 'NewTestBasic' || kind === 'NewTestAdvanced') &&
    typeof e.hints?.defaultChecked === 'boolean'
  ) {
    // The counters in the source examples describe other states. Look up
    // the checkbox and border as a pair in this exact placed group. The
    // PRD determines which of those two variants seeds a new task.
    const cards = graph
      .getChildren(root.id)
      .filter((n) => n.visible && n.name.startsWith('Card View / 16_module test'));
    const checked = e.hints.defaultChecked;
    const cases = Object.values(e.caseGroups ?? {}).flat();
    const parts = cards.map((c) => {
      const title = child(graph, child(graph, c, 3, 'FRAME'), 0, 'TEXT');
      const clean = title.text.replace(/\*\s*\*/g, ' ').trim();
      if (cases.includes(clean)) text(title, clean);
      const bg = child(graph, c, 0, 'RECTANGLE');
      const icon = child(graph, c, 4, 'INSTANCE');
      let variant = graph.getNode(icon.componentId ?? '');
      for (let i = 0; i < 12 && variant?.type === 'INSTANCE'; i++)
        variant = graph.getNode(variant.componentId ?? '');
      if (!variant || !/checkboxes@(selected|normal)/.test(variant.name))
        throw Error('用例缺少已验证的复选框实例 ' + variant?.name);
      return { bg, icon, variant, selected: variant.name.endsWith('@selected') };
    });
    const example = parts.find((c) => c.selected === checked);
    if (!example) throw Error('原稿没有目标状态的用例卡片');
    for (const { bg, icon, selected } of parts) {
      if (selected === checked) continue;
      graph.swapInstanceComponent(icon.id, example.variant.id);
      if (graph.getNode(icon.id)?.componentId !== example.variant.id) throw Error('复选框切换失败');
      change(bg, { strokes: structuredClone(example.bg.strokes) });
    }
    const count = child(graph, child(graph, root, 2, 'INSTANCE'), 0, 'TEXT');
    text(count, '已选 ' + (checked ? parts.length : 0) + '/' + parts.length);
  } else if (kind === 'TemplateSettings' && typeof e.hints?.alternative === 'string') {
    // The original dropdown carries its editable example copy. Retain both
    // visible option instances and replace only the requirement's value.
    const option = [1, 0, 0, 1, 1, 0].reduce((node, index) => {
      const n = graph.getChildren(node.id)[index];
      if (!n?.visible) throw Error('缺少模板状态选项');
      return n;
    }, root);
    if (option.type !== 'TEXT') throw Error('模板状态选项类型错误');
    text(option, e.hints.alternative);
  } else if (flow) {
    const bg = child(graph, root, 0, 'RECTANGLE');
    if (dx !== 0) {
      change(bg, { width: bg.width + dx });
      for (const c of graph.getChildren(root.id).slice(1)) change(c, { x: c.x + dx / 2 });
    }
    for (const [i, label] of stepLabels(graph, root).entries()) {
      const value = e.hints?.['step' + i];
      if (typeof value === 'string' && value) text(label, value);
    }
  } else if (pager) {
    const { total, pageSize, currentPage } = e.props ?? {};
    if (
      typeof total !== 'number' ||
      typeof pageSize !== 'number' ||
      typeof currentPage !== 'number' ||
      ![total, pageSize, currentPage].every(Number.isSafeInteger) ||
      total < 0 ||
      pageSize < 1 ||
      currentPage < 1
    )
      throw Error('分页属性无效');
    const pages = Math.max(1, Math.ceil(total / pageSize));
    if (kind !== 'ServicePager' && (kind === 'DisabledPagination') !== (pages === 1))
      throw Error('分页状态与 Symbol 不匹配');
    if (currentPage > pages) throw Error('页码超出范围');
    const owner = kind === 'ServicePager' ? child(graph, root, 0, 'INSTANCE') : root;
    const nav = child(graph, owner, 2, 'INSTANCE'),
      size = child(graph, owner, 3, 'INSTANCE');
    if (dx !== 0) {
      const bg = child(graph, root, 0, kind === 'Pagination' ? 'INSTANCE' : 'GROUP');
      change(bg, { width: bg.width + dx });
      for (const c of graph.getChildren(bg.id)) if (c.width === master.width) change(c, { width: e.width });
      change(nav, { x: nav.x + dx });
      change(size, { x: size.x + dx });
    }
    const zh = e.hints?.locale === 'zh';
    text(child(graph, owner, 1, 'TEXT'), zh ? '总共 ' + total + ' 条' : 'Total ' + total + ' Records');
    text(child(graph, nav, 2, 'TEXT'), String(currentPage));
    text(child(graph, nav, 3, 'TEXT'), String(pages));
    text(child(graph, size, 1, 'TEXT'), zh ? pageSize + ' 条 / 页' : pageSize + ' per page');
  } else if (e.text) {
    const label = symbolLabel(graph, root, e);
    if (!label) throw Error('缺少 Symbol 文本插槽');
    text(label, e.text);
  }
  return root;
}

// The SVG exporter otherwise uses fontSize for every unmeasured baseline.
// For the single-line symbol slots use the original line box and the bundled
// fonts' cap height / ascender metrics. Nunito 2.0 uses 2048 units per em.
const nunitoMetrics: Record<number, { cap: number; digit: number }> = {
  400: { cap: 1429, digit: 1175 },
  500: { cap: 1433, digit: 1190 },
  600: { cap: 1436, digit: 1203 },
  700: { cap: 1442, digit: 1231 },
};
function symbolLine(node: SceneNode) {
  if (!node.text || /[\r\n]/.test(node.text)) return null;
  const { fontFamily, fontSize, text, width, height } = node;
  if (fontFamily !== 'Nunito' && fontFamily !== 'Noto Sans SC' && fontFamily !== 'PingFang SC') return null;
  const latin = fontFamily === 'Nunito' && !/\p{Script=Han}/u.test(text);
  const line = node.lineHeight?.unit === 'PIXELS' ? node.lineHeight.value : height;
  const inset =
    node.textAlignVertical === 'CENTER'
      ? (height - line) / 2
      : node.textAlignVertical === 'BOTTOM'
        ? height - line
        : 0;
  const center = inset + line / 2;
  const metrics = nunitoMetrics[node.fontWeight];
  if (latin && !metrics) return null;
  // Fixed Sketch line boxes align to the last in-box pixel. Natural
  // leading and vertically centered labels use the full content box.
  const y = latin
    ? Math.round(center + (fontSize * metrics!.cap) / 4096)
    : inset > 0 && node.textAlignVertical === 'CENTER'
      ? Math.round(center + fontSize / 2)
      : Math.round(center + (fontSize * (1.16 - 0.288)) / 2) - (node.lineHeight && line <= height ? 1 : 0);
  let x = 0;
  if (node.textAlignHorizontal !== 'LEFT') {
    // Only the fixed-width numeric and full-em Han slots are measurable
    // without shaping. Leave other alignments to the native text anchor.
    const advance =
      latin && /^[1-9]$/.test(text) ? metrics!.digit / 2048 : /^\p{Script=Han}+$/u.test(text) ? 1 : null;
    if (advance === null) return null;
    x =
      (width - Array.from(text).length * fontSize * advance) *
      (node.textAlignHorizontal === 'CENTER' ? 0.5 : 1);
  }
  return [{ start: 0, end: text.length, x, y, width }];
}

// Use the FIG coordinates for the same geometry that the SVG exporter
// selected. Two decimal places can move the edge of a small rotated icon.
function precisePaths(n: SceneNode) {
  const paths = new Map<string, string>();
  for (const geometry of [...n.fillGeometry, ...n.strokeGeometry]) {
    paths.set(geometryBlobToSVGPath(geometry.commandsBlob), geometryBlobToSVGPath(geometry.commandsBlob, 7));
  }
  if (n.vectorNetwork) {
    const precise = vectorNetworkToSVGPaths(n.vectorNetwork, 7);
    vectorNetworkToSVGPaths(n.vectorNetwork).forEach((p, i) => paths.set(p, precise[i]!));
  }
  return paths;
}

// Serialize glyph coordinates in 16.16 pixel units. SVG decimal parsing and
// a second em-to-pixel multiplication used to move edges across a Skia AA
// boundary. Quantization only affects the SVG projection.
const glyphUnits = 65536;
const outlineCommands = {
  [GeometryCommand.CLOSE]: 'Z',
  [GeometryCommand.MOVE]: 'M',
  [GeometryCommand.LINE]: 'L',
  [GeometryCommand.QUAD]: 'Q',
  [GeometryCommand.CUBIC]: 'C',
};
function glyphOutline(blob: Uint8Array, size: number, scale: number) {
  const paths: string[] = [];
  readGeometryBlob(blob, (command, coords) => {
    const units = coords.map((value) =>
      Math.round(Math.round(value * size * glyphUnits) * (scale / glyphUnits)),
    );
    paths.push(outlineCommands[command] + units.join(' '));
  });
  return paths.join('');
}

// OpenPencil numbers clips, gradients and filters from zero on every SVG
// export. A document containing several inline SVGs otherwise resolves each
// url(#clip0) against the first component, even across SVG viewport boundaries.
// Scope definitions after Sketch paint correction, never alter authored labels
// or paths. Reusing a master twice must still yield independent definitions.
function scopeDefinitions($: ReturnType<typeof load>, instance: string) {
  const defs = $('[id]');
  if (!defs.length) return;
  const prefix = 'fig_' + Buffer.from(instance).toString('base64url') + '_';
  const ids = new Map<string, string>();
  defs.each((_, node) => {
    const id = node.attribs.id!;
    ids.set(id, prefix + id);
    node.attribs.id = prefix + id;
  });
  $('[clip-path],[mask],[filter],[fill],[stroke],[style],[href],[xlink\\:href],[marker-start],[marker-mid],[marker-end]').each((_, node) => {
    for (const [key, value] of Object.entries(node.attribs)) {
      if (key === 'href' || key === 'xlink:href') {
        const target = value.startsWith('#') && ids.get(value.slice(1));
        if (target) node.attribs[key] = '#' + target;
      } else if (value.includes('url(#')) {
        node.attribs[key] = value.replace(/url\(#([\w.:-]+)\)/g, (ref, id: string) => {
          const target = ids.get(id);
          return target ? 'url(#' + target + ')' : ref;
        });
      }
    }
  });
}

function sketchPaints(
  graph: SceneGraph,
  root: SceneNode,
  svg: string,
  layers: Map<string, SceneNode>,
  instance: string,
  outlines?: SketchOutlines,
  slots?: Map<string, string>,
) {
  const base = graph.getAbsolutePosition(root.id);
  const $ = load(svg, { xml: { decodeEntities: false } }, false);
  $('svg').attr('text-rendering', 'geometricPrecision');
  $('[id^="loom"]').each((_, element) => {
    const layer = $(element);
    const n = layers.get(layer.attr('id')!);
    if (!n) return;
    layer.removeAttr('id');
    const part = slots?.get(n.id);
    if (part) layer.attr('data-loom-slot', part);
    let t = layer.attr('transform');
    if (t && n.id !== root.id) {
      if (n.x || n.y) t = t.replace(/^translate\([^)]+\)/, 'translate(' + n.x + ', ' + n.y + ')');
      if (n.rotation) {
        const pivot = getNodeRotationOrigin(n);
        t = t.replace(/rotate\([^)]+\)/, 'rotate(' + n.rotation + ', ' + pivot.x + ', ' + pivot.y + ')');
      }
      layer.attr('transform', t);
    }
    const sample = outlines?.bitmaps?.get(n.id);
    if (sample) {
      const rect = layer.filter('rect').add(layer.find('rect'));
      const id = rect.attr('fill')?.match(/^url\(#(img\d+)\)$/)?.[1];
      const pattern = id ? $('pattern[id="' + id + '"]') : undefined;
      if (!pattern || pattern.length !== 1 || pattern.children('image').length !== 1)
        throw Error('原图的图片槽位不匹配');
      const bounds = { width: String(sample.width), height: String(sample.height) };
      pattern
        .attr({ ...bounds, x: String(sample.offsetX), y: String(sample.offsetY) })
        .children('image')
        .removeAttr('transform')
        .attr({ ...bounds, href: 'data:image/png;base64,' + sample.png });
    }
    if (n.type === 'VECTOR') {
      const paths = precisePaths(n);
      layer
        .filter('path')
        .add(layer.find('path'))
        .each((_, el) => {
          const d = paths.get($(el).attr('d')!);
          if (d) $(el).attr('d', d);
          const path = $(el);
          const stroke = path.attr('stroke');
          const border = outlines?.centerStrokes?.get(n.id);
          if (
            !border ||
            !stroke ||
            stroke === 'none' ||
            path.attr('stroke-dasharray') ||
            path.attr('clip-path')
          )
            return;
          const outline = $('<path/>').attr({ d: border, fill: stroke });
          for (const a of ['opacity', 'transform']) if (path.attr(a)) outline.attr(a, path.attr(a)!);
          if (path.attr('stroke-opacity')) outline.attr('fill-opacity', path.attr('stroke-opacity')!);
          if (path.attr('fill') === 'none') path.replaceWith(outline);
          else {
            path.removeAttr('stroke stroke-width stroke-opacity stroke-linejoin stroke-linecap');
            path.after(outline);
          }
        });
    }
    if (n.type !== 'TEXT') return;
    const glyphs = usesSketchGlyphs(n) ? n.derivedTextGlyphs : shape(n);
    if (!glyphs?.length) return;
    const text = layer.filter('text').add(layer.find('text'));
    if (text.length !== 1 || !text.attr('fill') || text.attr('stroke')) return;
    const outline = $('<g/>');
    for (const attr of ['fill', 'transform', 'fill-opacity', 'opacity', 'clip-path']) {
      const value = text.attr(attr);
      if (value) outline.attr(attr, value);
    }
    // Keep a readable name for the exact FIG text. The XML reader preserves
    // the source escapes, so encode the added text node explicitly.
    outline.append(
      $('<title/>').text(n.text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')),
    );
    const position = graph.getAbsolutePosition(n.id);
    const localY = position.y - base.y;
    // A full-height label can have horizontal padding (for example a
    // status tag). Its baseline still shares the component's local origin.
    const atOrigin = localY === 0 && (position.x === base.x || n.height === root.height);
    for (const glyph of glyphs) {
      // Float32 canvas coordinates lose three fractional bits for the
      // second kilopixel of a tall component. Keep one guard bit when
      // projecting these outlines in their own SVG coordinate system.
      const scale = atOrigin || localY + Math.round(glyph.y) >= 1024 ? glyphUnits / 4 : glyphUnits;
      const d = glyphOutline(glyph.commandsBlob, glyph.fontSize ?? n.fontSize, scale);
      if (!d || d === 'Z') continue;
      // A product name and its parenthetical role can share a single Sketch
      // text layer but have different fills (e.g. the Baize console header).
      const run = n.styleRuns.find(
        (r) =>
          glyph.firstCharacter !== undefined &&
          glyph.firstCharacter >= r.start &&
          glyph.firstCharacter < r.start + r.length,
      );
      const paint = run?.style.fills?.find((f) => f.visible && f.type === 'SOLID');
      const fill =
        paint &&
        '#' +
          [paint.color.r, paint.color.g, paint.color.b]
            .map((v) =>
              Math.round(255 * v)
                .toString(16)
                .padStart(2, '0'),
            )
            .join('');
      outline.append(
        $('<path/>').attr({
          ...(fill && paint && { fill, 'fill-opacity': String(paint.opacity * paint.color.a) }),
          transform:
            'translate(' +
            glyph.x +
            ' ' +
            Math.round(glyph.y) +
            ') scale(' +
            1 / scale +
            ' ' +
            -1 / scale +
            ')',
          d,
        }),
      );
    }
    text.replaceWith(outline);
  });
  $('rect[rx] + path[clip-path][stroke]').each((_, element) => {
    const path = $(element);
    const rect = path.prev('rect');
    const id = path.attr('clip-path')?.match(/^url\(#(clip\d+)\)$/)?.[1];
    if (
      !id ||
      path.attr('fill') !== 'none' ||
      path.attr('stroke-width') !== '2' ||
      path.attr('stroke-opacity') ||
      path.attr('stroke-dasharray') ||
      path.attr('transform') ||
      rect.attr('x') ||
      rect.attr('y') ||
      rect.attr('transform') ||
      rect.attr('stroke') ||
      rect.attr('rx') !== rect.attr('ry')
    )
      return;
    const clip = $('clipPath[id="' + id + '"]');
    if (!path.attr('d') || clip.children('path').attr('d') !== path.attr('d')) return;

    // Keep the inside stroke and its original clip. A path approximation
    // of the rounded corners doesn't rasterize like CanvasKit's clipRRect.
    const shape = $('<rect/>').attr({
      width: rect.attr('width')!,
      height: rect.attr('height')!,
      rx: rect.attr('rx')!,
      ry: rect.attr('ry')!,
    });
    clip.children('path').replaceWith(shape.clone());
    shape.attr({
      fill: 'none',
      stroke: path.attr('stroke')!,
      'stroke-width': '2',
      'clip-path': path.attr('clip-path')!,
    });
    path.replaceWith(shape);
  });
  // Prefix and suffix fields have two rounded corners. An arc approximation
  // for the inner stroke clip double-blends its outside edge. Intersect a
  // native round rect with its real bounds, so the straight seam stays put.
  $('path[clip-path][stroke]').each((_, el) => {
    const path = $(el);
    const id = path.attr('clip-path')?.match(/^url\(#(clip\d+)\)$/)?.[1];
    const d = path.attr('d');
    if (
      !id ||
      !d ||
      path.attr('fill') !== 'none' ||
      path.attr('stroke-width') !== '2' ||
      path.attr('mask') ||
      path.attr('stroke-dasharray') ||
      path.attr('transform')
    )
      return;
    const clip = $('clipPath[id="' + id + '"]');
    if (clip.children().length !== 1 || clip.children('path').attr('d') !== d) return;
    const match =
      /^M0 0L([\d.]+) 0A([\d.]+) \2 0 0 1 ([\d.]+) \2L\3 ([\d.]+)A\2 \2 0 0 1 \1 ([\d.]+)L0 \5L0 0Z$/.exec(d);
    if (!match) return;
    const a = Number(match[1]),
      r = Number(match[2]),
      w = Number(match[3]),
      b = Number(match[4]),
      h = Number(match[5]);
    if (!(r > 0 && w >= r && h >= 2 * r && a + r === w && b + r === h)) return;
    const bounds = id + '_bounds';
    const box = { width: String(w), height: String(h) };
    const rect = $('<rect/>').attr({
      ...box,
      x: String(-r),
      width: String(w + r),
      rx: String(r),
      ry: String(r),
    });
    clip.children('path').replaceWith(rect);
    const mask = $('<mask/>').attr({ id: bounds, maskUnits: 'userSpaceOnUse', x: '0', y: '0', ...box });
    mask.append($('<rect/>').attr({ ...box, fill: '#ffffff' }));
    clip.after(mask);
    path.attr('mask', 'url(#' + bounds + ')');
  });
  // Sketch casts a shadow from the bounds of its unfilled rectangle.
  // OpenPencil exports the filter on an empty group with zero SourceAlpha.
  for (const layer of graph.getChildren(root.id)) {
    if (
      layer.type !== 'RECTANGLE' ||
      !layer.visible ||
      layer.fills.some((f) => f.visible) ||
      layer.strokes.some((s) => s.visible) ||
      layer.effects.length !== 1
    )
      continue;
    const effect = layer.effects[0]!;
    if (!effect.visible || effect.type !== 'DROP_SHADOW') continue;
    const group = $('g[filter]:empty').filter(
      (_, el) => $(el).attr('transform') === 'translate(' + layer.x + ', ' + layer.y + ')',
    );
    if (group.length !== 1) continue;
    const id = group.attr('filter')?.match(/^url\(#(fx\d+)\)$/)?.[1];
    if (!id) continue;
    const filter = $('filter[id="' + id + '"]');
    const alpha = filter.children('feColorMatrix[in=SourceAlpha][result=hardAlpha]');
    if (alpha.length !== 1) continue;
    const pad = Math.ceil(2 * effect.radius + Math.max(Math.abs(effect.offset.x), Math.abs(effect.offset.y)));
    const region = {
      x: String(-pad),
      y: String(-pad),
      width: String(layer.width + 2 * pad),
      height: String(layer.height + 2 * pad),
    };
    filter.attr({ filterUnits: 'userSpaceOnUse', ...region });
    alpha.replaceWith(
      $('<feFlood/>').attr({
        x: '0',
        y: '0',
        width: String(layer.width),
        height: String(layer.height),
        result: 'hardAlpha',
      }),
    );
    filter.children('feOffset,feGaussianBlur').attr(region);
    filter.children('feGaussianBlur').attr('stdDeviation', String(blurSigma(effect.radius)));
    filter.children('feComposite[in2=hardAlpha][operator=out]').attr('in2', 'SourceAlpha');
    // CanvasKit applies an 8-bit coverage mask to the paint with
    // (alpha8 * (coverage + 1)) >> 8. SVG's ordinary flood multiplies two
    // rounded opacity values instead. Apply coverage before tinting, leaving
    // the authored opacity and geometry in the FIG unchanged.
    const flood = filter.children('feFlood[flood-color]');
    const tint = filter.children('feComposite[operator=in]');
    const mask = tint.attr('in2');
    const alpha8 = Math.round(effect.color.a * 255);
    if (mask && flood.length === 1 && tint.length === 1 && alpha8 > 0 && alpha8 < 255) {
      const result = id + '_coverage';
      const slope = alpha8 / 256;
      const transfer = $('<feComponentTransfer/>').attr({ in: mask, result });
      transfer.append(
        $('<feFuncA/>').attr({
          type: 'linear',
          slope: String(slope),
          intercept: String(slope / 255),
        }),
      );
      flood.before(transfer).attr('flood-opacity', '1');
      tint.attr('in2', result);
    }
  }
  // OpenPencil paints a normal drop shadow through the coverage of the
  // source shape. The default SVG hardAlpha matrix also removes the
  // antialiased corner pixels of a rounded field. Use the same soft mask
  // and the same blur units as the canvas for single, unspread shadows.
  $('filter').each((_, element) => {
    const filter = $(element);
    const hard = filter.children('feColorMatrix[in=SourceAlpha][result=hardAlpha]');
    const blur = filter.children('feGaussianBlur');
    if (
      hard.length !== 1 ||
      blur.length !== 1 ||
      !filter.children('feComposite[in2=hardAlpha][operator=out]').length ||
      filter.children('feMorphology').length ||
      !filter.children('feBlend[in=SourceGraphic]').length
    )
      return;
    const sigma = Number(blur.attr('stdDeviation'));
    if (!Number.isFinite(sigma) || sigma <= 0) return;
    hard.remove();
    filter.children('[in=hardAlpha]').attr('in', 'SourceAlpha');
    filter.children('[in2=hardAlpha]').attr('in2', 'SourceAlpha');
    blur.attr('stdDeviation', String(blurSigma(sigma * 2)));
    const flood = filter.children('feFlood[flood-color]');
    const tint = filter.children('feComposite[operator=in]');
    const mask = tint.attr('in2');
    const alpha8 = Math.round(Number(flood.attr('flood-opacity')) * 255);
    // A compound silhouette (e.g. a popover with an arrow) already
    // carries the fractional coverage of the resolved boolean path.
    // Keep the source flood opacity without rectangle quantization.
    const target = $('g[filter="url(#' + filter.attr('id') + ')"]');
    if (target.children('path[fill-rule]').length) return;
    if (mask && flood.length === 1 && tint.length === 1 && alpha8 > 0 && alpha8 < 255) {
      const card = target.children('rect[rx]');
      // A round rect with a fractional origin is sampled between two
      // columns. Quantize mask coverage as premultiplied 8-bit alpha
      // before the outside clip, matching OpenPencil's mask blur.
      // Sketch can leave residual transforms such as 1.8e-12 at the
      // origin. Only offsets representable in our 16.16 grid matter.
      const subpixel = (value: number) => !Number.isInteger(Math.round(value * glyphUnits) / glyphUnits);
      const fractional =
        card.length === 1 &&
        (subpixel(Number(card.attr('width'))) ||
          target
            .parents('g')
            .add(target)
            .toArray()
            .some((el) =>
              subpixel(
                Number(
                  $(el)
                    .attr('transform')
                    ?.match(/translate\(([-.\de+]+)/i)?.[1] ?? 0,
                ),
              ),
            ));
      const knockout = filter.children('feComposite[in2=SourceAlpha][operator=out]');
      if (fractional && knockout.length === 1 && blur.attr('result')) {
        const coverage = filter.attr('id') + '_coverage';
        const transfer = $('<feComponentTransfer/>').attr({ in: blur.attr('result')!, result: coverage });
        const table = Array.from({ length: 256 }, (_, i) => Math.round((i * (alpha8 + 1)) / 256) / 255);
        transfer.append($('<feFuncA/>').attr({ type: 'discrete', tableValues: table.join(' ') }));
        knockout.before(transfer).attr('in', coverage);
        flood.attr('flood-opacity', '1');
        return;
      }
      // A coverage of 6 vs 7 changes an unpremultiplied corner by 30.
      // The blur and the outer knockout both quantize coverage before tint.
      // Approximate their combined truncation in mask units, leaving the
      // effect's color, opacity, blur and distance untouched in the FIG.
      const slope = alpha8 / 256;
      const result = filter.attr('id') + '_tintCoverage';
      const transfer = $('<feComponentTransfer/>').attr({ in: mask, result });
      transfer.append(
        $('<feFuncA/>').attr({
          type: 'linear',
          slope: String(slope),
          intercept: String((slope - (sigma >= 3 && Number(card.attr('rx')) > sigma * 2 ? 0 : 0.75)) / 255),
        }),
      );
      flood.before(transfer).attr('flood-opacity', '1');
      tint.attr('in2', result);
    }
  });
  scopeDefinitions($, instance);
  return $.xml();
}

// Render the restored OpenPencil tree. No independent HTML recreation of the symbol.
export function renderSymbol(
  graph: SceneGraph,
  pageId: string,
  n: SceneNode,
  booleanOutlines?: SketchOutlines,
  slots?: Map<string, string>,
  instance = n.id,
) {
  // Use the upstream layerIds option without renaming any designer layers.
  // The exported id tags are private to this projection and are stripped below.
  const layers = new Map<string, SceneNode>();
  const view: SceneGraph = Object.create(graph);
  view.getNode = (id: string) => {
    const layer = graph.getNode(id);
    if (!layer) return layer;
    const name = 'loom' + layers.size;
    layers.set(name, layer);
    return { ...layer, name };
  };
  const svg = renderNodesToSVG(view, pageId, [n.id], {
    layerIds: true,
    ...(booleanOutlines && { booleanOutlines }),
    useAbsoluteBounds: true,
    xmlDeclaration: false,
    textLayout: symbolLine,
  });
  if (!svg) throw Error('无法渲染 Sketch Symbol');
  // Preserve the family and explicitly resolve fallback in isolated SVG images.
  return sketchPaints(graph, n, svg, layers, instance, booleanOutlines, slots)
    .replaceAll('font-family="PingFang SC"', 'font-family="PingFang SC, Noto Sans SC, system-ui, sans-serif"')
    .replaceAll('font-family="Nunito"', 'font-family="Nunito, Noto Sans SC, system-ui, sans-serif"')
    .replaceAll(
      'font-family="Noto Sans SC"',
      'font-family="Noto Sans SC, PingFang SC, system-ui, sans-serif"',
    );
}

// Project only the original FIG slots. Controls inherit each designer-edited
// position and size on read. No independent control frames are drawn.
function templateFields(
  g: SceneGraph,
  root: SceneNode,
  form: FigElement,
  kind: string,
  slots: Map<string, string>,
) {
  if (kind !== 'TemplateSettings' && kind !== 'TemplateYaml') return;
  const fields: FigElement[] = [];
  function at(...path: number[]) {
    let node = root,
      x = 0,
      y = 0;
    for (const index of path) {
      const next = g.getChildren(node.id)[index];
      if (!next?.visible) throw Error('缺少可见的模板插槽 · ' + path.join('/'));
      node = next;
      x += node.x;
      y += node.y;
    }
    return { node, x, y };
  }
  const add = (
    dataKey: string,
    slot: string,
    idx: number[],
    designKey: string,
    required: boolean,
    box?: number[],
  ) => {
    const { node, x, y } = at(...idx);
    if (node.type !== 'TEXT') throw Error('表单值必须绑定到原始文字');
    slots.set(node.id, slot);
    const bounds = box ? at(...box) : { node, x, y };
    const field: FigElement = {
      kind: designKey === 'core/select' ? 'select' : 'input',
      name: dataKey,
      dataKey,
      required,
      id: form.id.slice(0, form.id.lastIndexOf('/') + 1) + 'field-' + dataKey,
      parent: form.id,
      designKey,
      text: node.text,
      x: bounds.x,
      y: bounds.y,
      width: bounds.node.width,
      height: bounds.node.height,
      radius: 0,
      fill: 'transparent',
      fontSize: node.fontSize,
      fontWeight: node.fontWeight,
      color: slot === 'yaml' ? '#ffffff' : '#333333',
      hints: { slot },
    };
    Object.assign(field, bindDce6(field));
    fields.push(field);
    return field;
  };
  if (kind === 'TemplateYaml') {
    const yaml = add('YAML', 'yaml', [1, 0, 0, 4], 'extend/code-editor', true);
    // Use the editor content from this exact revision. A selected business
    // record may replace it during playback, never during the initial render.
    yaml.initialValue = yaml.text;
    return fields;
  }
  add('模板名称', 'name', [1, 2, 1, 1], 'core/input', true);
  add('描述', 'description', [1, 1, 1, 1], 'core/input', false);
  const select = add('模板状态', 'status', [1, 0, 2, 0], 'core/select', true, [1, 0, 1, 0]);
  slots.set(at(1, 0, 1, 0, 1).node.id, 'status-underlay');
  const menu = at(1, 0, 0);
  slots.set(menu.node.id, 'options');
  select.options = [2, 1].map((i) => at(1, 0, 0, i, 1, 0).node.text);
  select.hints = {
    ...select.hints,
    menuX: menu.x,
    menuY: menu.y,
    menuWidth: menu.node.width,
    menuHeight: menu.node.height,
  };
  return fields;
}

export function nativeProjection(
  graph: SceneGraph,
  pageId: string,
  n: SceneNode,
  e: FigElement,
  booleanOutlines?: SketchOutlines,
) {
  const kind = nativeKind(e);
  if (!kind) return {};
  const slots = new Map<string, string>();
  const tableView = e.hints?.resourceGrid
    ? resourceProjection(graph, n, e, slots, bindDce6)
    : kind === 'ModelTests' || kind === 'ServiceTests'
      ? tableProjection(graph, n, e, slots, bindDce6)
      : undefined;
  let fields =
    tableView?.fields ??
    (e.hints?.recordRole?recordProjection(n,e,slotProjection(graph,n,e,slots,bindDce6)):undefined) ??
    (e.hints?.section
      ? formProjection(graph, n, e, kind, slotProjection(graph, n, e, slots, bindDce6))
      : undefined) ??
    podProjection(graph, n, e, kind, slots, bindDce6) ??
    collectionProjection(graph, n, e, kind, slots, bindDce6) ??
    templateFields(graph, n, e, kind, slots);
  if (e.hints?.testTitle) {
    const crumb = crumbs(graph, n).at(-1);
    const heading = visibleDescendants(graph, n).find((item) => item.node.id === crumb?.node.id);
    if (heading) {
      const context = slotProjection(graph, n, e, slots, bindDce6);
      context.add('task-name', heading, { kind: 'text', name: '任务名称', hints: { testValue: true } });
      fields = [...(fields ?? []), ...context.fields];
    }
  }
  // The title and the context block are separate components. In playback
  // both display the service selected on the originating list.
  if (!e.hints?.recordRole && (kind === 'ServiceTitle' || (kind === 'Sidebar' && e.hints?.level === 'detail'))) {
    const prefix = kind === 'ServiceTitle' ? '模型服务：' : '';
    const at = visibleDescendants(graph, n).find(
      ({ node }) => node.type === 'TEXT' && (prefix ? node.text.startsWith(prefix) : node.name === 'Text'),
    );
    if (at) {
      const context = slotProjection(graph, n, e, slots, bindDce6);
      context.add(kind + '-object', at, {
        kind: 'text',
        name: '服务名称',
        hints: { serviceData: true, prefix },
      });
      fields = [...(fields ?? []), ...context.fields];
    }
  }
  const svg = renderSymbol(graph, pageId, n, booleanOutlines, slots, e.id);
  const controls: NonNullable<FigElement['nativePreview']>['controls'] = [];
  if (kind === 'StepFooter' || e.hints?.section === 'Footer') {
    const actions = footerActions(graph, sectionFooter(graph, n, e));
    for (const [index, { button, label, x, y }] of actions.entries()) {
      const primary = index === actions.length - 1;
      const link = primary ? undefined : e.links?.[index];
      controls.push({
        action: primary ? 'activate' : 'navigate',
        x,
        y,
        width: button.width,
        height: button.height,
        ...(link ? { link: { ...link, label: label.text } } : {}),
        disabled: !primary && !link,
      });
    }
  } else if (kind === 'Sidebar') {
    for (const { node, x, y } of visibleDescendants(graph, n)) {
      if (node.type !== 'INSTANCE' || !node.componentId) continue;
      const master = graph.getNode(node.componentId);
      if (!master || !/^Nav \/ 0[123]_/.test(master.name)) continue;
      const label = visibleDescendants(graph, node)
        .find((t) => t.node.type === 'TEXT' && t.node.name === 'Title')
        ?.node.text.trim();
      if (!label || x < 0 || y < 0 || y + node.height > n.height) continue;
      const link = e.links?.find((a) => a.label === label);
      controls.push({
        action: 'navigate',
        link: link ?? { label },
        x,
        y,
        width: node.width,
        height: node.height,
        selected: /(?:^|[-_@])selected$/i.test(master.name) && !/(?:no|un)[-_]?selected$/i.test(master.name),
        disabled: !link || /disabled/i.test(master.name),
      });
    }
    controls.sort((a, b) => a.y - b.y);
  } else if (
    kind === 'ResourceMenu' ||
    kind === 'ConfigurationMenu' ||
    kind === 'ActionMenu' ||
    kind === 'ServiceActions' ||
    kind === 'ServiceSecondary'
  ) {
    const items = visibleDescendants(graph, n)
      .filter(({ node }) => node.type === 'INSTANCE' && node.name.startsWith('Dropdown List / 20_Option /'))
      .sort((a, b) => a.y - b.y);
    if (!items.length || items.length !== e.links?.length) throw Error('任务操作与原稿可见选项数量不一致');
    for (const [index, { node, x, y }] of items.entries()) {
      const text = visibleDescendants(graph, node).find((s) => s.node.type === 'TEXT')?.node.text;
      const link = e.links[index]!;
      controls.push({
        action: 'activate',
        link: { ...link, label: text || link.label },
        disabled: !link.command && !link.target && !link.destination,
        x,
        y,
        width: node.width,
        height: node.height,
      });
    }
  } else if (kind === 'CreateTitle' || kind === 'Breadcrumb' || kind === 'ServiceTitle') {
    const slot =
      kind === 'CreateTitle'
        ? graph.getChildren(n.id)[1]
        : visibleDescendants(graph, n).find((c) => c.node.name.startsWith('PageTitle / 03_'))?.node;
    const serviceMenu = e.links?.find((a) => a.command === 'actions');
    if (serviceMenu) {
      const more = visibleDescendants(graph, n).find(
        ({ node }) =>
          /^Button \/ 16_more/i.test(node.name) ||
          (node.name.startsWith('Button / 01_Big / 02_Secondary') &&
            graph.getChildren(node.id).some((c) => c.visible && c.name.includes('03_more_horizon'))),
      );
      if (!more) throw Error('原稿标题缺少操作菜单入口');
      controls.push({
        action: 'activate',
        link: serviceMenu,
        x: more.x,
        y: more.y,
        width: more.node.width,
        height: more.node.height,
      });
    }
    const back = e.links?.find((a) => a.label === '返回');
    if (slot?.visible && back)
      controls.push({
        action: 'navigate',
        link: back,
        x: slot.x,
        y: slot.y,
        width: kind === 'CreateTitle' ? slot.width : (crumbs(graph, n)[0]?.node.width ?? slot.width),
        height: slot.height,
      });
  }
  if (kind === 'Pagination' || kind === 'DisabledPagination') {
    const nav = child(graph, n, 2, 'INSTANCE');
    for (const [i, action] of [
      [4, 'previous'],
      [5, 'next'],
    ] as const) {
      const icon = child(graph, nav, i, 'INSTANCE');
      controls.push({ action, x: nav.x + icon.x, y: nav.y, width: icon.width, height: nav.height });
    }
    const size = child(graph, n, 3, 'INSTANCE');
    controls.push({ action: 'size', x: size.x, y: size.y, width: size.width, height: size.height });
  }
  return {
    nativePreview: {
      svg,
      controls,
      ...(fields ? { fields } : {}),
      ...(kind === 'StepFlow' ? { steps: stepLabels(graph, n).map((label) => label.text) } : {}),
      ...(kind === 'HistoryColumns'
        ? {
            columns: (fields ?? []).map((col, i) => ({
              id: 'column' + i,
              header: col.name,
              defaultWidth: col.width,
            })),
          }
        : {}),
      ...(kind === 'Table' ? { columns: tableColumns(graph, n) } : {}),
      ...(tableView ? { columns: tableView.columns } : {}),
    },
  };
}
