import type { FigElement, FigScreen } from '@open-design/contracts';
import { bindDce6 } from './dce6.js';

type Page = Pick<FigScreen, 'id' | 'name'>;
const list = /列表|历史版本|服务测试任务/;
const form = /创建|新建|导入|编辑|扩缩容|更新|保存为|带参部署|导出模板/;
const options: Record<string, string[]> = {
  模板库: ['推荐模板', '通用推理模板'],
  模板状态: ['生产可用', '抢先体验'],
  目标集群: ['prod-gpu-cluster', 'dev-ascend-cluster'],
  集群: ['prod-gpu-cluster', 'dev-ascend-cluster'],
  命名空间: ['inference', 'default'],
  推理模式: ['PD共置', 'PD分离'],
  部署方式: ['预置模板', '通用模板', '导入 YAML'],
  测试范围: ['功能测试'],
  目标服务: ['qwen3-235b-prod', 'deepseek-r1'],
};
function fields(name: string, source: string) {
  // Scope inferred controls to the matching section. In particular, export
  // and deployment forms often share a PRD but never share all inputs.
  const sections = source.split(/^## +/m).slice(1);
  const section = sections.find((block) => {
    const heading = block.split('\n', 1)[0]!.split(/[（(]/)[0]!.trim();
    return (
      heading &&
      (name.includes(heading) ||
        (/保存为/.test(name) && heading === '导出模板') ||
        (/更新/.test(name) && heading === '更新服务'))
    );
  });
  if (section) source = section;
  if (/Hydra/i.test(name))
    return ['部署方式', '模板库', '目标集群', '命名空间', '模型访问名称', 'PVC名称', '模型子路径'];
  if (/更新服务|新建部署/.test(name))
    return ['部署方式', '集群', '命名空间', '服务名称', '模型访问名称', '推理模式', '镜像', '实例数'];
  if (/导入模板/.test(name)) return ['YAML', '模板名称', '模板状态', '描述'];
  if (/编辑模板/.test(name)) return ['YAML', '模板名称', '模板状态'];
  if (/保存为|导出模板/.test(name)) return ['YAML', '模板名称', '描述', '模板状态'];
  if (/YAML/i.test(name)) return ['YAML'];
  if (/扩缩容/.test(name)) return [];
  if (/编辑测试/.test(name)) return ['测试任务名称', '目标服务', '测试范围', '功能用例'];
  const labels = /测试/.test(name)
    ? ['测试任务名称', '目标服务', '测试范围', '功能用例', '描述']
    : /模板/.test(name)
      ? ['模板名称', '配置文件', '描述', '推理模式', '镜像']
      : [
          '部署方式',
          '集群',
          '命名空间',
          '服务名称',
          '模型访问名称',
          '推理模式',
          '镜像',
          'GPU 类型',
          '实例数',
        ];
  const declared = Array.from(
    source.matchAll(/^\s*[-*]\s+([\u4e00-\u9fa5\w ]{2,14})[：:]\s*(?:输入|选择|单选)/gm),
    (m) => m[1]!.trim(),
  );
  const keys = labels.filter((k) => source.includes(k));
  if (/新建部署/.test(name) && !keys.includes('部署方式')) keys.unshift('部署方式');
  return [
    ...new Set([
      ...keys,
      ...declared.filter((k) => !(k === '目标集群' && keys.includes('集群'))),
      ...(keys.length ? [] : labels),
    ]),
  ].slice(0, 8);
}

function testGroups(markdown: string) {
  const caseGroups: Record<string, string[]> = { 基本功能: [], 高级功能: [] };
  let group = '';
  for (const line of markdown.split('\n')) {
    if (!line.startsWith('|')) {
      group = '';
      continue;
    }
    const [, category, item] = line.split('|').map((v) => v.trim());
    if (category) group = category;
    if (item && Object.hasOwn(caseGroups, group) && caseGroups[group]!.length < 60)
      caseGroups[group]!.push(item.replaceAll('\\_', '_').slice(0, 80));
  }
  return caseGroups;
}

// Business vocabulary selects a console layout. Only FIG nodes carry runtime
// content and interactions. Page ids come from the document, never from a URL.
export function consoleScreen(page: Page, pages: Page[], markdown: string, title: string): FigScreen {
  const { id, name } = page;
  const elements: FigElement[] = [];
  const add = (
    key: string,
    text: string,
    x: number,
    y: number,
    width: number,
    height: number,
    extra: Partial<FigElement> = {},
  ) => {
    const el: FigElement = {
      id: id + '/' + key,
      kind: 'text',
      name: text || key,
      text,
      x,
      y,
      width,
      height,
      fill: 'transparent',
      color: '#26374b',
      fontSize: 13,
      fontWeight: 400,
      radius: 0,
      ...extra,
    };
    Object.assign(el, bindDce6(el));
    delete el.hints;
    elements.push(el);
    return el.id;
  };
  const panel = (
    key: string,
    label: string,
    x: number,
    y: number,
    w: number,
    h: number,
    fill: string,
    designKey?: string,
    parent?: string,
  ) =>
    add(key, '', x, y, w, h, {
      kind: 'panel',
      name: label,
      fill,
      ...(designKey ? { designKey } : {}),
      ...(parent ? { parent } : {}),
    });
  const primary = (key: string, text: string, target: string, x: number, y: number, submit = false) =>
    add(key, text, x, y, 152, 34, {
      kind: 'button',
      action: submit ? 'submit' : 'navigate',
      target,
      designKey: 'core/button',
      hints: { type: 'primary', nativeType: submit ? 'submit' : 'button' },
      radius: 4,
      color: '#ffffff',
      fill: '#2266da',
    });
  const hydra = /Hydra.*部署/i.test(name);
  const deploy = hydra || /新建部署|更新服务/.test(name);
  const width = 1440,
    height = deploy ? (hydra ? 2470 : 2110) : 940;
  // Geometry anchors for the layout planner. The original board supplies
  // the complete bar, sidebar, workspace scope and title before encoding.
  panel('bar', '顶栏', 0, 0, width, 50, 'transparent', 'core/header');
  panel('navigation', '产品导航', 0, 50, 210, height - 50, 'transparent', 'core/nav');
  const header = panel('page-header', '页面标题', 210, 50, width - 210, 60, '#ffffff');
  const previous = pages.find((p) => list.test(p.name));
  if (previous && previous.id !== id) {
    add('back', '←', 226, 62, 38, 36, {
      parent: header,
      kind: 'button',
      designKey: 'core/text-button',
      action: 'navigate',
      target: previous.id,
      fontSize: 18,
      color: '#9ba5b3',
    });
  }
  add('title', name, previous && previous.id !== id ? 270 : 230, 62, 490, 36, {
    parent: header,
    fontWeight: 600,
    fontSize: 16,
  });
  const body = panel(
    'body',
    name,
    deploy ? 230 : 216,
    deploy ? 130 : 116,
    deploy ? 1190 : 808,
    deploy ? height - 180 : 514,
    '#ffffff',
    'core/card',
  );
  const target = pages.find((p) => list.test(p.name)) ?? pages[0]!;
  const testing = /测试|报告/.test(name);
  const template = /模板/.test(name);
  const resource = /资源/.test(name);
  const history = /历史/.test(name);
  const records = history
    ? ['v3', 'v2', 'v1']
    : resource
      ? ['worker-0', 'worker-1', 'router-0']
      : template
        ? ['qwen3-default', 'deepseek-default', 'qwen3-distributed', 'llama-3-1-8b']
        : testing
          ? ['qwen3-api-regression', 'deepseek-basic-check', 'qwen3-context-check']
          : ['qwen3-235b-prod', 'deepseek-r1', 'qwen3-32b', 'llama-3-1-8b'];
  const statuses = template
    ? ['生产可用', '抢先体验', '生产可用', '生产可用']
    : testing
      ? ['已完成', '暂停', '错误']
      : history
        ? ['当前版本', '历史版本', '初始版本']
        : ['可用', '可用', '不可用', '未知'];
  const column = history
    ? '版本'
    : resource
      ? '资源名称'
      : template
        ? '模板名称'
        : testing
          ? '任务名称'
          : '服务名称';
  if (list.test(name)) {
    const create =
      resource || history || (testing && !pages.some((p) => /新建测试/.test(p.name)))
        ? undefined
        : pages.find((p) => /新建|导入/.test(p.name));
    const detail = history
      ? undefined
      : pages.find(
          (p) =>
            /详情/.test(p.name) &&
            !form.test(p.name) &&
            /资源/.test(p.name) === resource &&
            /测试/.test(p.name) === testing,
        );
    const tools = panel('tools', '筛选区', 224, 126, 776, 44, '#ffffff', 'core/toolbar', body);
    add('filter', '搜索' + column, 224, 132, 290, 34, {
      parent: tools,
      designKey: 'core/input',
      hints: { type: 'search' },
      kind: 'input',
      action: 'filter',
      fill: '#f2f5f9',
      radius: 4,
    });
    add('status-filter', '全部状态', 530, 132, 160, 34, {
      parent: tools,
      designKey: 'core/select',
      kind: 'select',
      action: 'filter',
      dataKey: '状态',
      options: ['全部状态', ...new Set(testing ? [...statuses, '进行中'] : statuses)],
      fill: '#f2f5f9',
      radius: 4,
    });
    if (create) primary('create', create.name, create.id, 844, 132);
    add('advanced', '筛选', 700, 132, 84, 34, {
      parent: tools,
      kind: 'button',
      designKey: 'core/button',
      command: 'filters',
    });
    const table = panel('table', name, 224, 188, 776, 220, '#ffffff', 'core/table', body);
    const head = panel('columns', '表头', 224, 188, 776, 40, '#f6f8fb', undefined, table);
    const headers = history
      ? ['更新时间', '更新时长', '版本', '操作']
      : [
          column,
          testing ? '目标服务' : template ? '推理模式' : '命名空间',
          '状态',
          detail || testing ? '操作' : '集群',
        ];
    const cells = (values: string[], parent: string, y: number, index?: number) =>
      values.forEach((v, i) => {
        const link = !!detail && i === 3 && index !== undefined;
        add(
          (index === undefined ? 'head' : 'cell-' + index) + '-' + i,
          v,
          [240, 480, 680, 820][i]!,
          y,
          [230, 190, 126, 90][i]!,
          32,
          {
            parent,
            ...(index !== undefined && i < 3 ? { dataKey: headers[i]! } : {}),
            fontWeight: index === undefined ? 600 : 400,
            ...(link
              ? ({
                  kind: 'button',
                  designKey: 'core/text-button',
                  action: 'navigate',
                  target: detail.id,
                  color: '#2266da',
                  hints: { tag: 'button' },
                } as const)
              : {}),
          },
        );
      });
    cells(headers, head, 192);
    for (const [key, text, x] of [
      ['prevPage', '上一页', 802],
      ['nextPage', '下一页', 902],
    ] as const)
      add(key, text, x, 430, 92, 32, {
        parent: body,
        command: key,
        kind: 'button',
        designKey: 'core/button',
        fill: '#f2f5f9',
        radius: 4,
      });
    if (!testing && !template && !history && !resource && /模型服务/.test(name))
      add('publish', '服务发布', 228, 430, 108, 32, {
        parent: body,
        kind: 'button',
        command: 'publish',
        designKey: 'core/button',
      });
    records.forEach((v, i) => {
      if (/服务测试任务/.test(name) && i === 1) return;
      const y = 228 + i * 56;
      const row = panel('record-' + i, v, 224, y, 776, 55, i % 2 ? '#fafbfd' : '#ffffff', undefined, table);
      const record = elements[elements.length - 1]!;
      record.rowIndex = /服务测试任务/.test(name) && i === 2 ? 1 : i;
      record.dataset = {
        创建时间: '2026-11-2' + (i + 1) + ' 10:30',
        集群: 'prod-gpu-cluster',
        命名空间: 'inference',
        ...(testing
          ? {
              创建时间: ['2026-11-09 10:20:00', '2026-11-09 11:00:00', '2026-11-09 11:20:00'][i]!,
              测试范围: '功能测试',
              健康检查: '通过',
              已通过:
                i === 0 ? ['健康检查', ...testGroups(markdown).基本功能!.slice(0, -1)].join('|') : '健康检查',
              报告生成时间: i === 0 ? '2026-11-21 10:35' : '',
              测试结果: i === 0 ? '部分通过' : '-',
              服务版本: 'v1',
              当前版本: i === 2 ? 'v2' : 'v1',
            }
          : {
              推理模式: i === 2 ? 'PD分离' : 'PD共置',
              GPU类型: i === 1 ? 'AMD' : 'NVIDIA',
              GPU型号: i === 1 ? 'MI300' : 'H100',
              编排框架: 'llm-d',
              实例数: '1',
              ...(template
                ? { 来源: i === 0 ? '全局内置' : '工作空间' }
                : {
                    资源状态: i === 1 ? '更新中' : '运行中',
                    同步状态: i === 0 ? 'Outofsync' : 'Synced',
                    模型访问名称: v,
                    部署方式: '预置模板',
                    镜像: 'vllm:latest',
                  }),
            }),
      };
      if (!history)
        add('actions-' + i, '操作', 914, y + 12, 80, 32, {
          parent: row,
          kind: 'button',
          command: 'actions',
          designKey: 'core/text-button',
          color: '#2266da',
          commands: resource
            ? ['resources', 'yaml']
            : testing
              ? ['pause', 'resume', 'retry', 'duplicate', 'report', 'complete', 'delete']
              : template
                ? ['yaml', 'delete']
                : ['sync', 'pause', 'complete', 'resources', 'copy', 'yaml', 'delete'],
        });
      if (history) {
        const time = ['2026-11-09 09:30:00', '2026-11-08 21:09:00', '2026-11-07 10:31:00'][i]!;
        record.dataset = { 状态: statuses[i]!, 实例数: String(3 - i), 镜像: 'vllm:' + v };
        cells([time, ['未记录', '7 分钟', '11 分钟'][i]!, v, ''], row, y + 12, i);
        return;
      }
      cells(
        [
          v,
          testing ? options['目标服务']![i % 2]! : template ? 'PD共置' : 'inference',
          statuses[i]!,
          detail ? '查看详情' : testing ? '' : 'prod-gpu-cluster',
        ],
        row,
        y + 12,
        i,
      );
    });
  } else if (deploy) {
    const update = /更新服务/.test(name);
    Object.assign(elements.find((e) => e.id === body)!, { radius: 4 });
    const start = elements.length;
    const basic = panel('form', '基本信息', 250, 148, 1140, 224, '#ffffff', 'core/form', body);
    add('heading', '基本信息', 250, 148, 200, 28, { parent: basic, fontSize: 15, fontWeight: 600 });
    const model = panel('model', '模型与镜像', 250, 400, 1140, 412, '#ffffff', 'core/form', body);
    add('model-heading', '模型与镜像', 250, 400, 200, 28, { parent: model, fontSize: 15, fontWeight: 600 });
    function label(key: string, text: string, y: number, parent: string) {
      add('label-' + key, text, 256, y, 154, 30, {
        parent,
        align: 'right',
        fontWeight: 500,
        color: '#626262',
      });
    }
    label('部署方式', '部署方式', 195, basic);
    const defaults = [
      '从模板库选择并预填部署参数',
      '按现场模型、硬件和引擎配置',
      '填写 values.yaml 自定义部署',
    ];
    options.部署方式!.forEach((mode, i) => {
      const x = 430 + i * 240;
      const choice = panel('mode-' + i, mode, x, 195, 230, 56, '#ffffff', 'core/card', basic);
      Object.assign(elements.at(-1)!, {
        border: i === 1 ? '#008fff' : '#d2daeb',
        borderWidth: 1,
        radius: 7,
        choice: { key: '部署方式', value: mode, selected: i === (hydra ? 0 : 1) },
        readonly: update,
      });
      add('mode-title-' + i, mode, x + 12, 202, 206, 20, { parent: choice, fontWeight: 600 });
      add('mode-info-' + i, defaults[i]!, x + 12, 224, 206, 18, {
        parent: choice,
        fontSize: 12,
        color: '#646464',
      });
    });
    function field(
      key: string,
      caption: string,
      y: number,
      parent: string,
      initial: string,
      items?: string[],
      locked = false,
      required = false,
    ) {
      const row = panel('item-' + key, caption, 250, y, 470, 30, '#ffffff', undefined, parent);
      if (key === '推理模式') Object.assign(elements.at(-1)!, { width: 625 });
      label(key, caption, y, row);
      if (required) add('required-' + key, '*', 417, y, 10, 30, { parent: row, color: '#e02020' });
      add('field-' + key, initial || '请输入' + caption, 430, y, 260, 30, {
        parent: row,
        name: caption,
        dataKey: key,
        kind: items ? 'select' : 'input',
        designKey: items ? 'core/select' : 'core/input',
        required,
        readonly: locked,
        ...(items ? { options: items } : {}),
        ...(initial ? { initialValue: initial } : {}),
        hints: { disabled: locked },
        fill: locked ? '#f5f7fa' : '#ffffff',
        border: locked ? '#e6e9ef' : '#c4ccdc',
        borderWidth: 1,
        radius: 3,
        color: locked ? '#929aa7' : '#333333',
      });
    }
    field('集群', '目标集群', 271, basic, 'prod-gpu-cluster', options.集群, update || hydra);
    field('命名空间', '命名空间', 321, basic, 'inference', options.命名空间, update || hydra);
    field('服务名称', '服务名称', 446, model, update ? 'qwen3-235b-prod' : '', undefined, update, !hydra);
    add('hint', '最长 32 个字符，使用小写字母、数字和连字符', 430, 478, 440, 22, {
      parent: model,
      fontSize: 12,
      color: '#999999',
    });
    field('别名', '别名（选填）', 517, model, update ? 'Qwen3-235B-A22B 推理服务' : '');
    field('模型访问名称', '模型访问名称', 567, model, 'Qwen3-235B-A22B', undefined, false, true);
    label('模型来源', '模型来源', 617, model);
    add('source', 'PVC', 430, 617, 260, 30, { parent: model });
    field(
      'PVC名称',
      'PVC 名称',
      667,
      model,
      'model-weights',
      hydra ? undefined : ['model-weights', 'models'],
      hydra,
    );
    field('存储目录', '模型子路径', 717, model, '/models/Qwen3-235B-A22B', undefined, hydra, true);
    label('挂载路径', '挂载路径', 767, model);
    add('mount', '/mnt/data', 430, 767, 260, 30, { parent: model });

    if (hydra) {
      for (const el of elements.slice(start)) {
        if (el.id === basic) el.height += 292;
        el.y += el.y >= 271 ? 360 : 68;
      }
      add(
        'hydra-note',
        '已接收 Hydra 模型与环境信息。集群、命名空间和模型权重已锁定，模板可按模型名称筛选。',
        250,
        146,
        1140,
        42,
        { parent: body, fill: '#eaf5ff', color: '#335776' },
      );
      field('部署模板', '模板库', 337, basic, 'Qwen3-235B · H100 · PD 分离', [
        'Qwen3-235B · H100 · PD 分离',
        '通用推理模板',
      ]);
      const recommendation = panel(
        'recommended',
        '优选模板',
        430,
        381,
        316,
        198,
        '#ffffff',
        'core/card',
        basic,
      );
      Object.assign(elements.at(-1)!, { border: '#008fff', borderWidth: 1, radius: 6 });
      add('recommended-model', 'Qwen3-235B-A22B', 450, 391, 272, 28, {
        parent: recommendation,
        fontWeight: 600,
        fontSize: 15,
      });
      add('recommended-mode', 'PD 分离     llm-d     vLLM', 450, 424, 270, 25, {
        parent: recommendation,
        color: '#2266da',
      });
      add('recommended-config', 'Prefill 2 副本 × NVIDIA H100 × 4 卡', 450, 460, 278, 24, {
        parent: recommendation,
      });
      add('recommended-decode', 'Decode 2 副本 × NVIDIA H100 × 4 卡', 450, 486, 278, 24, {
        parent: recommendation,
      });
      add('recommended-status', '生产可用', 450, 530, 140, 30, { parent: recommendation, color: '#168557' });
      add('recommended-edit', '编辑部署', 620, 530, 106, 30, {
        parent: recommendation,
        kind: 'button',
        command: 'deployment',
        designKey: 'core/text-button',
        color: '#2266da',
      });
    }
    const top = hydra ? 1180 : 820;
    const inference = panel('inference', '推理模式', 250, top, 1140, 150, '#ffffff', 'core/form', body);
    add('inference-heading', '推理模式', 250, top + 6, 250, 30, {
      parent: inference,
      fontSize: 15,
      fontWeight: 600,
    });
    field('编排框架', '编排框架', top + 48, inference, 'llm-d', ['llm-d', 'Dynamo'], update);
    field('推理模式', '推理模式', top + 98, inference, 'PD分离', options.推理模式, update);
    const resources = panel(
      'resources',
      '资源配置',
      250,
      top + 160,
      1140,
      1060,
      '#ffffff',
      'core/form',
      body,
    );
    add('resources-heading', '资源配置', 250, top + 162, 180, 30, {
      parent: resources,
      fontSize: 15,
      fontWeight: 600,
    });
    add('deployment', '模型与资源配置', 1180, top + 162, 180, 30, {
      parent: resources,
      kind: 'button',
      command: 'deployment',
      designKey: 'core/button',
      fill: '#f2f5f9',
      radius: 4,
    });
    for (const [index, role] of ['Prefill', 'Decode', 'routing proxy', 'llm-d router'].entries()) {
      const compute = index < 2;
      const x = 250 + (index % 2) * 574,
        y = top + (compute ? 208 : 906);
      const block = panel(
        'role-' + role,
        role,
        x,
        y,
        560,
        compute ? 682 : 302,
        '#f8f9fc',
        'core/card',
        resources,
      );
      add('role-title-' + role, role, x + 20, y + 10, 182, 30, {
        parent: block,
        fontWeight: 600,
        fontSize: 15,
      });
      add('role-subtitle-' + role, compute ? '推理计算角色' : '路由角色', x + 212, y + 10, 204, 30, {
        parent: block,
        color: '#626262',
      });
      let offset = 54;
      function setting(key: string, caption: string, value: string, items?: string[]) {
        const k = role + ' ' + key;
        add('label-' + k, caption, x + 10, y + offset, 132, 30, {
          parent: block,
          align: 'right',
          color: '#626262',
        });
        add('field-' + k, value, x + 156, y + offset, 390, 30, {
          parent: block,
          name: k,
          dataKey: k,
          kind: items ? 'select' : 'input',
          designKey: items ? 'core/select' : 'core/input',
          initialValue: value,
          required: false,
          ...(items ? { options: items } : {}),
          fill: '#ffffff',
          border: '#c4ccdc',
          borderWidth: 1,
          radius: 3,
        });
        offset += 40;
      }
      setting('实例数', '实例数', compute ? '2' : '1');
      setting(
        '镜像',
        '推理镜像',
        compute ? 'vllm/vllm-openai:v0.10.2' : 'ghcr.io/llm-d/llm-d-inference-scheduler:v0.2.0',
      );
      if (compute) {
        setting('GPU类型', 'GPU 类型', 'NVIDIA', ['NVIDIA', 'AMD']);
        setting('GPU型号', 'GPU 型号', 'H100', ['H100', 'A100']);
      }
      setting('CPU', '单实例 CPU (Core)', compute ? '8' : '2');
      setting('内存', '单实例内存 (Gi)', compute ? '32' : '4');
      if (compute) {
        setting('分布式', '分布式推理', '关闭', ['关闭', '开启']);
        setting('节点数', '节点数', '1');
        setting('单机卡数', '单实例卡数', '4');
        for (const k of ['TP', 'DP', 'PP']) setting(k, k, k === 'TP' ? '4' : '1');
        setting('EP', '启用专家并行', '关闭', ['关闭', '开启']);
        setting('KV Cache Offload', 'KV Cache Offload', '关闭', ['关闭', '开启']);
      }
      setting('网卡数', '每实例网卡数', '0');
    }
    const footerStart = elements.length;
    const footer = panel('footer', '底部操作栏', 210, 890, 1230, 50, '#ffffff', 'core/toolbar');
    add(
      'hint-submit',
      update ? '提交后进入更新中' : '本地模拟部署 · 提交前校验 GPU 与网卡容量',
      230,
      900,
      520,
      30,
      { parent: footer, fontSize: 12, color: '#999999' },
    );
    add('cancel', '取消', 1146, 900, 74, 30, {
      parent: footer,
      kind: 'button',
      action: 'navigate',
      target: target.id,
      designKey: 'core/text-button',
    });
    add('preview-yaml', '预览 YAML', 1229, 900, 98, 30, {
      parent: footer,
      kind: 'button',
      command: 'yaml',
      designKey: 'core/button',
      fill: '#e4e8ef',
      radius: 5,
    });
    primary('submit', update ? '提交更新' : '提交并部署', target.id, 1337, 900, true);
    Object.assign(elements.at(-1)!, {
      parent: footer,
      width: 83,
      height: 30,
      operation: update ? 'update' : 'create',
    });
    for (const e of elements.slice(footerStart)) e.y += height - 940;
  } else if (form.test(name)) {
    const group = panel('form', '基本信息', 224, 124, 776, 416, '#ffffff', 'core/form', body);
    add('heading', '基本信息', 236, 130, 240, 28, { parent: group, fontWeight: 600 });
    fields(name, markdown).forEach((label, i) => {
      const y = 172 + i * 45;
      const row = panel('item-' + label, label, 236, y, 720, 34, '#ffffff', undefined, group);
      const hydra = /Hydra/i.test(name);
      if (label === '功能用例') {
        const caseGroups = testGroups(markdown);
        add('cases', '功能用例 · 健康检查必选，配置其他用例', 436, y, 410, 34, {
          parent: row,
          kind: 'button',
          caseGroups,
          command: 'cases',
          designKey: 'core/button',
          fill: '#f2f5f9',
        });
        return;
      }
      const items =
        hydra && label === '部署方式'
          ? ['优选模板', '通用模板']
          : Object.hasOwn(options, label)
            ? options[label]
            : undefined;
      const initial =
        label === 'YAML' && /编辑 YAML|导出模板|保存为部署模板|编辑模板/.test(name)
          ? 'modelName: Qwen3-235B-A22B\nframework: llm-d\ngpuType: NVIDIA\nreplicas: 1'
          : hydra
            ? new Map([
                ['目标集群', 'prod-gpu-cluster'],
                ['命名空间', 'inference'],
                ['模型访问名称', 'Qwen3-235B-A22B'],
                ['PVC名称', 'model-weights'],
                ['模型子路径', '/models/Qwen3-235B-A22B'],
              ]).get(label)
            : undefined;
      const locked = hydra
        ? /目标集群|命名空间|PVC名称|模型子路径/.test(label)
        : /更新服务/.test(name) && /部署方式|集群|命名空间|推理模式|服务名称/.test(label);
      const required =
        !items &&
        (!/镜像|实例数/.test(label) || /扩缩容/.test(name)) &&
        !/描述|使用说明|功能用例/.test(label);
      add('label-' + label, label + (required ? ' *' : ''), 244, y, 180, 34, { parent: row });
      add('field-' + label, initial ?? items?.[0] ?? '请输入' + label, 436, y, 410, 34, {
        parent: row,
        name: label,
        dataKey: label === '测试任务名称' ? '任务名称' : label,
        required,
        readonly: locked,
        hints: { disabled: locked, ...(/实例数|副本数/.test(label) ? { type: 'number' } : {}) },
        ...(initial ? { initialValue: initial } : {}),
        kind: items ? 'select' : 'input',
        ...(items ? { options: items } : {}),
        designKey: label === 'YAML' ? 'extend/code-editor' : items ? 'core/select' : 'core/input',
        fill: '#f2f5f9',
        radius: 4,
      });
    });
    if (/扩缩容/.test(name))
      add('resize', '各角色目标实例数', 236, 272, 164, 34, {
        kind: 'button',
        command: 'topology',
        designKey: 'core/button',
        fill: '#f2f5f9',
      });
    if (/导入模板|编辑模板/.test(name))
      add('upload', '选择 YAML 文件', 236, 362, 164, 34, {
        kind: 'button',
        command: 'upload',
        designKey: 'core/button',
        fill: '#f2f5f9',
      });
    if (/新建部署|更新服务/.test(name))
      add('deployment', '模型与资源配置', 236, 572, 158, 34, {
        kind: 'button',
        command: 'deployment',
        designKey: 'core/button',
        fill: '#f2f5f9',
      });
    if (!testing && !/扩缩容/.test(name))
      add('preview-yaml', '预览 YAML', 678, 572, 144, 34, {
        kind: 'button',
        command: 'yaml',
        designKey: 'core/button',
        fill: '#f2f5f9',
      });
    primary(
      'submit',
      /扩缩容/.test(name)
        ? '提交扩缩容'
        : /部署/.test(name) && !template
          ? '确认并部署'
          : testing
            ? '保存测试'
            : '保存',
      target.id,
      844,
      572,
      true,
    );
    elements[elements.length - 1]!.operation = /保存为|导出模板/.test(name)
      ? 'export'
      : /编辑|更新|扩缩容/.test(name)
        ? 'update'
        : 'create';
  } else {
    const info = panel('summary', '概览', 224, 132, 776, 400, '#ffffff', undefined, body);
    const details = resource
      ? [
          ['资源类型', 'Pod'],
          ['集群', 'prod-gpu-cluster'],
          ['命名空间', 'inference'],
          ['所属服务', 'qwen3-235b-prod'],
          ['状态', 'Running'],
          ['所属节点', 'gpu-node-1'],
        ]
      : /监控/.test(name)
        ? [['时间范围', '最近 1 小时']]
        : testing
          ? [
              ['任务名称', records[0]!],
              ['目标服务', options['目标服务']![0]!],
              ['服务版本', 'v1'],
              ['测试范围', '功能测试'],
              ['创建时间', '2026-11-09 10:20:00'],
              ['报告生成时间', '2026-11-21 10:35'],
              ['状态', '已完成'],
              ['测试结果', '部分通过'],
            ]
          : [
              [column, records[0]!],
              ['状态', statuses[0]!],
              ['集群', 'prod-gpu-cluster'],
              ['命名空间', 'inference'],
            ];
    if (testing) elements.find((e) => e.id === info)!.caseGroups = testGroups(markdown);
    details.forEach(([k, v], i) => {
      add('key-' + k, k!, 244, 146 + i * 52, 160, 36, { parent: info });
      add('value-' + k, v!, 420, 146 + i * 52, 536, 36, { parent: info, dataKey: k!, fontWeight: 600 });
    });
    if (/模型服务详情|拓扑与配置/.test(name)) {
      add('manage', '服务操作', 850, 62, 134, 34, {
        kind: 'button',
        command: 'actions',
        designKey: 'core/button',
        commands: ['sync', 'pause', 'complete', 'resources', 'copy', 'yaml', 'delete'],
      });
      add('topology', '角色与资源配置', 512, 572, 160, 34, {
        kind: 'button',
        command: 'topology',
        designKey: 'core/button',
        fill: '#f2f5f9',
      });
    }
    if (/监控/.test(name))
      add('monitor', '打开 Grafana', 512, 572, 148, 34, {
        kind: 'button',
        command: 'monitor',
        designKey: 'core/button',
        fill: '#f2f5f9',
      });
    const controls: [string, NonNullable<FigElement['command']>][] = resource
      ? [
          ['前往 Kpanda', 'kpanda'],
          ['查看日志', 'logs'],
          ['查看 YAML', 'yaml'],
        ]
      : /监控/.test(name)
        ? []
        : testing
          ? [
              ['下载报告', 'report'],
              ['测试项结果', 'results'],
            ]
          : template
            ? [['查看 YAML', 'yaml']]
            : [
                ['资源列表', 'resources'],
                ['访问方式', 'copy'],
              ];
    controls.forEach(([text, command], i) =>
      add('action-' + command, text, 230 + i * 136, 572, 128, 34, {
        command,
        kind: 'button',
        designKey: 'core/button',
        fill: '#f2f5f9',
      }),
    );
    const next = pages.find(
      (p) =>
        p.id !== id &&
        (testing
          ? /报告|编辑测试/.test(p.name)
          : template
            ? /编辑模板/.test(p.name)
            : resource
              ? /资源列表/.test(p.name)
              : /拓扑|配置/.test(p.name)),
    );
    if (next) primary('next', next.name, next.id, 844, 572);
  }
  return { id, name, width, height, elements };
}
