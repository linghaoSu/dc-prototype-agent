import { groupPages } from '@open-design/contracts';
import type { FigElement, FigGroup, FigProgram, FigSceneOrigin, FigScreen } from '@open-design/contracts';
import { placedObject } from './sketch-placements.js';
import { boardBackground, type SketchSource } from './sketch-source.js';
import type { sampleInventory } from './sample-inventory.js';
import { fitToolbar } from './toolbar-layout.js';

type Inventory = Awaited<ReturnType<typeof sampleInventory>>;
// Slot ordinals are scoped to a single verified source, never arbitrary node IDs.
export function resolveSlot(inventory: Inventory, key: string) {
  if (typeof key !== 'string' || !/^\d+\.\d+$/.test(key)) throw Error('无效的组件引用');
  const [b, p] = key.split('.').map(Number);
  const sample = inventory.samples[b!];
  const source = sample && !sample.unavailable && inventory.sources.get(sample.board);
  const part = source && source.parts[p!];
  if (!source || !part || part.label !== sample?.parts[p!]?.label) throw Error('请重新选择原稿位置 ' + key);
  return { source, ...part };
}
const bindings = new Map(
  Object.entries({
    全局顶栏: 'bar',
    整栏导航: 'sidebar',
    普通页标题: 'heading',
    面包屑: 'heading',
    返回式页标题: 'heading',
    标准表格: 'table',
    可折叠说明: 'help',
    表单容器: 'surface',
    单行输入: 'input',
    取消与提交: 'submit',
    键值摘要: 'summary',
  }),
);
export function executeProgram(
  source: SketchSource,
  inventory: Inventory,
  g: FigGroup,
  title: string,
  program?: FigProgram,
): FigScreen[] {
  if (
    !program ||
    program.sourceDigest !== source.sha256 ||
    !Array.isArray(program.pages) ||
    !program.pages.length
  )
    throw Error('请基于当前 Sketch 目录重新生成实例操作');
  const active = g.pages.filter((p) => !p.later);
  const columns = g.visible ?? g.columns;
  const rows = g.rows.map((row) => columns.map((c) => row[g.columns.indexOf(c)]!));
  const key = (name: string) => 'field' + columns.indexOf(name);
  if (columns.length < 2 || !rows.length) throw Error(g.name + ' · 请确认展示列和示例数据');
  const destinations = new Map(groupPages(g).map((p) => [p.page.name, p]));
  const result: FigScreen[] = [];
  for (const { page, view, id } of groupPages(g)) {
    const entry = active.find((p) => p.role === 'list')?.name;

    const ops = program.pages.filter((p) => p.name === page.name);
    const nodes = ops[0]?.nodes;
    if (ops.length !== 1 || !Array.isArray(nodes) || !nodes.length || result.some((s) => s.id === id))
      throw Error(page.name + ' · 请核对页面实例清单');
    const items = nodes.map((op) => ({ ...resolveSlot(inventory, op.slot), op }));
    const body = items.find(
      (i) => i.label === { list: '标准表格', create: '表单容器', detail: '键值摘要' }[view],
    )?.source;
    const nav = items.find((i) => i.label === '整栏导航')?.source.sample.navigation;
    if (!body || nav?.depth !== 'product' || nav.workspace !== (g.workspace ? 'selector' : 'none'))
      throw Error(page.name + ' · 请核对主体组件和导航范围');
    const { width, patterns, board } = body.sample;
    let height = body.sample.height;
    const origin: FigSceneOrigin = {
      sourceDigest: source.sha256,
      page: body.page,
      width,
      height,
      patterns,
      navigation: nav,
      placements: [],
    };
    const elements: FigElement[] = [];
    const flow = {
      view,
      key: 'field0',
      filters: (g.filters ?? []).map(key),
      ...(g.search ? { search: key(g.search) } : {}),
      defaults: Object.fromEntries(rows[0]!.map((v, i) => ['field' + i, v])),
    };
    let input = 0,
      top: number | undefined;
    const roles = new Set<string>();
    for (const {
      entry: { item, slot },
      label,
      op,
      source: from,
    } of items) {
      const binding = bindings.get(label);
      if (
        !binding ||
        (typeof op.caption !== 'undefined' && (typeof op.caption !== 'string' || op.caption.length > 120))
      )
        throw Error(page.name + ' · 不支持的实例或文案 ' + label);
      const role = binding === 'input' ? 'input-' + input++ : binding;
      if (roles.has(role)) throw Error(page.name + ' · 重复实例 ' + label);
      roles.add(role);
      const hints: NonNullable<FigElement['hints']> = { recordRole: role };
      const seed: FigElement = {
        id: id + '/' + role,
        name: label,
        kind: 'panel',
        text: '',
        x: slot.x,
        y: slot.y,
        width: slot.width,
        height: slot.height,
        fontSize: 13,
        fontWeight: 400,
        color: '#333333',
        fill: 'transparent',
        radius: 0,
      };
      const node = placedObject(slot, item, role, seed, origin, hints);
      if (from !== body) origin.placements.at(-1)!.sourceBoard = from.sample.board;
      const bind = (values: typeof hints) => Object.assign(node.hints!, values);
      if (role === 'bar') node.width = width;
      if (role === 'sidebar') {
        node.height = height - node.y;
        bind({
          level: 'product',
          scope: nav.workspace,
          product: title,
          ...(g.workspace ? { workspace: g.workspace } : {}),
        });
      }
      if (role === 'heading') {
        node.name = node.text = page.name;
        node.width = width - node.x;
        bind({
          heading: true,
          type: view === 'list' ? '2nd' : '3rd',
          ...(view === 'detail' ? { prefix: g.name } : {}),
        });
        if (view !== 'list' && entry) {
          if (!op.target || destinations.get(op.target)?.view !== 'list')
            throw Error(page.name + ' · 缺少返回目标');
          node.links = [{ label: '返回', target: 'list' }];
        }
      }
      if (role === 'help') bind({ caption: g.name, description: op.caption || page.purpose });
      if (role === 'table') {
        const { toolbar, grid } = from.sample;
        const filters = g.filters ?? [];
        if (!toolbar || !grid || grid.rows < rows.length)
          throw Error(page.name + ' · 选定样板的示例行不足，请调整示例行数');
        const create = groupPages(g).find((p) => p.id === 'create')?.page;
        const caption = create && (op.caption || create.name);
        const layout = fitToolbar(toolbar, filters, !!g.search, caption);
        if (layout.missing) throw Error(page.name + ' · 工具栏宽度不足');
        bind({
          compact: toolbar.compact,
          selectWidth: toolbar.selectWidth,
          labelGap: toolbar.labelGap,
          filterGap: toolbar.gap,
          ...(caption ? { create: caption, primaryWidth: layout.primaryWidth } : {}),
          ...(g.search ? { search: g.search, searchWidth: layout.searchWidth } : {}),
        });
        filters.forEach((f, i) =>
          bind({
            ['filterLabel' + i]: f,
            ['filterKey' + i]: key(f),
            ['filterTextWidth' + i]: layout.labels[i]!,
          }),
        );
        node.dataset = { headers: JSON.stringify(columns), rows: JSON.stringify(rows) };
        node.links = [];
        if (op.target) {
          if (destinations.get(op.target)?.view !== 'detail') throw Error('请核对表格详情目标');
          node.links.push({ label: '详情', target: destinations.get(op.target)!.id });
        }
        if (caption) node.links.push({ label: caption, target: 'create' });
      }
      if (binding === 'input') {
        if (!op.field || !(page.fields ?? g.columns).includes(op.field))
          throw Error('表单字段不在锁定范围内');
        node.name = op.field;
        node.required = op.field === columns[0];
        node.initialValue = '';
        node.dataKey = columns.includes(op.field) ? key(op.field) : 'field' + (columns.length + input);
        node.y = top ?? node.y;
        top = node.y + node.height;
        bind({ label: op.field, unique: node.required });
      }
      if (role === 'submit') {
        bind({ section: 'Footer' });
        node.action = 'submit';
        node.text = node.name = op.caption || page.name;
        node.y = height - node.height;
        node.links = [{ label: '取消', target: 'list' }];
      }
      if (role === 'summary') {
        node.dataset = { headers: JSON.stringify(columns), values: JSON.stringify(rows[0]) };
        node.height = Math.min(node.height, height - node.y);
      }
      elements.push(node);
    }
    for (const required of ['bar', 'sidebar', 'heading', ...(view === 'create' ? ['input-0', 'submit'] : [])])
      if (!roles.has(required)) throw Error(page.name + ' · 缺少实例 ' + required);
    const surface = elements.find((e) => e.hints?.recordRole === 'surface');
    const submit = elements.find((e) => e.action === 'submit');
    if (surface && submit) {
      submit.y = Math.max(submit.y, top ?? 0);
      height = submit.y + submit.height;
      surface.height = submit.y - surface.y;
      const rail = elements.find((e) => e.hints?.recordRole === 'sidebar');
      if (rail) rail.height = height - rail.y;
    }
    result.push({
      id,
      name: page.name,
      width,
      height,
      background: boardBackground(body.layer),
      elements,
      scene: { board, origin, terms: items.map((i) => i.label), records: { ...flow, view } },
    });
  }
  if (!result.length) throw Error(g.name + ' · 尚无可执行页面');
  return result;
}
