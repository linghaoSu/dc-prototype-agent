import parts from './dce6-table.json' with { type: 'json' };
import { usePart } from './layouts.js';
import { applyScene } from './scenes.js';
import type { FigElement, FigScreen } from '@open-design/contracts';

import { consoleScreen } from './console.js';

function targets(markdown: string, title: string) {
  const pages = new Map<string, string>();
  for (const line of markdown.split('\n')) {
    const match = /^\s*[-*]\s+([^（(:：]+)[（(:：]([^）)\n]+)/.exec(line);
    if (!match) continue;
    const files = match[1]!.split(/\s*[/、,，]\s*/);
    if (!files.every((file) => /^`?[\w-]{1,80}\.html`?$/.test(file.trim()))) continue;
    const title = match[2]!.trim();
    const pair = /^(.+?)列表与详情$/.exec(title);
    const labels = pair ? [pair[1] + '列表', pair[1] + '详情'] : title.split(/[、与]/);
    for (const [i, file] of files.entries()) {
      const label = files.length > 1 && labels.length === files.length ? labels[i]! : title;
      pages.set(file.trim().replaceAll('`', '').slice(0, -5), label.slice(0, 44));
      if (pages.size === 16) break;
    }
    if (pages.size === 16) break;
  }
  if (!pages.size) {
    for (const match of markdown.matchAll(/^##\s+(.+)$/gm)) {
      const label = match[1]!
        .replace(/[（(]P[0-9O][)）]/gi, '')
        .trim()
        .slice(0, 36);
      if (
        /列表|部署|详情|编辑|报表|配置|管理|创建|新建|历史版本|运行监控|扩缩容|导入模板|导出模板|更新服务|测试报告|下载报告|list|create|detail/i.test(
          label,
        )
      )
        pages.set(label, label);
      if (pages.size === 12) break;
    }
  }
  if (!pages.size) pages.set('overview', title.slice(0, 42));
  return [...pages].map(([id, name]) => ({ id, name }));
}

const fields = [
  '模型服务名称',
  '模型访问名称',
  '集群',
  '命名空间',
  '推理模式',
  '部署模板',
  'GPU 类型',
  '副本数',
  '测试名称',
  '测试类型',
  '任务名称',
  '测试项目',
  '目标服务',
  '模板名称',
  '配置文件',
  '镜像',
  '描述',
];
function fieldOptions(name: string) {
  if (name === '集群') return ['prod-gpu-cluster', 'dev-ascend-cluster'];
  if (name === '命名空间') return ['inference', 'default'];
  if (name === '推理模式') return ['单机', '分布式'];
  return undefined;
}

/** Deterministic starter layouts. Authoring never imports or executes the reference HTML. */
export function composeScreens(markdown: string, title: string): FigScreen[] {
  const pages = targets(markdown, title);
  if (/模型服务|推理加速|模型测试|部署模板|InferY|Hydra/i.test(title + markdown))
    return pages.flatMap((page) => {
      const screen = consoleScreen(page, pages, markdown, title);
      if (
        !/编辑模板|导入模板|保存为部署模板|导出模板/.test(page.name) ||
        !screen.elements.some((e) => e.dataKey === 'YAML')
      )
        return [applyScene(screen, markdown)];
      const edit = /编辑模板/.test(page.name);
      let workspaceId = page.id + '-workspace';
      while (pages.some((p) => p.id === workspaceId)) workspaceId += '-2';
      const entry = edit ? consoleScreen({ ...page, id: workspaceId }, pages, markdown, title) : screen;
      if (edit) {
        entry.name = page.name + ' · 工作空间';
        const notice = screen.elements.find((e) => e.id.endsWith('/heading'))!;
        notice.hints = { workspaceTarget: workspaceId };
      }
      let settingsId = entry.id + '-settings';
      while (pages.some((p) => p.id === settingsId)) settingsId += '-2';
      const settings = consoleScreen({ ...page, id: settingsId }, pages, markdown, title);
      settings.name = page.name + ' · 模板信息';
      for (const [board, target, stage] of [
        [entry, settings.id, 'yaml'],
        [settings, entry.id, 'metadata'],
      ] as const) {
        const submit = board.elements.find((e) => e.operation)!;
        submit.hints = { ...submit.hints, templateStage: stage, peer: target, editTemplate: edit };
      }
      return [
        ...(edit ? [applyScene(screen, markdown)] : []),
        applyScene(entry, markdown),
        applyScene(settings, markdown),
      ];
    });
  return pages.map(({ id, name }, index) => {
    const elements: FigElement[] = [];
    const add = (
      key: string,
      kind: FigElement['kind'],
      text: string,
      x: number,
      y: number,
      width: number,
      height: number,
      extra: Partial<FigElement> = {},
    ) => {
      elements.push({
        id: id + '/' + key,
        name: text || key,
        kind,
        text,
        x,
        y,
        width,
        height,
        radius: 5,
        fontSize: 14,
        fontWeight: 400,
        color: '#293141',
        fill: '#ffffff',
        ...extra,
      });
    };
    const label = (
      key: string,
      value: string,
      x: number,
      y: number,
      width: number,
      extra: Partial<FigElement> = {},
    ) => add(key, 'text', value, x, y, width, 28, { fill: 'transparent', ...extra });
    const button = (
      key: string,
      value: string,
      x: number,
      y: number,
      target: string,
      secondary = false,
      submit = false,
    ) =>
      add(key, 'button', value, x, y, 148, 36, {
        designKey: 'core/button',
        component: 'dao-button',
        props: { type: secondary ? 'secondary' : 'primary', size: 'md', nativeType: 'button' },
        color: secondary ? '#283342' : '#ffffff',
        fill: secondary ? '#e4e7ed' : '#226bdb',
        action: submit ? 'submit' : 'navigate',
        target,
        fontWeight: 500,
      });
    add('bar', 'panel', '', 0, 0, 1040, 52, {
      fill: '#282e38',
      radius: 0,
      name: '顶栏',
      designKey: 'core/header',
      component: 'dao-header',
      props: {},
    });
    label('product', title.slice(0, 52), 28, 12, 900, { color: '#ffffff', fontWeight: 600, fontSize: 16 });
    label('heading', name, 30, 79, 740, { fontSize: 22, fontWeight: 600 });
    add('body', 'panel', '', 28, 134, 984, 430, {
      name: '内容区',
      designKey: 'core/card',
      component: 'dao-card',
      props: { type: 'standard' },
    });
    const form = /新建|导入|编辑|更新|扩缩容|部署$|保存为|创建|create|edit/i.test(name);
    const list = /列表|筛选|记录|任务列表|list/i.test(name);
    const next = pages[index + 1] ?? pages[0]!;
    const home = pages[0]!;
    if (list) {
      add('filter', 'input', '搜索名称', 52, 158, 320, 38, {
        designKey: 'core/input',
        component: 'dao-input',
        props: { size: 'md' },
        fill: '#f3f6fa',
        action: 'filter',
      });
      const tableY = 214;
      const inset = parts.cell.inset;
      const tableWidth = 936;
      const slot = (role: keyof typeof parts, parent: string) => {
        const e = elements.at(-1)!;
        e.parent = id + '/' + parent;
        usePart(e, role);
      };
      add('table', 'panel', '', 52, tableY, tableWidth, parts.header.height + parts.row.height * 4, {
        name: '表格',
        fill: parts.row.line,
        radius: 0,
      });
      slot('table', 'body');
      add('columns', 'panel', '', 52, tableY, tableWidth, parts.header.height - 1, {
        name: '表头',
        fill: '#f6f7f9',
        radius: 0,
      });
      slot('header', 'table');
      ['名称', '状态', '操作'].forEach((v, i) => {
        label('column' + i, v, [52 + inset, 536, 824][i]!, tableY + 1, 142);
        slot('heading', 'columns');
      });
      const examples = [
        ...new Set(markdown.match(/\b(?:qwen|llama|deepseek|glm|mistral)[a-z0-9.-]{1,38}\b/gi) ?? []),
      ];
      for (let i = 0; i < 4; i++) {
        const top = tableY + parts.header.height + i * parts.row.height;
        const y = top + Math.floor((parts.row.height - 28) / 2);
        const record = 'record-' + i;
        add(record, 'panel', '', 52, top, tableWidth, parts.row.height - 1, {
          name: '数据行 ' + (i + 1),
          radius: 0,
        });
        slot('row', 'table');
        label(
          'row' + i,
          examples[i] || name.replace(/列表.*$/, '') + '-' + String(i + 1).padStart(2, '0'),
          52 + inset,
          y,
          444,
        );
        slot('cell', record);
        label('status' + i, i === 2 ? '待处理' : '运行中', 536, y, 160, {
          color: i === 2 ? '#9d640a' : '#148752',
        });
        slot('cell', record);
        const dest = pages.find((p) => p.id !== id && /详情|配置|编辑/.test(p.name)) ?? next;
        button('open' + i, dest.name.slice(0, 9), 824, y - 4, dest.id, true);
        elements.at(-1)!.parent = id + '/' + record;
      }
    } else if (form) {
      const terms = fields.filter((f) => markdown.includes(f));
      const selected = terms.length ? terms.slice(0, 6) : ['名称', '描述'];
      selected.forEach((field, i) => {
        const options = fieldOptions(field);
        label('label-' + field, field, 62, 169 + i * 63, 216);
        add(
          'field-' + field,
          options ? 'select' : 'input',
          options?.[0] ?? '请输入' + field,
          280,
          164 + i * 63,
          654,
          39,
          {
            name: field,
            designKey: options ? 'core/select' : 'core/input',
            component: options ? 'dao-select' : 'dao-input',
            props: options ? { size: 'md', multiple: false, clearable: false } : { size: 'md' },
            fill: '#f3f6fa',
            ...(options ? { options } : {}),
          },
        );
      });
      button('submit', name.includes('部署') ? '提交并部署' : '保存', 864, 590, home.id, false, true);
    } else {
      const lines = markdown
        .split('\n')
        .map((s) => s.trim())
        .filter((s) => /^[-*]\s+[^\x60]|^#{2,4}\s+/.test(s) && !s.includes('.html') && !/https?:/i.test(s))
        .map((s) =>
          s
            .replace(/^[-*# ]+/, '')
            .replace(/<[^>]+>/g, '')
            .slice(0, 58),
        )
        .filter(Boolean);
      const offset = Math.max(
        0,
        lines.findIndex((s) => s.includes(name.slice(0, 4))),
      );
      const content = lines.slice(offset, offset + 7);
      if (!content.length) content.push(name);
      content.forEach((v, i) =>
        label('detail' + i, v, 60, 167 + i * 52, 900, { fontWeight: i === 0 ? 600 : 400 }),
      );
    }
    if (index > 0) button('back', '返回', 28, 590, home.id, true);
    if (pages.length > 1) button('next', next.name.slice(0, 9), 864, 74, next.id);
    return { id, name, width: 1040, height: 652, elements };
  });
}
