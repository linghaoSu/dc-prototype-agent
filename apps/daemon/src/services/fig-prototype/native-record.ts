import type { SceneGraph, SceneNode } from '@open-pencil/scene-graph';
import type { FigElement } from '@open-design/contracts';
import type { slotProjection } from './native-table.js';

const layoutModule = new URL(
  import.meta.url.endsWith('.ts') ? './toolbar-layout.ts' : './toolbar-layout.js',
  import.meta.url,
);
const { sizeToolbarFilters }: typeof import('./toolbar-layout.js') = await import(layoutModule.href);
export { sizeToolbarFilters };

type Change = (node: SceneNode, patch: Partial<SceneNode>) => void;
function tree(graph: SceneGraph) {
  const children = (node: SceneNode) => graph.getChildren(node.id).filter((n) => n.visible && n.opacity > 0);
  function all(n: SceneNode): SceneNode[] {
    return children(n).flatMap((c) => [c, ...all(c)]);
  }
  function must(node: SceneNode | undefined, what: string) {
    if (!node) throw Error('原稿缺少可见的' + what);
    return node;
  }
  function part(node: SceneNode, what: string) {
    return must(
      children(node).find((n) => n.name.startsWith(what)),
      what,
    );
  }
  function label(node: SceneNode, name?: string) {
    return must(
      all(node).find((n) => n.type === 'TEXT' && (!name || n.name === name)),
      name ?? '文字',
    );
  }
  return { children, all, must, part, label };
}

// A FIG instance can override master slots but cannot add children to them.
// Derive a local component first so every repeated cell has its own address.
export function recordMaster(graph: SceneGraph, master: SceneNode, e: FigElement) {
  const role = e.hints?.recordRole;
  if (role !== 'table' && role !== 'summary') return master;
  const count = (JSON.parse(e.dataset!.headers!) as string[]).length;
  const { children, all, part, must } = tree(graph);
  const cells = (n: SceneNode) =>
    children(n).filter((c) => c.type === 'INSTANCE' && all(c).some((x) => x.type === 'TEXT'));
  const attrs = (n: SceneNode) => children(n).filter((c) => c.name.startsWith('Card / Data'));
  const capacity =
    role === 'table' ? cells(part(master, 'header')).length : attrs(part(master, 'Card / basic info')).length;
  const filters = Object.keys(e.hints ?? {}).filter((k) => /^filterLabel[0-9]+$/.test(k)).length;
  if (count < capacity && filters <= 2) return master;
  const copy = must(
    graph.cloneTree(master.id, master.parentId!, {
      name: master.name + ' · ' + count + ' × ' + e.id,
      y: master.y + master.height + 80,
    }) ?? undefined,
    '派生组件',
  );
  if (role === 'table') {
    if (filters > 2) {
      const slot = part(copy, 'Toolbar /');
      const definition =
        slot.type === 'INSTANCE' ? must(graph.getNode(slot.componentId!) ?? undefined, '工具栏母版') : slot;
      const toolbar =
        definition === slot
          ? slot
          : must(
              graph.cloneTree(definition.id, definition.parentId!, {
                name: definition.name + ' · ' + filters,
                y: definition.y + definition.height + 80,
              }) ?? undefined,
              '派生工具栏',
            );
      const stack = must(
        children(toolbar).find((n) => children(n).some((c) => c.name.startsWith('label-select'))),
        '筛选组',
      );
      const items = children(stack).filter((c) => /^label-select(-[0-9]+)?$/.test(c.name));
      const ref = items.at(-1)!;
      for (let i = items.length; i < filters; i++)
        must(
          graph.cloneTree(ref.id, stack.id, { name: 'label-select-' + (i + 1), x: stack.width + i }) ??
            undefined,
          '筛选控件',
        );
      if (slot !== toolbar) {
        const name = slot.name;
        graph.swapInstanceComponent(slot.id, toolbar.id);
        graph.updateNode(slot.id, { name });
      }
    }
    for (const parent of [part(copy, 'header'), ...children(copy).filter((c) => /^row/i.test(c.name))]) {
      const pool = cells(parent).filter((c) => !children(c).some((n) => n.name.includes('status-dot')));
      const prototype = must(pool[1] ?? pool[0], '文字单元格');
      for (let i = pool.length; i < count; i++)
        must(graph.cloneTree(prototype.id, parent.id, { x: parent.width + i }) ?? undefined, '表格列');
    }
  } else {
    const slot = part(copy, 'Card / basic info');
    const definition =
      slot.type === 'INSTANCE' ? must(graph.getNode(slot.componentId!) ?? undefined, '摘要卡片母版') : slot;
    const card =
      definition === slot
        ? slot
        : must(
            graph.cloneTree(definition.id, definition.parentId!, {
              name: definition.name + ' · ' + count,
              y: definition.y + definition.height + 80,
            }) ?? undefined,
            '派生摘要卡片',
          );
    const items = attrs(card).sort((a, b) => a.x - b.x);
    if (!items.length) throw Error('原稿缺少属性实例');
    const step = Math.max(...items.map((a) => a.height)) + 8;
    for (let i = items.length; i < count; i++) {
      const ref = items[i % items.length]!;
      must(
        graph.cloneTree(ref.id, card.id, { y: ref.y + step * Math.floor(i / items.length) }) ?? undefined,
        '键值实例',
      );
    }
    graph.updateNode(card.id, { height: card.height + step * (Math.ceil(count / items.length) - 1) });
    if (slot !== card) {
      graph.swapInstanceComponent(slot.id, card.id);
      graph.updateNode(slot.id, { height: card.height, name: 'Card / basic info' });
    }
  }
  return copy;
}

// Use source instance widths where possible. Wide tables reuse the original cell masters.
export function allocateColumns(headers: string[], records: string[][], available: number) {
  const measure = (value: string) =>
    Array.from(value).reduce((n, c) => n + (c.codePointAt(0)! > 255 ? 13 : 7), 0);
  const min = headers.map((h) => Math.max(72, measure(h) + 28));
  const weights = min.map(
    (w, i) => Math.max(w, ...records.map((r) => Math.min(280, measure(r[i] ?? '') + 24))) - w + 1,
  );
  const extra = Math.max(0, available - min.reduce((a, b) => a + b, 0));
  const total = weights.reduce((a, b) => a + b, 0);
  let used = 0;
  return min.map((m, i) => {
    const share = i === min.length - 1 ? extra - used : Math.floor((extra * weights[i]!) / total);
    used += share;
    return m + share;
  });
}

export function fillRecord(graph: SceneGraph, root: SceneNode, e: FigElement, change: Change) {
  const { children, all, must, part, label } = tree(graph);
  const hints = e.hints!,
    role = String(hints.recordRole);
  const text = (node: SceneNode, value: string) => change(node, { text: value });
  const omit = (node: SceneNode) => change(node, { visible: false });
  if (role === 'sidebar') {
    const entries = children(root).filter((n) => n.name.startsWith('Nav / 0'));
    const selected = must(
      entries.find((n) => {
        let master = n.componentId ? graph.getNode(n.componentId) : undefined;
        for (let depth = 0; depth < 12 && master?.type === 'INSTANCE' && master.componentId; depth++)
          master = graph.getNode(master.componentId);
        return master?.type === 'COMPONENT' && /@\d+_opened-selected$/.test(master.name);
      }),
      '选中导航项',
    );
    const available = entries.filter((n) => n !== selected);
    let y = Math.min(...entries.map((n) => n.y));
    const links = e.links!;
    const active = links.find((l) => l.target === hints.activeList) ?? links[0]!;
    const visible = links.slice(0, entries.length);
    if (!visible.includes(active)) visible[visible.length - 1] = active;
    for (const item of visible) {
      const entry = item === active ? selected : available.shift()!;
      change(entry, { y });
      text(label(entry, 'Title'), item.label);
      y += entry.height;
    }
    for (const n of available) omit(n);
    const header = part(root, 'Nav / Header');
    const product = must(
      all(header).find((n) => n.type === 'TEXT' && n.name !== 'Workspace-01'),
      '产品名',
    );
    text(product, String(hints.product));
  } else if (role === 'help') {
    text(label(root, 'Title'), String(hints.caption));
    text(label(root, 'Content Details'), String(hints.description));
  } else if (role === 'table') {
    const headers = JSON.parse(e.dataset!.headers!) as string[];
    const records = JSON.parse(e.dataset!.rows!) as string[][];
    const header = part(root, 'header');
    const toolbar = part(root, 'Toolbar /');
    const pager = part(root, 'Table / 05_Pagination');
    const surface = must(
      children(root).find((c) => c.type === 'RECTANGLE'),
      '原始表格背景',
    );
    const rows = children(root)
      .filter((n) => /^row/i.test(n.name))
      .sort((a, b) => a.y - b.y);
    const start = rows[0]!.y;
    const cells = (parent: SceneNode) =>
      children(parent)
        .filter((c) => c.type === 'INSTANCE' && all(c).some((n) => n.type === 'TEXT'))
        .sort((a, b) => a.x - b.x);
    const headings = cells(header);
    const dot = (cell: SceneNode) => children(cell).find((n) => n.name.includes('status-dot'));
    if (records.length > rows.length) throw Error('示例行超出原稿首屏，请减少示例数据');
    const left = headings[0]!.x;
    const end = header.width;
    const wide = headers.length >= headings.length;
    const spare = end - left - headings.slice(0, headers.length).reduce((w, c) => w + c.width, 0);
    const widths = wide ? allocateColumns(headers, records, end - left) : [];
    let x = left;
    const boxes = headings.slice(0, headers.length).map((c, i) => {
      const width =
        widths[i] ?? (i === headers.length - 1 ? end - x : c.width + Math.floor(spare / headers.length));
      const box = { x, width };
      x += width;
      return box;
    });
    if (x > end) {
      for (const n of [header, ...rows, surface, root]) change(n, { width: n.width + x - end });
    }
    function put(cell: SceneNode, i: number, value: string) {
      const box = boxes[i]!;
      const content = label(cell);
      change(content, { text: value, width: Math.max(1, content.width + box.width - cell.width) });
      for (const divider of children(cell).filter(
        (n) => n.type === 'VECTOR' && n.x + n.width === cell.width,
      )) {
        if (i === headers.length - 1) omit(divider);
        else change(divider, { x: box.width - divider.width });
      }
      change(cell, box);
    }
    headings.forEach((cell, i) => (i >= headers.length ? omit(cell) : put(cell, i, headers[i]!)));
    const status = Number(hints.statusIndex);
    const slots = rows.map((row) => {
      const items = cells(row);
      return { row, items, indicator: items.find(dot) };
    });
    // Rows are finite, their nested Symbol masters are reusable. Resolve
    // the mapping before overriding any labels or consuming any rows.
    const indicators = slots.flatMap(({ indicator }) => {
      const icon = indicator && dot(indicator);
      if (!indicator || !icon) return [];
      let master = graph.getNode(icon.componentId ?? '');
      for (let depth = 0; master?.type === 'INSTANCE' && depth < 12; depth++)
        master = graph.getNode(master.componentId ?? '');
      if (master?.type !== 'COMPONENT' || !master.name.includes('status-dot'))
        throw Error('表格状态缺少原始状态 Symbol');
      return [{ indicator, icon, master, value: label(indicator).text }];
    });
    const variants = new Map<string, (typeof indicators)[number]>();
    for (const row of records) {
      const value = row[status];
      if (!value || variants.has(value)) continue;
      const tone = /^(?:已撤|已取消|已停|关闭|过期|暂停)/.test(value)
        ? 'grey'
        : /失败|错误|异常|不可用/.test(value)
          ? 'red'
          : /^已|成功|可用|正常/.test(value)
            ? 'green'
            : 'yellow';
      const source =
        indicators.find((item) => item.value === value) ??
        indicators.find((item) => item.master.name.endsWith('_' + tone));
      if (!source) throw Error('表格缺少与「' + value + '」匹配的原始状态变体');
      variants.set(value, source);
    }
    for (const [i, values] of records.entries()) {
      const variant = variants.get(values[status] ?? '');
      const { row, items, indicator } = slots.shift()!;
      if (variant) {
        const target = indicators.find((item) => item.indicator === indicator);
        if (!target) throw Error('原稿缺少可用的表格状态位');
        if (target.master.id !== variant.master.id) {
          graph.swapInstanceComponent(target.icon.id, variant.master.id);
          if (graph.getNode(target.icon.id)?.componentId !== variant.master.id)
            throw Error('表格状态变体切换失败');
        }
      }
      change(row, { y: start + i * row.height });
      for (const item of children(row)) if (item.name.startsWith('Action Icon /')) omit(item);
      const pool = items.filter((c) => c !== indicator);

      for (const [j, word] of values.entries()) {
        const k = pool.findIndex((c) => !dot(c));
        const cell = j === status ? indicator : pool.splice(Math.max(0, k), 1)[0];
        if (!cell) throw Error('所选列缺少对应内容插槽');
        if (j !== status && dot(cell)) {
          omit(dot(cell)!);
          const l = label(cell);
          change(l, { x: label(headings[j]!).x, width: cell.width - 2 * label(headings[j]!).x });
        }
        put(cell, j, word);
      }
      if (indicator && !Number.isFinite(status)) omit(indicator);
      pool.forEach(omit);
    }
    for (const rest of slots) omit(rest.row);
    change(pager, { y: start + rows[0]!.height * records.length });
    change(surface, { height: pager.y + pager.height });
    change(root, { height: surface.height });
    text(label(pager), '共 ' + records.length + ' 条');
    text(label(pager, '10 per page'), '10 条 / 页');
    const cta = part(toolbar, 'CTA');
    const button = must(
      children(cta).find((n) => n.name.startsWith('Button / 01_Big')),
      '主操作',
    );
    if (!hints.create) {
      const width = Math.max(
        ...children(cta)
          .filter((n) => n !== button)
          .map((n) => n.x + n.width),
      );
      if (!Number.isFinite(width) || width <= 0 || width > cta.width) throw Error('无法核实原始工具栏操作区');
      omit(button);
      change(cta, { x: cta.x + cta.width - width, width });
    }
    sizeToolbarFilters(graph, toolbar, change, hints);
  } else if (role === 'surface') {
    change(root, { height: e.height });
    change(part(root, 'Bg'), { height: e.height });
  } else if (role.startsWith('input-')) {
    text(label(root, 'Label'), e.name);
    if (!e.required) omit(label(root, 'red*'));
    text(label(root, 'Text'), e.initialValue || (e.options ? '请选择' : '请输入') + e.name);
  } else if (role === 'summary') {
    const headers = JSON.parse(e.dataset!.headers!) as string[];
    const values = JSON.parse(e.dataset!.values!) as string[];
    const card = part(root, 'Card / basic info');
    for (const group of children(root)) if (group !== card) omit(group);
    change(root, { height: card.height });
    const attrs = children(card)
      .filter((n) => n.name.startsWith('Card / Data'))
      .sort((a, b) => a.y - b.y || a.x - b.x);
    if (!attrs.length) throw Error('原稿缺少属性实例');
    for (const [i, attr] of attrs.entries()) {
      if (!headers[i]) {
        omit(attr);
        continue;
      }
      text(label(attr, 'Label'), headers[i]!);
      text(label(attr, 'Value'), values[i] ?? '—');
    }
  } else if (role === 'confirm') {
    text(label(root, 'Title'), String(hints.caption));
    const caption = String(hints.caption).replace(/^确认/, '');
    const example = hints.recordExample ? '「' + hints.recordExample + '」' : '';
    text(
      label(root, 'text-detail'),
      '确认' + caption + example + '？状态将从「' + hints.from + '」变为「' + hints.to + '」。',
    );
  }
}

// Re-read interaction geometry and values from the saved instance. User
// edits and the web player therefore refer to the very same descendants.
export function recordProjection(
  root: SceneNode,
  element: FigElement,
  projection: ReturnType<typeof slotProjection>,
) {
  const role = String(element.hints?.recordRole);
  const { add, fields, all, children } = projection;
  const parent = { node: root, x: 0, y: 0 };
  const slots = all(parent);
  if (role.startsWith('input-')) {
    const label = slots.find((s) => s.node.type === 'TEXT' && s.node.name === 'Label');
    const input = slots.find((s) => s.node.type === 'INSTANCE' && s.node.name.startsWith('Input /'));
    const value = input && children(input).find((s) => s.node.type === 'TEXT' && s.node.name === 'Text');
    if (!label || !input || !value || !element.dataKey) throw Error('表单组件缺少标签、输入区或字段绑定');
    const name = label.node.text;
    const initialValue = element.initialValue ? value.node.text : '';
    const options = element.options;
    add(
      'value',
      input,
      {
        kind: options ? 'select' : 'input',
        name,
        dataKey: element.dataKey,
        initialValue,
        required: slots.some((s) => s.node.name === 'red*'),
        ...(options ? { options: [...new Set([...(initialValue ? [initialValue] : []), ...options])] } : {}),
        designKey: options ? 'core/select' : 'core/input',
        hints: {
          inset: value.x - input.x,
          unique: !!element.hints?.unique,
          recordField: true,
          ...(typeof element.hints?.maxLength === 'number' ? { maxLength: element.hints.maxLength } : {}),
        },
      },
      value,
    );
    return fields;
  }
  if (role === 'summary') {
    const entries = slots
      .filter((n) => n.node.name.startsWith('Card / Data / 01_key'))
      .sort((a, b) => a.y - b.y || a.x - b.x);
    for (const [i, entry] of entries.entries()) {
      const label = all(entry).find((s) => s.node.type === 'TEXT' && s.node.name === 'Label');
      const value = all(entry).find((s) => s.node.type === 'TEXT' && s.node.name === 'Value');
      if (!label || !value) throw Error('属性卡片缺少可见键值对');
      add('value-' + i, value, {
        kind: 'text',
        name: label.node.text,
        dataKey: 'field' + i,
        hints: { recordValue: true },
      });
    }
    if (!entries.length) throw Error('没有可见的原稿属性位');
    return fields;
  }
  if (role === 'heading' && element.hints?.trigger) {
    const button = slots.find((s) => s.node.type === 'INSTANCE' && s.node.name.startsWith('Button / 01_Big'));
    const caption = button && children(button).find((n) => n.node.type === 'TEXT');
    if (!button || !caption) throw Error('缺少标题操作按钮');
    add(
      'trigger',
      button,
      {
        kind: 'button',
        name: caption.node.text,
        command: 'changeStatus',
        designKey: 'core/button',
        hints: { type: 'secondary' },
      },
      caption,
    );
    projection.mark('trigger', button);
    return fields;
  }
  return undefined;
}
