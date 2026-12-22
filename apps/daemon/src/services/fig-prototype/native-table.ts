import type { SceneGraph, SceneNode } from '@open-pencil/scene-graph';
import type { FigElement, FigTableColumn } from '@open-design/contracts';

interface Position {
  node: SceneNode;
  x: number;
  y: number;
}
type Binding = (e: FigElement) => Partial<FigElement>;

export function slotProjection(
  graph: SceneGraph,
  root: SceneNode,
  element: FigElement,
  slots: Map<string, string>,
  bind: Binding,
) {
  const prefix = element.id.slice(0, element.id.lastIndexOf('/') + 1);
  const fields: FigElement[] = [];
  const children = ({ node, x, y }: Position) =>
    graph
      .getChildren(node.id)
      .filter((c) => c.visible && c.opacity > 0)
      .map((c) => ({ node: c, x: x + c.x, y: y + c.y }));
  function all(parent: Position): Position[] {
    return children(parent).flatMap((c) => [c, ...all(c)]);
  }
  function add(key: string, at: Position, values: Partial<FigElement> & { name: string }, slot?: Position) {
    const { x, y, node } = at;
    const label = (slot ?? at).node;
    const ink = label.fills.find((f) => f.visible && f.type === 'SOLID')?.color;
    const field: FigElement = {
      kind: 'panel',
      // The three Sketch accordions have the same slot names. Their
      // interactions and handoff entries belong to individual instances.
      id: (element.hints?.collection || element.hints?.interactionState || element.hints?.recordRole ? element.id + '/' : prefix) + key,
      parent: element.id,
      fill: 'transparent',
      radius: 0,
      x,
      y,
      width: node.width,
      height: node.height,
      text: label.type === 'TEXT' ? label.text : '',
      fontSize: label.fontSize,
      fontWeight: label.fontWeight,
      color: ink
        ? '#' +
          [ink.r, ink.g, ink.b]
            .map((v) =>
              Math.round(255 * v)
                .toString(16)
                .padStart(2, '0'),
            )
            .join('')
        : '#333333',
      ...values,
      hints: { ...values.hints, slot: key },
    };
    slots.set(label.id, key);
    Object.assign(field, bind(field));
    fields.push(field);
    return field;
  }
  const mark=(key:string,loc: Position)=>slots.set(loc.node.id,key);
  return { fields, children, all, add, mark };
}

// All bounds, labels and column widths are resolved from the edited instance.
// The application supplies allowed actions, never a second set of table cells.
export function tableProjection(
  graph: SceneGraph,
  root: SceneNode,
  element: FigElement,
  slots: Map<string, string>,
  bind: Binding,
) {
  const { fields, children, all, add } = slotProjection(graph, root, element, slots, bind);
  function must(item: Position | undefined, what: string) {
    if (!item) throw Error('表格缺少可见的' + what);
    return item;
  }
  const firstText = (p: Position) =>
    must(
      all(p).find((c) => c.node.type === 'TEXT'),
      '文字插槽',
    );
  const objects = children({ node: root, x: 0, y: 0 });
  const header = must(
    objects.find((c) => /^header$/i.test(c.node.name)),
    '表头',
  );
  const toolbar = must(
    objects.find((c) => c.node.name.startsWith('Toolbar /')),
    '工具栏',
  );
  const pager = must(
    objects.find((c) => c.node.name.startsWith('Table / 05_Pagination')),
    '分页',
  );
  const sorted = (a: Position, b: Position) => a.x - b.x;
  const cells = (p: Position) =>
    children(p)
      .filter((c) => c.node.type === 'INSTANCE' && all(c).some((n) => n.node.type === 'TEXT'))
      .sort(sorted);
  const headings = cells(header);
  const columns: FigTableColumn[] = headings.map((c, i) => ({
    id: 'column' + i,
    header: firstText(c).node.text,
    defaultWidth: c.node.width,
  }));
  const rows = objects.filter((c) => /^row/i.test(c.node.name)).sort((a, b) => a.y - b.y);
  if (!rows.length || !columns.length) throw Error('表头和数据行需要使用原始实例');
  const open = element.links?.find((c) => c.label === '详情');
  const samples: Record<string, string>[] = [];
  for (const [i, row] of rows.entries()) {
    const record = add('record-' + i, row, { rowIndex: i, name: '数据行 ' + (i + 1) });
    const items = cells(row);
    if (items.length !== columns.length) throw Error('表格数据行和表头数量不一致');
    const data: Record<string, string> = {};
    for (const [j, entry] of items.entries()) {
      const txt = firstText(entry),
        column = columns[j]!;
      const key = element.hints?.recordRole?'field'+j:column.header;
      data[key] = txt.node.text;
      const across=element.links?.find(link=>link.label==='关联列'+j)?.target;
      add('cell-' + i + '-' + j, txt, {
        name: column.header,
        dataKey: key,
        kind: 'text',
        parent: record.id,
        ...(j === 0 && open?.target ? { action: 'navigate', target: open.target } : {}),
        ...(j === 0 && open?.destination ? { destination: open.destination } : {}),
        ...(key === '状态' && element.commands ? { command: 'actions', commands: element.commands } : {}),
        ...(across?{action:'navigate' as const,target:across}:{}),
        hints: { column: j,...(across?{relatedField:key}:{}) },
      });
    }
    samples.push(data);
    record.name = element.hints?.recordRole?data.field0??record.name:data.任务名称??record.name;
    record.dataset = element.hints?.recordRole?data:{
      ...element.dataset,
      ...data,
      报告生成时间: data.状态 === '已完成' ? (data.创建时间 ?? '') : '',
      已通过: data.状态 === '已完成' ? (element.dataset?.已通过 ?? '') : '',
    };
    const menu = children(row).find((n) => n.node.name.startsWith('Action Icon /'));
    if (menu)
      add('actions-' + i, menu, {
        name: '更多操作',
        kind: 'button',
        parent: record.id,
        command: 'actions',
        ...(element.commands ? { commands: element.commands } : {}),
        designKey: 'core/action-icon',
        hints: { size: 'sm', tooltipContent: '更多操作' },
      });
  }
  const items = all(toolbar);
  const compact = toolbar.node.height === 42;
  const groups = items.filter(({node}) => /^label-select(-\d+)?$/.test(node.name));
  const search = items.find((p) => p.node.type === 'INSTANCE' && p.node.name.startsWith('Search / 01'));
  add('tools', toolbar, {
    name: '工具栏', designKey: 'core/toolbar',
    hints: {
      tableToolbar: true, compact, hideSearch: !search, hasFilter: groups.length > 0,
      ...(search ? { searchPlaceholder: firstText(search).node.text } : {}),
    },
  });
  for (const group of groups) {
    const label = children(group).find((p) => p.node.type === 'TEXT')?.node.text;
    const input = children(group).find((p) => p.node.type === 'INSTANCE');
    if (!label || !input) continue;
    const value = firstText(input);
    const key =
      (
        { 集群: 'cluster', 命名空间: 'namespace', 状态: 'status', 测试范围: 'scope' } as Record<
          string,
          string
        >
      )[label] ?? group.node.name;
    const index = group.node.name === 'label-select' ? 0 : Number(group.node.name.slice('label-select-'.length))-1;
    const fieldKey=element.hints?.['filterKey'+index];
    const dataKey=typeof fieldKey==='string'?fieldKey:label;
    const options = Array.from(
      new Set([value.node.text, ...samples.map((s) => s[dataKey]).filter((x): x is string => !!x)]),
    );
    add(
      key + '-filter',
      input,
      { kind: 'select', name: label, dataKey, action: 'filter', designKey: 'core/select', options,
        hints:{size:compact?'sm':'md', ...(element.hints?.recordRole?{choicesFromRows:true}:{})} },
      value,
    );
  }
  if (search) {
    const value = firstText(search);
    add('filter', value, {
      kind: 'input',
      name: element.hints?.recordRole?'搜索'+element.hints.search:'搜索任务名称',
      action: 'filter',
      required: false,
      designKey: 'core/input',
    });
  }
  const create = items.find((p) => p.node.type === 'INSTANCE' && p.node.name.startsWith('Button /'));
  const link = element.links?.find((c) => c.label === (element.hints?.recordRole?element.hints.create:'新建测试'));
  if (create && link) {
    const label = firstText(create).node.text;
    add(link.target ? 'create' : 'start-test', create, {
      kind: 'button',
      text: label,
      name: label,
      designKey: 'core/button',
      ...(link.target ? { action: 'navigate', target: link.target } : {}),
      ...(link.destination ? { destination: link.destination } : {}),
      hints: { type: 'primary' },
    });
  }
  const refresh = items.find((p) => p.node.type === 'INSTANCE' && p.node.name.startsWith('Action Icon /'));
  if (refresh)
    add('refresh', refresh, {
      kind: 'button',
      name: '刷新',
      designKey: 'core/action-icon',
      hints: { tooltipContent: '刷新', resetFilters: true },
    });
  projectPager({ pager, total: rows.length, standalone: false, children, firstText, sorted, add });
  return { fields, columns };
}

// Project the original card, filter and toolbar descendants. The rectangle of
// each interaction comes from the opened instance, not a separate hit map.
export function collectionProjection(
  graph: SceneGraph,
  root: SceneNode,
  element: FigElement,
  kind: string,
  slots: Map<string, string>,
  bind: Binding,
) {
  if (!element.hints?.collection) return;
  const { fields, children, all, add } = slotProjection(graph, root, element, slots, bind);
  const base = { node: root, x: 0, y: 0 };
  const descendants = all(base);
  const text = (pos: Position) => all(pos).find((x) => x.node.type === 'TEXT');
  function must<T>(pos: T | undefined, name: string): T {
    if (!pos) throw Error(element.name + ' 缺少原始插槽 · ' + name);
    return pos;
  }
  function byName(name: string) {
    return must(
      descendants.find((c) => c.node.name === name),
      name,
    );
  }
  function button(
    key: string,
    position: Position,
    name: string,
    overrides: Partial<FigElement> = {},
    designKey = 'core/button',
  ) {
    return add(key, position, { name, kind: 'button', designKey, ...overrides });
  }
  function input(key: string, pos: Position) {
    const label = must(text(pos), '搜索');
    add(key, label, {
      name: label.node.text,
      kind: 'input',
      action: 'filter',
      required: false,
      designKey: 'core/input',
      hints: { type: 'search' },
    });
  }
  if (/^History(Current|Previous|Older)$/.test(kind)) {
    const labels = descendants.filter((v) => v.node.type === 'TEXT').sort((a, b) => a.x - b.x);
    if (labels.length !== 4) throw Error('历史版本的原始列不完整');
    for (const [i, key] of ['更新时间', '更新时长', '状态'].entries()) {
      add('cell-' + i, labels[i]!, {
        name: key,
        kind: 'text',
        dataKey: key,
        ...(i === 2 ? { designKey: 'core/tag' } : {}),
      });
    }
    const yaml = labels[3]!;
    button('yaml', yaml, yaml.node.text, { command: 'yaml' }, 'core/text-button');
  } else if (kind === 'HistoryColumns') {
    const header = children(base)
      .filter((n) => text(n))
      .sort((a, b) => a.x - b.x);
    if (header.length !== 4) throw Error('历史版本的表头缺少原始列');
    for (const [i, col] of header.entries()) {
      const txt = must(text(col), '列名');
      add('header-' + i, col, { name: txt.node.text, kind: 'text' }, txt);
    }
  } else if (kind === 'HistoryToolbar') {
    const icons = descendants
      .filter((n) => n.node.name.startsWith('Action Icon /'))
      .sort((a, b) => a.x - b.x);
    button(
      'refresh',
      must(icons.at(-1), '刷新'),
      '刷新',
      { hints: { resetFilters: true, name: 'refresh' } },
      'core/action-icon',
    );
    if (icons[0] && icons.length > 1)
      button(
        'columns',
        icons[0],
        '列设置',
        { command: 'filters', hints: { name: 'settings' } },
        'core/action-icon',
      );
  } else if (kind === 'ServiceCard') {
    const header = byName('header');
    const name = must(text(byName('icon-name')), '服务名称');
    const status = must(
      all(header).find((c) => c.node.type === 'TEXT' && c.node !== name.node),
      '可调用状态',
    );
    const more = must(
      children(header).find((c) => c.node.name.startsWith('Action Icon /')),
      '服务操作',
    );
    const link = must(element.links?.[0]?.target, '服务详情');
    const cell = (id: string, at: Position, key: string, props: Partial<FigElement> = {}) =>
      add(id, at, { name: key, kind: 'text', dataKey: key, ...props });
    cell('service', name, '服务名称');
    cell('state', status, '状态');
    // Preserve the actual state instance next to each text slot. A status
    // icon can be nested in a stack, with its dimensions set by that stack.
    const statusGroup=all(header).find(p=>children(p).some(c=>c.node===status.node));
    const statusIcon=statusGroup && children(statusGroup).find(p=>p.node.name.startsWith('Icon /'));
    if(statusIcon)slots.set(statusIcon.node.id,'state-icon');
    const parts = children(byName('text'));
    // Resolve the labelled fields to the value nodes in the same original
    // group. The two-column group's layer order varies with service state.
    const labels: Record<string, string> = {
      别名: '别名',
      集群: '集群',
      命名空间: '命名空间',
      模型访问名称: '模型访问名称',
      创建时间: '创建时间',
      资源运行状态: '资源状态',
      'ArgoCD 同步状态': '同步状态',
      推理模式: '推理模式',
    };
    for (const [i, p] of parts.entries()) {
      if (p.node.type !== 'TEXT') continue;
      const key = labels[p.node.name];
      if (!key) continue;
      const next = parts.slice(i + 1).find((c) => c.node.type === 'TEXT' || text(c));
      const v = must(next, key);
      const partsOfValue = v.node.type === 'TEXT' ? [v] : all(v).filter((c) => c.node.type === 'TEXT');
      const at = must(partsOfValue[0], key);
      if(key==='资源状态'||key==='同步状态'){
        const icon=children(v).find(p=>p.node.name.startsWith('Icon /'));
        if(icon)slots.set(icon.node.id,key==='资源状态'?'resource-icon':'sync-icon');
      }
      if(key==='推理模式'){
        const tags=children(v).filter(p=>p.node.name.startsWith('Tag /'));
        if(tags[0])slots.set(tags[0].node.id,'mode-tag');
        if(tags[1])slots.set(tags[1].node.id,'framework-tag');
      }
      cell('property-' + i, at, key, key === '推理模式' ? { designKey: 'core/tag' } : {});
      if (key === '推理模式' && partsOfValue[1])
        cell('framework', partsOfValue[1], '编排框架', { designKey: 'core/tag' });
    }
    const gpu = descendants.find((c) => c.node.type === 'TEXT' && c.node.text.startsWith('GPU 数 /'));
    if (gpu) {
      const group = descendants.find((c) => children(c).some((v) => v.node === gpu.node));
      if (group) {
        const amounts = all(group)
          .filter((c) => c.node.type === 'TEXT' && c.node !== gpu.node && c.node.text !== '/')
          .sort((a, b) => a.x - b.x);
        if (amounts[0]) cell('gpuCount', amounts[0], 'GPU数量');
        if (amounts[1]) cell('gpu', amounts[1], 'GPU型号');
      }
    }
    button('details', base, name.node.text, { action: 'navigate', target: link }, 'core/card');
    button(
      'actions',
      more,
      '操作 ' + name.node.text,
      { command: 'actions', hints: { name: 'more-horizontal' } },
      'core/action-icon',
    );
  } else if (kind === 'ServiceToolbar' || kind === 'ResourceToolbar') {
    const search = must(
      descendants.find((c) => c.node.name.startsWith('Search / 01@')),
      '服务搜索',
    );
    input('search', search);
    if (kind === 'ServiceToolbar') {
      const buttons = all(byName('CTA')).filter((c) => c.node.type === 'INSTANCE');
      const refresh = must(
        buttons.find((c) => c.node.name.startsWith('Action Icon /')),
        '刷新',
      );
      const create = must(
        buttons.find((c) => c.node.name.startsWith('Button /')),
        '新建部署',
      );
      button(
        'refresh',
        refresh,
        '刷新',
        { hints: { resetFilters: true, name: 'refresh' } },
        'core/action-icon',
      );
      button('create', create, must(text(create), '新建部署').node.text, {
        target: must(element.links?.[0]?.target, '新建部署'),
        action: 'navigate',
        hints: { type: 'primary' },
      });
    }
    for (const [i, option] of descendants.filter((c) => /^label-select-/.test(c.node.name)).entries()) {
      const [caption, instance] = children(option);
      const input = must(instance, '筛选项');
      const label = must(text(input), '筛选值');
      const key = must(caption, '筛选条件').node.text;
      add(
        'filter-' + i,
        input,
        {
          name: key,
          kind: 'select',
          action: 'filter',
          dataKey: key,
          options: [label.node.text],
          hints: { choicesFromRows: true },
          designKey: 'core/select',
        },
        label,
      );
    }
  } else if (kind === 'ServicePager' || kind === 'HistoryPager') {
    const pager = must(children(base)[0], '分页');
    const firstText = (p: Position) => must(text(p), '分页文字');
    const sorted = (a: Position, b: Position) => a.x - b.x;
    projectPager({
      pager,
      standalone: true,
      total: Number(element.props?.total),
      children,
      firstText,
      sorted,
      add,
    });
  } else if (kind === 'TemplateCard') {
    const model = byName('model-name');
    const host = must(children(base)[0], '卡片');
    const labels = children(host).filter((c) => c.node.type === 'TEXT');
    const titles = descendants.filter((c) => c.node.type === 'TEXT' && c.node.name === 'tag-content');
    const tags = titles
      .filter((s) => s.y > model.y && s.y < model.y + model.node.height * 3)
      .sort((a, b) => a.x - b.x);
    function cell(id: string, part: Position | undefined, name: string, designKey?: string) {
      const t = must(part, name);
      add(id, t, { name, dataKey: name, kind: 'text', ...(designKey ? { designKey } : {}) });
    }
    cell('model', model, '模型名称');
    const source = must(
      titles.find((s) => s.y <= model.y),
      '模版类型',
    );
    cell('source', source, '模板类型', 'core/tag');
    const actionBar = descendants.find((c) => c.node.name === 'action-bar');
    const status = titles.filter((s) => s.y > model.y + model.node.height * 3);
    cell('status', status.at(0), '状态', 'core/tag');
    cell('stack', tags[0], '编排框架', 'core/tag');
    cell('mode', tags[1], '推理模式', 'core/tag');
    cell('engine', tags[2], '推理引擎', 'core/tag');
    const attrs = ['模板名称', '资源配置', '描述'];
    const values = labels
      .filter((c) => c.x >= model.x && c.y > model.y && (!actionBar || c.y < actionBar.y))
      .sort((a, b) => a.y - b.y);
    for (const [i, name] of attrs.entries()) cell('attribute-' + i, values[i], name);
    cell(
      'time',
      labels.find((t) => t.node.name.match(/^\d{4}-\d\d-/)),
      '创建时间',
    );
    const link = must(
      element.links?.find((l) => l.target),
      '查看详情',
    );
    button('details', base, link.label, { action: 'navigate', target: link.target! }, 'core/card');
    if (actionBar) {
      for (const at of all(actionBar).filter((c) => c.node.name.startsWith('Action Icon / 01_'))) {
        const icon = all(at).find((c) => c.node.name.startsWith('Icon / 00_Action /'));
        if (!icon) continue;
        const deleting = icon.node.name.endsWith('delete');
        const action = must(
          element.links?.find((l) => (deleting ? l.command === 'delete' : l.destination === 'deploy')),
          '卡片操作',
        );
        button(
          deleting ? 'delete' : 'deploy',
          at,
          action.label,
          deleting
            ? { command: 'delete', hints: { name: 'delete' } }
            : { destination: 'deploy', hints: { name: 'deploy-app' } },
          'core/action-icon',
        );
      }
    }
  } else if (kind === 'TemplateFilters') {
    const groups = children(must(children(base)[0], '筛选区'));
    const keys = ['来源', 'GPU类型', '编排框架', '推理模式', '状态'];
    for (const [i, group] of groups.entries()) {
      const key = must(keys[i], '筛选组');
      const items = all(group).filter((c) => c.node.type === 'TEXT' && c.node.name === 'Radio');
      if (!items.length) throw Error('筛选组缺少可见选项 · ' + key);
      for (const [j, label] of items.entries()) {
        const action = must(
          all(group).find(
            (t) =>
              t.node.type === 'INSTANCE' &&
              /Button|Radio/.test(t.node.name) &&
              all(t).some((c) => c.node === label.node),
          ),
          key,
        );
        const value = label.node.text.trim();
        const filter = key === '来源' ? (value.includes('自定义') ? '工作空间' : '全局内置') : value;
        button(
          'option-' + i + '-' + j,
          action,
          value,
          { hints: { filterKey: key, filterValue: filter } },
          'core/radio',
        );
      }
    }
    const clear = must(
      children(base).find((c) => c.node.name.startsWith('Button /')),
      '清空',
    );
    button('reset', clear, must(text(clear), '清空').node.text, {
      hints: { resetFilters: true, type: 'secondary' },
    });
  } else if (kind === 'TemplateToolbar') {
    const items = children(base);
    input(
      'search',
      must(
        items.find((c) => c.node.name.startsWith('Search /')),
        '搜索',
      ),
    );
    const bar = children(byName('Stack'));
    const refresh = must(
      bar.find((c) => c.node.name.startsWith('Action Icon /')),
      '刷新',
    );
    const create = must(
      bar.find((c) => c.node.name.startsWith('Button /')),
      '导入',
    );
    const filters = must(
      items.find((c) => c.node.name.startsWith('Button /')),
      '筛选',
    );
    button(
      'refresh',
      refresh,
      '刷新',
      { hints: { resetFilters: true, name: 'refresh' } },
      'core/action-icon',
    );
    button('create', create, must(text(create), '导入').node.text, {
      target: must(element.links?.[0]?.target, '创建目标'),
      action: 'navigate',
      hints: { type: 'primary' },
    });
    button('toggle', filters, must(text(filters), '筛选').node.text, {
      hints: { toggleFilters: true, type: 'secondary' },
    });
  }
  return fields;
}

function projectPager({
  pager,
  total: count,
  standalone,
  children,
  firstText,
  sorted,
  add,
}: {
  pager: Position;
  total: number;
  standalone: boolean;
  children: (p: Position) => Position[];
  firstText: (p: Position) => Position;
  sorted: (a: Position, b: Position) => number;
  add: ReturnType<typeof slotProjection>['add'];
}) {
  function must<T>(value: T | undefined, name: string): T {
    if (!value) throw Error('分页缺少' + name);
    return value;
  }
  const pageParts = children(pager);
  const total = must(
    pageParts.find((p) => p.node.type === 'TEXT'),
    '总数',
  );
  const nav = must(
    pageParts.find(
      (p) => p.node.type === 'INSTANCE' && children(p).filter((v) => v.node.type === 'TEXT').length >= 3,
    ),
    '页码',
  );
  const size = must(
    pageParts.find(
      (p) => p.node.type === 'INSTANCE' && p !== nav && children(p).some((v) => v.node.type === 'TEXT'),
    ),
    '每页条数',
  );
  const sizeLabel = firstText(size);
  const pageSize = Number(sizeLabel.node.text.match(/\d+/)?.[0]);
  if (!pageSize) throw Error('分页组件缺少每页条数');
  if (!standalone)
    add('pagination', pager, {
      name: '分页',
      designKey: 'core/pagination',
      hints: { total: count, currentPage: 1, pageSize },
    });
  add('total', total, { name: '总数', kind: 'text' });
  const numbers = children(nav)
    .filter((p) => p.node.type === 'TEXT' && /^\d+$/.test(p.node.text))
    .sort(sorted);
  add('currentPage', must(numbers[0], '当前页'), { name: '当前页', kind: 'text' });
  add('pages', must(numbers[1], '总页数'), { name: '总页数', kind: 'text' });
  const icons = children(nav)
    .filter((p) => p.node.type === 'INSTANCE' && p.node.name.startsWith('Icon /'))
    .sort(sorted);
  add('prevPage', must(icons[0], '上一页'), { kind: 'button', name: '上一页', command: 'prevPage' });
  add('nextPage', must(icons[1], '下一页'), { kind: 'button', name: '下一页', command: 'nextPage' });
  add(
    'pageSize',
    size,
    {
      name: '每页条数',
      kind: 'select',
      options: (standalone ? [1, 3, pageSize] : [5, 10, 20, 50]).map((n) =>
        sizeLabel.node.text.replace(/\d+/, String(n)),
      ),
      hints: { pageSize: true },
    },
    sizeLabel,
  );
}

function resourceStateIcon(value:string){
  const replicas = /^(\d+) Desired \/ (\d+) Ready$/i.exec(value);
  if (replicas) return replicas[1] === replicas[2] ? 'success' : 'warning';
  if (/^(Available|Active|Running|Mounted|Ready|Accepted|Routed|Endpoint Ready)$/i.test(value)) return 'success';
  if (/^(Failed|Error|Unavailable|Rejected)$/i.test(value)) return 'error';
  if (/^(Pending|Terminating|Creating|Updating)$/i.test(value)) return 'warning';
  return 'default';
}

// Three independent tables share one filter bar. Each group owns its own
// heading, columns, row positions and action slots in the Sketch instance.
export function resourceProjection(
  graph: SceneGraph,
  root: SceneNode,
  element: FigElement,
  slots: Map<string, string>,
  bind: Binding,
) {
  const { fields, all, children, add } = slotProjection(graph, root, element, slots, bind);
  const list = children({ node: root, x: 0, y: 0 });
  function label(cell: Position) {
    const text = all(cell).find((c) => c.node.type === 'TEXT');
    if (!text) throw Error('资源表格缺少文字槽位');
    return text;
  }
  const cols = (r: Position) =>
    children(r)
      .filter((n) => n.node.name.includes('Elements'))
      .sort((a, b) => a.x - b.x);
  const title = list.find((n) => n.node.name === 'title-w-status');
  const header = list.find((n) => /01_header/i.test(n.node.name));
  if (!title || !header) throw Error('资源表格缺少角色或表头');
  const role = label(title).node.text;
  const columns: FigTableColumn[] = cols(header).map((c, i) => ({
    id: 'column' + i,
    header: label(c).node.text,
    defaultWidth: c.node.width,
  }));
  const rows = list.filter((n) => n.node.name.includes('02_Row')).sort((a, b) => a.y - b.y);
  if (columns.length !== 5 || !rows.length) throw Error('资源表列和行不完整');
  const names = ['资源类型', '资源名称', '状态', '所属节点'];
  const target = element.links?.find((l) => l.label === '资源详情')?.target;
  for (const [index, row] of rows.entries()) {
    const values: Record<string, string> = { 角色: role };
    const record = add('record-' + index, row, { name: role + ' ' + (index + 1), rowIndex: index });
    const cells = cols(row);
    if (cells.length !== columns.length) throw Error('资源表的行与表头不匹配');
    for (const [j, dataKey] of names.entries()) {
      const text = label(cells[j]!);
      values[dataKey] = text.node.text;
      const details = j === 1;
      add('cell-' + index + '-' + j, text, {
        parent: record.id,
        kind: 'text',
        name: columns[j]!.header,
        dataKey,
        ...(details
          ? {
              designKey: 'core/text-button',
              ...(target && values.资源类型 === 'Pod'
                ? { action: 'navigate' as const, target }
                : { command: 'kpanda' as const }),
            }
          : {}),
        ...(j === 2 ? {
          designKey: 'extend/state-icon',
          hints: { type: resourceStateIcon(text.node.text) },
        } : {}),
      });
    }
    record.dataset = values;
    const actions = all(cells[4]!)
      .filter((v) => v.node.type === 'TEXT' && v.node.text.trim())
      .sort((a, b) => a.x - b.x);
    for (const [j, t] of actions.entries()) {
      const cmd = j === 0 ? 'yaml' : 'logs';
      if (j && values.资源类型 !== 'Pod') throw Error('非 Pod 资源没有日志动作');
      add('actions-' + index + '-' + cmd, t, {
        parent: record.id,
        kind: 'button',
        name: t.node.text,
        command: cmd,
        designKey: 'core/text-button',
      });
    }
  }
  return { fields, columns };
}

// Kpanda uses a cluster scope. Retain the original breadcrumbs and values
// for standalone inspection, and bind a selected Pod through its text slots.
export function podProjection(graph:SceneGraph,root:SceneNode,element:FigElement,kind:string,slots:Map<string,string>,bind:Binding) {
  if(!['KpandaRail','KpandaTitle','PodBasics'].includes(kind))return;
  const {children,fields,add}=slotProjection(graph,root,element,slots,bind);
  function part(...indices:number[]){
    let p:Position={node:root,x:0,y:0};
    for (const i of indices){
      const child=children(p)[i];
      if(!child)throw Error('容器组详情缺少原始槽位');
      p=child;
    }
    return p;
  }
  function display(key:string,name:string,p:Position,prefix=''){
    if(p.node.type!=='TEXT')throw Error('容器组详情字段不匹配 · '+name);
    add('pod-'+key,p,{name,kind:'text',hints:{podData:true,prefix}});
  }
  if(kind==='KpandaRail'){
    const header=children({node:root,x:0,y:0}).find(v=>v.node.name==='Nav Header');
    const back=header && children(header).find(v=>v.node.name.includes('icon-back'));
    if(!back)throw Error('集群导航缺少返回图标');
    const link=element.links?.find(l=>l.label==='返回');
    if(link?.target)add('pod-back',back,{name:'返回',kind:'button',designKey:'core/action-icon',action:'navigate',target:link.target});
    display('cluster-selector','集群',part(18,1,1));
  }else if(kind==='KpandaTitle'){
    display('cluster','集群',part(5));
    display('namespace-title','命名空间',part(2,1),'命名空间：');
    display('name','资源名称',part(4,1));
    for(const [i,cmd] of (['kpanda','monitor','logs'] as const).entries()){
      const button=part(8+i),label=part(8+i,0);
      if(label.node.type!=='TEXT')throw Error('容器组操作缺少标题');
      add('pod-'+cmd,button,{kind:'button',name:label.node.text,command:cmd,designKey:'core/button'},label);
    }
  }else{
    display('state','状态',part(0,1,1));
    display('namespace','命名空间',part(3,1));
    display('host','所属节点',part(8,1));
  }
  return fields;
}
