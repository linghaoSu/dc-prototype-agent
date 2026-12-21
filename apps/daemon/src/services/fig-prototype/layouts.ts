import stepParts from './dce6-steps.json' with { type: 'json' };
import parts from './dce6-table.json' with { type: 'json' };
import type { FigElement as Layer, FigScreen, FigSceneTemplate } from '@open-design/contracts';
import { bindDce6 } from './dce6.js';
import templates from './dce6-scenes.json' with { type: 'json' };

// Resolve the nested Standard table slots, not just the outer table.
export function usePart(e: Layer, role: keyof typeof parts) {
  const part = parts[role];
  e.hints = { ...e.hints, sketchSymbolID: part.id };
  e.designKey =
    'fill' in part
      ? 'extend/state-icon'
      : role === 'action' || role === 'more'
        ? 'core/action-icon'
        : ['pager', 'size', 'pages', 'arrow'].includes(role)
          ? 'core/pagination'
          : 'core/table';
  Object.assign(e, bindDce6(e));
  if ('fontSize' in part)
    Object.assign(e, { fontSize: part.fontSize, fontWeight: part.fontWeight, color: part.color });
  if ('fill' in part)
    Object.assign(e, {
      fill: part.fill,
      width: part.width,
      height: part.height,
      radius: part.height / 2,
    });
}

// Fit Sketch sections to the DCE6 content viewport. Rows remain siblings of
// their own data cells' peers so preview actions can resolve the selected row.
export function layoutScene(s: FigScreen, t: FigSceneTemplate) {
  const id = (k: string) => s.id + '/' + k;
  const get = (k: string) => s.elements.find((e) => e.id === id(k));
  const children = (p: Layer) => s.elements.filter((e) => e.parent === p.id);
  const source = (name: string) =>
    templates
      .filter((v) => v.scene === t.scene)
      .flatMap((v) => v.components)
      .find((v) => v.name === name);
  function symbol(e: Layer, name: string) {
    const c = source(name);
    if (!c) return;
    e.sceneSymbol = c.symbolID;
    e.designKey ??= 'core/card';
    Object.assign(e, bindDce6(e));
  }
  function place(
    e: Layer | undefined,
    x: number,
    y: number,
    width: number,
    height: number,
    extra: Partial<Layer> = {},
  ) {
    if (e) Object.assign(e, { x, y, width, height }, extra);
  }
  function add(
    parent: Layer,
    key: string,
    text: string,
    x: number,
    y: number,
    width: number,
    height: number,
    extra: Partial<Layer> = {},
  ) {
    const e: Layer = {
      id: id(key),
      parent: parent.id,
      name: text || key,
      text,
      kind: 'text',
      x,
      y,
      width,
      height,
      radius: 0,
      fill: 'transparent',
      fontSize: 13,
      fontWeight: 400,
      color: '#28384c',
      ...extra,
    };
    Object.assign(e, bindDce6(e));
    s.elements.push(e);
    return e;
  }
  function card(p: Layer, k: string, name: string, x: number, y: number, w: number, h: number) {
    const e = add(p, k, '', x, y, w, h, {
      kind: 'panel',
      name,
      designKey: 'core/card',
      fill: '#ffffff',
      radius: 5,
      shadow: true,
    });
    symbol(e, name);
    return e;
  }
  const body = get('body')!,
    table = get('table'),
    form = get('form'),
    summary = get('summary');
  const name = s.name;
  const test = /测试|报告/.test(name),
    template = /模板/.test(name),
    resource = /资源/.test(name),
    history = /历史版本/.test(name);
  const dim = '#798492',
    blue = '#2266da',
    paper = '#f7f9fc';
  const secondary = { fill: '#e9edf4', radius: 4 };
  const title = { fontSize: 15, fontWeight: 600 };
  place(body, 230, 130, 1190, 746, { fill: 'transparent' });
  function note(text: string) {
    add(body, 'note', text, 240, 130, 1170, 38, { fill: '#eaf5ff', color: '#335776', radius: 4 });
  }
  function extend(bottom: number) {
    const dy = Math.max(0, bottom - 800);
    if (!dy) return;
    s.height += dy;
    get('navigation')!.height += dy;
    body.height += dy;
    if (form) form.height += dy;
    for (const e of s.elements)
      if (e.id === id('footer') || (e.y === 833 && (e.id.startsWith(id('action-')) || e.id === id('next'))))
        e.y += dy;
  }
  function footer() {
    const shift = s.height - 940;
    const footer = add(body, 'footer', '', 230, 820 + shift, 1190, 56, {
      kind: 'panel',
      fill: '#ffffff',
      radius: 4,
    });
    s.elements.pop();
    s.elements.splice(s.elements.indexOf(body) + 1, 0, footer);
    for (const k of ['submit', 'next']) place(get(k), 1258, 833 + shift, 142, 30);
    place(get('preview-yaml'), 1110, 833, 130, 30, secondary);
    for (const [i, e] of s.elements
      .filter((e) => e.id.startsWith(id('action-')) || e.id === id('topology'))
      .entries())
      place(e, 250 + i * 160, 833, 146, 30, secondary);
  }
  if (table) {
    const tools = get('tools')!,
      head = get('columns')!;
    if (/服务测试任务/.test(name))
      add(tools, 'start-test', '新建测试', 1220, 146, 170, 30, {
        kind: 'button',
        designKey: 'core/button',
        destination: 'createTest',
        fill: blue,
        color: '#ffffff',
        radius: 4,
      });
    const rows = children(table).filter((e) => e.rowIndex !== undefined);
    place(tools, 240, 134, 1170, 54, { fill: paper, radius: 5 });
    place(get('filter'), 252, 146, 300, 30, { radius: 15 });
    place(get('status-filter'), 574, 146, 150, 30, { fill: '#ffffff', border: '#c4ccdc', borderWidth: 1 });
    place(get('advanced'), 1094, 146, 110, 30);
    place(get('create'), 1220, 146, 170, 30);
    const rowRule = parts.row.line;
    function tableSlots(root: Layer, header: Layer, records: Layer[]) {
      usePart(root, 'table');
      usePart(header, 'header');
      for (const e of children(header)) usePart(e, 'heading');
      for (const row of records) {
        usePart(row, 'row');
        for (const e of children(row)) {
          if (e.kind === 'text' && e.text)
            usePart(e, e.dataKey === '状态' || e.dataKey === '测试结果' ? 'status' : 'cell');
          if (e.command === 'actions') {
            usePart(e, 'more');
            e.text = '⋮';
          }
        }
      }
    }
    if (resource || test) {
      place(body, 230, 110, 1190, 766);
      place(get('page-header'), 210, 50, 1230, 60, { fill: 'transparent' });
      if (name === '模型测试列表') place(get('title'), 240, 62, 500, 36, { text: '模型测试', fontSize: 20 });
    }
    function banner(label: string, description?: string) {
      const strip = card(body, 'table-banner', label, 240, history ? 130 : 110, 1170, description ? 64 : 34);
      Object.assign(strip, { fill: paper, shadow: false });
      add(strip, 'table-title', label, 266, history ? 131 : 111, 500, 30, { fontSize: 13 });
      if (description)
        add(strip, 'description', description, 266, 159, 1120, 26, { fontSize: 12, color: dim });
    }
    function marker(
      row: Layer,
      key: string,
      x: number,
      y: number,
      type: 'success' | 'default' | 'warning' | 'error',
      field: string,
    ) {
      const palette = {
        success: parts.success.fill,
        warning: parts.warning.fill,
        error: parts.error.fill,
        default: parts.default.fill,
      };
      const e = add(row, key, '', x, y + 12, parts[type].width, parts[type].height, {
        kind: 'panel',
        name: field + '标记',
        hints: { type, field, ...palette },
      });
      usePart(e, type);
    }
    function selectField(key: string, label: string, x: number, width: number, options?: string[]) {
      const w = label.length * 13 + 9;
      add(tools, key + '-label', label, x, 174, w, 30, { color: '#596574' });
      const control =
        get(key) ??
        add(tools, key, '全部', x + w, 174, width - w, 30, {
          kind: 'select',
          designKey: 'core/select',
          action: 'filter',
          dataKey: label,
        });
      const [, ...values] = options ?? control.options ?? [];
      place(control, x + w, 174, width - w, 30, {
        text: '全部',
        name: label,
        options: ['全部', ...values],
        fill: '#ffffff',
        border: '#c4ccdc',
        borderWidth: 1,
      });
    }
    if (resource || test) {
      banner(resource ? '资源列表' : '测试任务');
      place(tools, 240, 162, 1170, 54, { fill: '#ffffff', radius: 0 });
      place(get('filter'), 712, 174, 450, 30, { text: resource ? '输入资源名称搜索' : '输入任务名称搜索' });
    }
    if (resource) {
      const detail = get('cell-0-3')?.target;
      const removed = new Set([
        table.id,
        ...children(table).map((e) => e.id),
        id('advanced'),
        id('prevPage'),
        id('nextPage'),
      ]);
      s.elements = s.elements.filter((e) => !removed.has(e.id) && !removed.has(e.parent ?? ''));
      selectField('resource-type', '资源类型', 252, 231, [
        '全部',
        'Deployment',
        'Service',
        'ConfigMap',
        'Pod',
      ]);
      selectField('status-filter', '状态', 495, 205, ['全部', 'Running', 'Pending']);
      let y = 236,
        index = 0;
      for (const [role, count] of [
        ['Prefill', 2],
        ['Decode', 2],
        ['routing proxy', 1],
        ['llm-d router', 1],
      ] as const) {
        const kinds = ['Deployment', 'Service', 'ConfigMap', ...Array<string>(count).fill('Pod')];
        const group = card(
          body,
          'role-' + role,
          '资源列表',
          240,
          y,
          1170,
          43 + parts.header.height + kinds.length * parts.row.height,
        );
        Object.assign(group, { shadow: false, radius: 0, fill: rowRule, designKey: 'core/table' });
        Object.assign(group, bindDce6(group));
        const bar = add(group, 'group-' + role, '', 240, y, 1170, 40, { kind: 'panel', fill: paper });
        add(bar, 'heading-' + role, role, 252, y + 4, 110, 32);
        add(
          bar,
          'health-' + role,
          count + ' 正常 / ' + count + ' 总量',
          role.length > 7 ? 352 : 312,
          y + 4,
          230,
          32,
        );
        const xs = [252, 436, 916, 1084, 1248],
          ws = [178, 444, 146, 150, 152];
        const fields = ['资源类型', '资源名称', '状态', '所属节点', '操作'];
        const columns = add(group, 'columns-' + role, '', 240, y + 43, 1170, parts.header.height - 1, {
          kind: 'panel',
          fill: '#f7f8fa',
        });
        fields.forEach((k, j) =>
          add(
            columns,
            'heading-' + role + j,
            j === 1 ? '名称' : k,
            xs[j]!,
            y + 43,
            ws[j]!,
            parts.header.height - 1,
            {
              color: '#606976',
            },
          ),
        );
        kinds.forEach((kind, j) => {
          const i = index++,
            top = y + 43 + parts.header.height + j * parts.row.height,
            pod = kind === 'Pod';
          const value =
            'qwen3-235b-prod-' + role.toLowerCase().replaceAll(' ', '-') + (pod ? '-7cd9-' + (j - 2) : '');
          const parent = add(group, 'record-' + i, '', 240, top, 1170, 44, {
            fill: '#ffffff',
            kind: 'panel',
            name: kind + ' · ' + role,
            rowIndex: i,
            dataset: { 所属服务: 'qwen3-235b-prod', 集群: 'prod-gpu-cluster', 命名空间: 'inference' },
          });
          [kind, value, 'Running', pod ? 'gpu-node-' + (j - 2) : '-'].forEach((v, k) =>
            add(parent, 'cell-' + i + '-' + k, v, xs[k]!, top + 3, ws[k]!, 38, {
              dataKey: fields[k]!,
              color: '#303742',
            }),
          );
          marker(parent, 'dot-' + i, 900, top + 5, 'default', '状态');
          const button = {
            kind: 'button',
            designKey: 'core/text-button',
            fontSize: 12,
            color: blue,
          } as const;
          if (detail)
            add(parent, 'open-' + i, '详情', 1190, top + 3, 50, 38, {
              ...button,
              action: 'navigate',
              target: detail,
            });
          add(parent, 'yaml-' + i, '查看 YAML', 1244, top + 3, 90, 38, { ...button, command: 'yaml' });
          if (pod) add(parent, 'logs-' + i, '日志', 1336, top + 3, 54, 38, { ...button, command: 'logs' });
        });
        tableSlots(
          group,
          columns,
          children(group).filter((e) => e.rowIndex !== undefined),
        );
        y += group.height + 20;
      }
      s.height = y;
      body.height = y - body.y;
      get('navigation')!.height = y - 50;
      return;
    }
    if (template) {
      symbol(tools, '模板工具栏');
      place(body, 230, 110, 1190, 766);
      banner('部署模板库');
      place(tools, 240, 162, 1170, 54, { fill: '#fffFFF' });
      for (const k of ['filter', 'status-filter', 'create', 'advanced']) {
        const e = get(k);
        if (e) e.y = 174;
      }
      const side = card(body, 'facets', '模板筛选区', 240, 236, 210, 376);
      add(side, 'facets-title', '筛选条件', 258, 242, 160, 26, title);
      for (const [i, [key, values]] of (
        [
          ['GPU类型', ['NVIDIA', 'AMD']],
          ['编排框架', ['llm-d', 'Dynamo']],
          ['推理模式', ['PD共置', 'PD分离']],
        ] as const
      ).entries()) {
        add(side, 'facet-name-' + i, key, 258, 266 + i * 104, 170, 24, { fontWeight: 600 });
        add(side, 'facet-' + i, '全部', 258, 298 + i * 104, 170, 30, {
          kind: 'select',
          dataKey: key,
          action: 'filter',
          options: ['全部', ...values],
          designKey: 'core/select',
          border: '#c4ccdc',
          borderWidth: 1,
          radius: 4,
        });
      }
      s.elements = s.elements.filter((e) => e !== head && e.parent !== head.id);
      place(table, 470, 236, 940, Math.ceil(rows.length / 3) * 232 - 16, {
        fill: 'transparent',
        designKey: 'core/card',
      });
      Object.assign(table, bindDce6(table));
      rows.forEach((row, i) => {
        const x = 470 + (i % 3) * 319,
          y = 236 + Math.floor(i / 3) * 232;
        place(row, x, y, 303, 216, { fill: '#ffffff', shadow: true, radius: 6, designKey: 'core/card' });
        Object.assign(row, bindDce6(row));
        place(get('cell-' + i + '-0'), x + 12, y + 8, 214, 28, title);
        place(get('actions-' + i), x + 241, y + 8, 50, 28, { text: '•••', name: '更多操作' });
        place(get('cell-' + i + '-1'), x + 12, y + 40, 80, 24, { fill: '#e8f2ff', color: blue, radius: 4 });
        place(get('cell-' + i + '-2'), x + 180, y + 40, 112, 24, { color: '#138056' });
        for (const [j, key] of ['编排框架', 'GPU类型', 'GPU型号', '来源'].entries()) {
          add(row, 'facet-label-' + i + j, key, x + 12, y + 69 + j * 24, 88, 22, { color: dim });
          add(row, 'facet-value-' + i + j, row.dataset![key]!, x + 108, y + 69 + j * 24, 180, 22, {
            dataKey: key,
          });
        }
        place(get('cell-' + i + '-3'), x + 12, y + 174, 86, 30);
        add(row, 'use-' + i, '使用模板部署', x + 156, y + 174, 134, 30, {
          kind: 'button',
          designKey: 'core/button',
          destination: 'deploy',
          color: blue,
          fill: paper,
          radius: 4,
        });
      });
    } else {
      const scoped = /服务测试任务/.test(name);
      const sourceName = test ? '测试任务列表' : '历史版本行';

      const stride = parts.row.height;
      const top = history ? 211 : 217;
      if (history) {
        s.elements = s.elements.filter((e) => e !== tools && e.parent !== tools.id);
        banner(
          '历史版本',
          '历史版本保存每次本地配置更新的快照及时间，可查看版本 YAML，或将本地服务配置回滚至指定版本。',
        );
      } else {
        symbol(table, sourceName);
        selectField('scope-filter', '测试范围', 252, 231, ['全部', '功能测试']);
        selectField('status-filter', '状态', 495, 205);
        if (!scoped) {
          selectField('cluster-filter', '集群', 712, 205, [
            '全部',
            ...new Set(rows.map((r) => r.dataset!.集群!)),
          ]);
          selectField('namespace-filter', '命名空间', 928, 231, [
            '全部',
            ...new Set(rows.map((r) => r.dataset!.命名空间!)),
          ]);
          place(get('filter'), 1171, 174, 142, 30);
        }
        place(get('advanced'), scoped ? 1226 : 1317, 174, scoped ? 58 : 36, 30);
        for (const k of ['create', 'start-test'])
          place(get(k), scoped ? 1300 : 1357, 174, scoped ? 98 : 49, 30, scoped ? {} : { text: '新建' });
      }
      place(table, 240, top, 1170, parts.header.height + stride * rows.length, {
        fill: rowRule,
        radius: 0,
        shadow: false,
      });
      place(head, 240, top, 1170, parts.header.height - 1, { fill: '#f7f8fa', radius: 0 });
      const keys = history
        ? ['状态']
        : scoped
          ? ['测试范围', '测试结果', '创建时间']
          : ['测试范围', '测试结果', '集群', '命名空间', '创建时间'];
      const starts = history
        ? [252, 744, 1017, 1260, 1040]
        : scoped
          ? [252, 518, 727, 1352, 854, 982, 1109]
          : [252, 492, 672, 1340, 772, 872, 982, 1158, 1240];
      const widths = history
        ? [480, 260, 44, 140, 128]
        : scoped
          ? [236, 170, 100, 72, 116, 132, 208]
          : [230, 174, 94, 36, 94, 106, 172, 78, 98];
      for (const [i, p] of [head, ...rows].entries()) {
        const y = i ? top + parts.header.height + (i - 1) * stride : top;
        const h = i ? stride - 1 : parts.header.height - 1;
        if (i) {
          place(p, 240, y, 1170, h, { fill: '#ffffff', radius: 0 });
          if (history) symbol(p, sourceName);
        }
        const recordIndex = i ? p.id.split('record-').at(-1)! : '';
        const prefix = i ? 'cell-' + recordIndex + '-' : 'head-';
        const style = { fontWeight: 400, fontSize: 13, color: i ? '#303742' : '#606976' };
        for (let j = 0; j < 4; j++) {
          if (test && j === 3) {
            const el = get(prefix + j)!;
            el.text = i && el.action ? '详情' : '';
          }
          const dot = i && test && j === 2 ? parts.status.inset - parts.cell.inset : 0;
          place(
            get(prefix + j),
            starts[j]! + dot,
            y + Math.floor((h - 32) / 2),
            widths[j]! - dot,
            32,
            j === 3 && i ? {} : style,
          );
        }
        place(get('actions-' + recordIndex), 1376, y + 6, 32, 32, { text: '•••', name: '更多操作' });
        keys.forEach((k, j) => {
          if (!i && history) return;
          const value = i ? p.dataset![k]! : k;
          const dot =
            i && ((k === '测试结果' && value !== '-') || (history && i === 1))
              ? parts.status.inset - parts.cell.inset
              : 0;
          add(
            p,
            'column-' + i + '-' + j,
            value,
            starts[j + 4]! + dot,
            y + Math.floor((h - 32) / 2),
            widths[j + 4]! - dot,
            32,
            { ...style, ...(i ? { dataKey: k } : {}) },
          );
          if (i && k === '测试结果' && value !== '-')
            marker(p, 'result-dot-' + i, starts[j + 4]!, y + 5, 'warning', k);
          if (i === 1 && history) marker(p, 'history-dot-' + i, starts[j + 4]!, y + 5, 'success', k);
        });
        if (test && i)
          marker(
            p,
            'status-dot-' + i,
            starts[2]!,
            y + 5,
            (['success', 'warning', 'error'] as const)[Number(recordIndex)]!,
            '状态',
          );
        if (history && i) {
          const button = {
            kind: 'button',
            designKey: 'core/text-button',
            fontSize: 12,
            color: blue,
          } as const;
          add(p, 'rollback-' + i, '回滚', 1344, y + 6, 56, 32, { ...button, command: 'rollback' });
          add(p, 'history-' + i, '查看 YAML', 1240, y + 6, 90, 32, { ...button, command: 'yaml' });
        }
      }
      tableSlots(table, head, rows);
      const bottom = table.y + table.height;
      const pager = add(body, 'pagination', '', 240, bottom, 1170, parts.pager.height, {
        kind: 'panel',
        name: '分页',
        designKey: 'core/pagination',
        fill: '#ffffff',
        hints: { total: rows.length, pageSize: rows.length, currentPage: 1 },
      });
      usePart(pager, 'pager');
      const [, total, pages, size] = parts.pager.slots;
      const right = (slot: number[]) => pager.x + pager.width - parts.pager.width + slot[0]!;
      add(
        pager,
        'total',
        '总共 ' + rows.length + ' 条',
        pager.x + total![0]!,
        bottom + total![1]!,
        total![2]!,
        total![3]!,
        { color: dim },
      );
      const x = right(pages!);
      usePart(
        add(pager, 'page', '1   /   1', x + 36, bottom + pages![1]!, 58, pages![3]!, { color: dim }),
        'pages',
      );
      usePart(
        add(pager, 'size', rows.length + ' 条 / 页', right(size!), bottom + size![1]!, size![2]!, size![3]!, {
          color: dim,
          border: '#e1e6eb',
          borderWidth: 1,
          radius: 3,
        }),
        'size',
      );
      for (const [k, left, label] of [
        ['prevPage', x, '‹'],
        ['nextPage', x + pages![2]! - 26, '›'],
      ] as const) {
        const control = get(k);
        if (!control) continue;
        place(control, left, bottom + pages![1]!, 26, pages![3]!, { parent: pager.id, text: label });
        usePart(control, 'arrow');
      }
      return;
    }
    const bottom = table.y + table.height + 16;
    place(get('prevPage'), 1200, bottom, 94, 30);
    place(get('nextPage'), 1306, bottom, 94, 30);
    return;
  }
  if (form) {
    const yaml = get('field-YAML'),
      scale = /扩缩容/.test(name),
      hydra = /Hydra/i.test(name);
    if (yaml) {
      const submit = get('submit')!;
      const phase = submit.hints?.templateStage;
      // The complete two-step form, including its actions, is instantiated
      // from a placed Sketch group by assembleFromSource.
      if (phase) return;
      const editing = /编辑模板/.test(name);
      if (editing) {
        const notice = get('heading')!;
        const remove = new Set([
          form.id,
          ...children(form).map((n) => n.id),
          id('upload'),
          id('submit'),
          id('preview-yaml'),
        ]);
        s.elements = s.elements.filter(
          (e) => e === notice || (!remove.has(e.id) && !remove.has(e.parent ?? '')),
        );
        place(body, 210, 110, 1230, 830);
        place(notice, 210, 110, 640, 42, {
          parent: body.id,
          text: '全局内置模板为只读。请导出后作为工作空间模板导入。',
          designKey: 'core/message',
          fill: '#fff3dd',
          fontWeight: 400,
          hints: { ...notice.hints, type: 'warning' },
        });
        Object.assign(notice, bindDce6(notice));
        return;
      }
      const codeTop = 265;
      const barHeight = stepParts.empty.slots[2]![1]! + 1;
      const footerY = 673;
      s.height = 940;
      get('navigation')!.height = s.height - 50;
      place(body, 210, 110, 1230, s.height - 110);
      place(form,230,172,1190,481,{radius:4});
      note('当前 values.yaml');
      place(get('heading'), 250,192,530,25,{...title,text:'values.yaml'});
      symbol(form,'YAML 预览');
      add(form,'editor-help','修改配置后可查看变化，再提交更新',250,218,830,20,{color:dim});
      const row=get('item-YAML')!;
      place(row,250,codeTop,1150,barHeight+356,{fill:'#3d444f',radius:0});
      place(get('label-YAML'),266,codeTop,280,barHeight,{text:'配置文件    yaml / text',color:'#ffffff'});
      place(yaml,250,codeTop+barHeight,1150,356,{fill:'#33363b',color:'#eef3fc',radius:0,hints:{...yaml.hints,sketchSymbolID:stepParts.code.id}});
      const bar=add(body,'footer','',210,footerY,1230,50,{kind:'panel',designKey:'core/card',name:'底部操作',fill:'#ffffff'});
      s.elements.splice(s.elements.indexOf(bar),1);
      s.elements.splice(s.elements.indexOf(body)+1,0,bar);
      add(bar,'cancel','返回服务详情',1124,footerY+10,110,30,{kind:'button',designKey:'core/text-button',action:'navigate',target:s.elements.find(e=>e.text==='模型服务详情'&&e.target)?.target??submit.target!});
      place(get('preview-yaml'),1244,footerY+10,83,30,{parent:bar.id});
      place(submit,1337,footerY+10,83,30,{parent:bar.id,text:'提交更新'});
      return;
    }
    place(form, 230, scale || hydra ? 185 : 130, 1190, scale ? 336 : 676, { radius: 5 });
    if (scale) note('调整各角色的目标实例数。提交后服务进入更新中，调用状态由检测结果独立决定。');
    if (hydra) note('由 Hydra 带入模型信息。集群、命名空间和模型权重路径已锁定。');
    const heading = get('heading')!;
    place(heading, 250, form.y + 14, 450, 28, {
      ...title,
      text: scale ? '实例配置' : test ? '测试配置' : '基本信息',
    });
    const rows = children(form).filter((e) => e.kind === 'panel');
    let pos = form.y + 58;
    for (const row of rows) {
      const code = children(row).includes(yaml!);
      const y = pos,
        h = code ? (/导出模板/.test(name) ? 244 : 298) : 32;
      if (!children(row).some((c) => c.command === 'cases')) pos += h + 18;
      place(row, 252, y, 1140, h);
      for (const child of children(row)) {
        if (child.kind === 'text') place(child, 264, y, 166, 30, { align: 'right', color: '#566170' });
        else if (code) place(child, 450, y, 916, h, { fill: '#32363c', color: '#eef3fc', radius: 4 });
        else
          place(child, 450, y, child.command ? 382 : 304, 32, {
            border: '#c8cfdd',
            borderWidth: 1,
            radius: 3,
            fill: child.readonly ? paper : '#ffffff',
          });
      }
    }
    place(get('upload'), 1170, form.y + 14, 198, 30);
    place(get('resize'), 450, pos + 20, 212, 32);
    if (scale) {
      symbol(form, '部署资源配置');
      for (const [i, role] of ['Prefill', 'Decode', 'routing proxy', 'llm-d router'].entries()) {
        const key = role + ' 实例数';
        const current = i < 2 ? '2' : '1';
        add(form, 'role-label-' + i, role + '（当前 ' + current + '） *', 260, pos + i * 46, 170, 30, {
          align: 'right',
        });
        add(form, 'role-field-' + i, current, 450, pos + i * 46, 260, 30, {
          kind: 'input',
          name: key,
          dataKey: key,
          required: true,
          initialValue: current,
          designKey: 'core/input',
          border: '#c8cfdd',
          borderWidth: 1,
          radius: 3,
        });
      }
      place(get('resize'), 760, pos, 195, 32);
    }
    if (hydra) {
      symbol(form, '部署基本信息');
      const model = card(form, 'model-summary', '模型配置', 818, 260, 550, 202);
      add(model, 'model-title', '模型权重 · PVC', 840, 280, 470, 32, title);
      add(model, 'model-caption', '模型访问名称、模板库可编辑', 840, 332, 470, 30, { color: dim });
      add(model, 'model-path', get('field-模型子路径')?.text ?? '', 840, 380, 488, 32);
    }
    if (test) {
      const cases = get('cases');
      if (cases) {
        const caseRow = get('item-功能用例')!;
        place(caseRow, 252, pos, 1140, 34);
        place(cases, 450, pos, 382, 32);
        place(get('label-功能用例'), 264, pos, 166, 30);
        const count = Math.max(...Object.values(cases.caseGroups ?? {}).map((items) => items.length), 1);
        extend(pos + 110 + count * 44);
        for (const [i, group] of ['基本功能', '高级功能'].entries()) {
          const x = 450 + i * 458;
          const part = card(
            form,
            'cases-' + i,
            i ? '高级用例选择' : '基础用例选择',
            x,
            pos + 46,
            438,
            58 + count * 44,
          );
          add(part, 'group-' + i, group, x + 14, pos + 54, 378, 28, title);
          const items = cases.caseGroups?.[group] ?? [];
          items.forEach((item, j) =>
            add(part, 'case-' + i + '-' + j, item, x + 14, pos + 96 + j * 44, 410, 36, {
              kind: 'button',
              caseName: item,
              command: 'cases',
              align: 'left',
              designKey: 'core/text-button',
              fill: paper,
              radius: 4,
            }),
          );
          if (!items.length) add(part, 'empty-' + i, '暂无用例', x + 14, pos + 96, 380, 28, { color: dim });
        }
      }
    }
    footer();
    if (scale) {
      place(form, 230, 185, 1190, 262);
      place(get('footer'), 230, 466, 1190, 52);
      place(get('submit'), 1270, 477, 130, 30);
      const dest = get('submit')?.target;
      if (dest)
        add(body, 'cancel', '取消', 1180, 477, 76, 30, {
          kind: 'button',
          designKey: 'core/text-button',
          target: dest,
          action: 'navigate',
        });
    }
    return;
  }
  if (!summary) return;
  if (!resource && !/监控/.test(name)) footer();
  const monitor = /监控/.test(name);
  place(summary, 230, 130, 1190, monitor ? 660 : 214, { radius: 5 });
  add(
    summary,
    'summary-title',
    template ? '模板信息' : resource ? '资源信息' : monitor ? '服务观测' : '基本信息',
    254,
    146,
    422,
    30,
    title,
  );
  const pairs = children(summary).filter((e) => e.id.startsWith(id('value-')));
  pairs.forEach((e, i) => {
    const x = 258 + (i % 4) * 284,
      y = 188 + Math.floor(i / 4) * 72;
    place(get('key-' + e.dataKey), x, y + 28, 252, 24, { color: dim, fontSize: 12 });
    place(e, x, y, 272, 28);
  });
  if (monitor) {
    symbol(summary, '监控指标组');

    add(summary, 'monitor-title', 'Grafana 服务监控', 712, 404, 352, 36, title);
    add(
      summary,
      'monitor-guide',
      '配置可嵌入的 Grafana 面板后，可查看当前服务的监控数据',
      565,
      452,
      650,
      32,
      { color: dim },
    );
    place(get('monitor'), 712, 510, 184, 34);
    return;
  }
  if (test) {
    const basic = summary.caseGroups?.基本功能 ?? [],
      advanced = summary.caseGroups?.高级功能 ?? [];
    const names = ['健康检查', ...basic, ...advanced];
    const height = 180 + names.length * 46;
    extend(364 + height);
    const results = card(body, 'result-summary', '测试结果总览', 230, 364, 1190, height);
    add(results, 'result-heading', '测试结果', 254, 380, 282, 30, title);
    const tasks = ['健康检查', '基本功能', '高级功能'];
    tasks.forEach((group, i) => {
      const x = 254 + i * 384;
      add(results, 'test-group-' + i, group, x, 420, 364, 32, { ...title, fill: paper, radius: 4 });
      add(
        results,
        'test-summary-' + i,
        [
          '通过 1',
          basic.length ? '通过 ' + (basic.length - 1) + ' · 不通过 1' : '未选择',
          advanced.length ? '未选择 ' + advanced.length : '未选择',
        ][i]!,
        x,
        452,
        364,
        32,
        {
          resultGroup: group,
          fill: paper,
          color: dim,
          fontSize: 12,
        },
      );
    });
    ['测试项', '执行状态', '测试结果', '说明'].forEach((k, i) =>
      add(results, 'result-column-' + i, k, 254 + i * 276, 496, 272, 32, { fontWeight: 600 }),
    );
    names.forEach((k, i) => {
      const failed = i > 0 && i === basic.length,
        skipped = i > basic.length;
      [
        k,
        skipped ? '未选择' : '已完成',
        skipped ? '—' : failed ? '不通过' : '通过',
        skipped ? '—' : failed ? '响应与预期不符' : '符合预期',
      ].forEach((v, j) => {
        add(results, 'result-row-' + i + '-' + j, v, 254 + j * 276, 536 + i * 46, 272, 40, {
          fill: i % 2 ? paper : '#ffffff',
          resultCell: { row: i, column: j },
        });
      });
    });
  } else if (template) {
    symbol(summary, '模板信息');
    const yaml = card(body, 'yaml', '模板 YAML', 230, 364, 1190, 432);
    add(yaml, 'yaml-heading', '模板 YAML', 254, 378, 280, 32, title);
    add(
      yaml,
      'yaml-text',
      'modelName: Qwen3-235B-A22B\nframework: llm-d\ngpuType: NVIDIA',
      254,
      428,
      1142,
      338,
      { dataKey: 'YAML', fill: '#32363c', color: '#ffffff', radius: 4 },
    );
    add(body, 'use-template', '使用模板部署', 1054, 833, 172, 30, {
      destination: 'deploy',
      designKey: 'core/button',
      kind: 'button',
      color: blue,
      fill: paper,
    });
  } else if (resource) {
    place(summary, 240, 130, 1160, 238, { shadow: true });
    place(get('summary-title'), 260, 136, 500, 26);
    pairs.forEach((e, i) => {
      const y = 172 + i * 31;
      place(get('key-' + e.dataKey), 260, y, 132, 28);
      place(e, 400, y, 840, 28, { fontWeight: 400 });
    });
    const heading = get('title');
    if (heading)
      Object.assign(heading, { dataKey: '资源名称', text: 'qwen3-235b-prod-prefill-7cd9-1', width: 780 });
    noteResource();
  } else {
    const config = /配置/.test(name);
    const section = card(
      body,
      'service-section',
      config ? '服务配置摘要' : '服务角色拓扑',
      230,
      366,
      1190,
      436,
    );
    add(section, 'service-heading', config ? '模型服务配置' : '服务拓扑', 252, 374, 294, 34, title);
    const ref = source(section.name);
    const slots = ref?.slots.filter((a) => a[3] === 96).sort((a, b) => a[1]! - b[1]!) ?? [];
    const groups = config
      ? [
          ['访问方式', '服务地址', '访问路径', '模型访问名称'],
          ['模型权重', '模型来源', 'PVC名称', '存储目录'],
        ]
      : [
          ['Prefill', '实例数', 'GPU型号', '镜像'],
          ['Decode', '实例数', 'GPU类型', '推理模式'],
          ['llm-d router', '编排框架', '资源状态', '同步状态'],
        ];
    const sample: Record<string, string> = {
      实例数: '1',
      GPU型号: 'H100',
      镜像: 'vllm:latest',
      GPU类型: 'NVIDIA',
      推理模式: 'PD共置',
      编排框架: 'llm-d',
      资源状态: '运行中',
      同步状态: 'Synced',
      服务地址: 'qwen3-235b-prod.inference.svc',
      访问路径: '/v1/chat/completions',
      模型访问名称: 'Qwen3-235B-A22B',
      模型来源: 'PVC',
      PVC名称: 'model-weights',
      存储目录: '/models/Qwen3-235B-A22B',
    };
    groups.forEach(([label, ...keys], i) => {
      const y = section.y + 54 + (slots[i]?.[1] ?? i * 112) - (slots[0]?.[1] ?? 0);
      const box = card(section, 'role-' + i, label!, 252, y, 1142, slots[i]?.[3] ?? 96);
      add(box, 'role-title-' + i, label!, 266, y + 12, 180, 30, title);
      keys.forEach((k, j) => {
        add(box, 'role-key-' + i + j, k, 440 + j * 308, y + 50, 280, 24, { color: dim });
        add(box, 'role-value-' + i + j, sample[k]!, 440 + j * 308, y + 18, 308, 30, { dataKey: k });
      });
    });
  }
  function noteResource() {
    const details = card(body, 'resource-details', '资源操作', 240, 378, 1160, 104);
    add(
      details,
      'resource-guide',
      '当前为本地资源详情。可配置 Kpanda 控制台地址后跳转实际资源。',
      252,
      382,
      1120,
      34,
      { fill: '#eaf5ff', color: '#335776' },
    );
    ['kpanda', 'logs', 'yaml'].forEach((key, i) =>
      place(
        get('action-' + key),
        252 + i * 152,
        426,
        136,
        32,
        i ? secondary : { fill: blue, color: '#ffffff' },
      ),
    );
    const link = get('next');
    if (link) Object.assign(link, bindDce6({ ...link, designKey: 'core/text-button' }));
    place(link, 1236, 426, 156, 32, { ...secondary, color: blue });
    const primary = get('action-kpanda');
    if (primary) Object.assign(primary, bindDce6({ ...primary, hints: { type: 'primary' } }));
  }
}
