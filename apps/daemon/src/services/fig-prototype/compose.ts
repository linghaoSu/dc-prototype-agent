import type { FigElement, FigScreen } from '@open-design/contracts';

function targets(markdown: string, title: string) {
  const pages = new Map<string, string>();
  for (const match of markdown.matchAll(/^\s*[-*]\s+`?([\w-]{1,80})\.html`?\s*[（(:：]([^）)\n]+)/gm)) {
    pages.set(match[1]!, match[2]!.trim().slice(0, 44));
    if (pages.size === 16) break;
  }
  if (!pages.size) {
    for (const match of markdown.matchAll(/^##\s+(.+)$/gm)) {
      const label = match[1]!
        .replace(/[（(]P[0-9O][)）]/gi, '')
        .trim()
        .slice(0, 36);
      if (/列表|部署|详情|编辑|报表|配置|管理|创建|新建|list|create|detail/i.test(label)) pages.set(label, label);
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
        component: 'dao-button',
        props: { type: secondary ? 'secondary' : 'primary', size: 'md', nativeType: 'button' },
        color: secondary ? '#283342' : '#ffffff',
        fill: secondary ? '#e4e7ed' : '#226bdb',
        action: submit ? 'submit' : 'navigate',
        target,
        fontWeight: 500,
      });
    add('bar', 'panel', '', 0, 0, 1040, 52, { fill: '#282e38', radius: 0, name: '顶栏' });
    label('product', title.slice(0, 52), 28, 12, 900, { color: '#ffffff', fontWeight: 600, fontSize: 16 });
    label('heading', name, 30, 79, 740, { fontSize: 22, fontWeight: 600 });
    add('body', 'panel', '', 28, 134, 984, 430, { name: '内容区' });
    const form = /新建|导入|编辑|更新|扩缩容|部署$|保存为|创建|create|edit/i.test(name);
    const list = /列表|筛选|记录|任务列表|list/i.test(name);
    const next = pages[index + 1] ?? pages[0]!;
    const home = pages[0]!;
    if (list) {
      add('filter', 'input', '搜索名称', 52, 158, 320, 38, {
        component: 'dao-input',
        props: { size: 'md' },
        fill: '#f3f6fa',
        action: 'filter',
      });
      ['名称', '状态', '操作'].forEach((v, i) =>
        label('column' + i, v, [56, 536, 824][i]!, 222, 142, { fontWeight: 600 }),
      );
      const examples = [
        ...new Set(markdown.match(/\b(?:qwen|llama|deepseek|glm|mistral)[a-z0-9.-]{1,38}\b/gi) ?? []),
      ];
      for (let i = 0; i < 4; i++) {
        const y = 266 + i * 67;
        label(
          'row' + i,
          examples[i] || name.replace(/列表.*$/, '') + '-' + String(i + 1).padStart(2, '0'),
          56,
          y,
          444,
        );
        label('status' + i, i === 2 ? '待处理' : '运行中', 536, y, 160, {
          color: i === 2 ? '#9d640a' : '#148752',
        });
        const dest = pages.find((p) => p.id !== id && /详情|配置|编辑/.test(p.name)) ?? next;
        button('open' + i, dest.name.slice(0, 9), 824, y - 4, dest.id, true);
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
