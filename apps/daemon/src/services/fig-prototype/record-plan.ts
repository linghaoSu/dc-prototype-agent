// Compile explicit data and behavior from the requirement. This stage has
// no access to the Sketch catalogue. Unknown values stay unresolved.
type Section = { name: string; body: string };
export interface RecordInput {
  key: string;
  label: string;
  required: boolean;
  unique: boolean;
  limit?: number;
  options?: string[];
  value?: string;
}
export interface RecordPlan {
  product: string;
  workspace?: string;
  navigation: string;
  list: Section;
  create?: Section;
  detail?: Section;
  labels: string[];
  columns: string[];
  rows: string[][];
  fields: RecordInput[];
  search?: string;
  filters: string[];
  empty: boolean;
  defaults: Record<string, string>;
  submit?: string;
  transition?: { action: string; from: string; to: string };
  issues: string[];
}
export function sections(markdown: string) {
  const chunks = markdown.split(/^##[ \t]+/m);
  return chunks.slice(1).flatMap((chunk) => {
    const [title, ...body] = chunk.split(/\r?\n/);
    return title?.trim() ? [{ name: title.trim(), body: body.join('\n') }] : [];
  });
}
function tabular(section: Section) {
  const lines = section.body.split(/\r?\n/).map((s) => s.trim());
  const split = (line: string) =>
    line
      .replace(/^\||\|$/g, '')
      .split('|')
      .map((s) => s.trim().replace(/\*\*/g, ''));
  const divider = lines.findIndex((s) => s.includes('|') && split(s).every((c) => /^:?-{3,}:?$/.test(c)));
  if (divider <= 0) return;
  const columns = split(lines[divider - 1]!);
  const rows: string[][] = [];
  for (const line of lines.slice(divider + 1)) {
    if (!line.includes('|')) break;
    rows.push(split(line));
  }
  return { columns, rows };
}
const inputLines = (section: Section) =>
  section.body
    .split(/\r?\n/)
    .map((s) =>
      s
        .trim()
        .replace(/^(?:[-*+]|\d+[.、])\s*/, '')
        .replace(/\*\*/g, ''),
    )
    .flatMap((s) => {
      const match = /^([^，,。；：:\n]{1,32}?)[：:\s（(]*(必填|必选|选填|可选填)[）)]?(.*)/.exec(s);
      return match
        ? [
            {
              label: match[1]!.trim(),
              required: match[2]!.startsWith('必'),
              choice: match[2] === '必选',
              text: match[3]!,
            },
          ]
        : [];
    });
const clicked = (s: string) =>
  Array.from(s.matchAll(/(?:点击|单击|选择|按下)\s*[「“【]([^」”】\n]{1,32})[」”】]/g), (m) => m[1]!);
function choices(text: string) {
  const values = /(?:从|可选|选项(?:为|是)?[：:]?)\s*([^，。；\n]{1,240}?)(?:中选择|中选取|[，；。]|$)/.exec(
    text,
  )?.[1];
  if (!values) return;
  return values
    .split(/、|或|\s*\/\s*/)
    .map((v) => v.replace(/[「」“”]/g, '').trim())
    .filter(Boolean);
}
function actionFor(section: Section, label: string) {
  return section.body.includes(label) || clicked(section.body).includes(label);
}
export const fieldKey = (index: number) => 'field' + index;
export function recordPlan(markdown: string): RecordPlan | undefined {
  const pages = sections(markdown);
  const lists = pages.filter(
    (p) => tabular(p) && /搜索|筛选|查看详情|进入详情|列表|查询/.test(p.name + p.body),
  );
  const forms = pages.filter((p) => inputLines(p).length);
  if (lists.length !== 1 || forms.length > 1 || pages.length > 3) return;
  const list = lists[0]!,
    create = forms[0];
  const detail = pages.find((p) => p !== list && p !== create && /详情|明细|展示所选/.test(p.name + p.body));
  if (create === list || pages.some((p) => p !== list && p !== create && p !== detail)) return;
  // A schema/acceptance table alone does not establish a navigable collection.
  if (!/点击|搜索|筛选/.test(list.body) || (!create && !detail && !/搜索|筛选/.test(list.body))) return;
  const { columns, rows } = tabular(list)!;
  const issues: string[] = [];
  if (
    columns.length < 2 ||
    columns.some((c) => !c || c.length > 18) ||
    new Set(columns).size !== columns.length
  )
    issues.push('表头需要至少两个不重复的短字段');
  if (
    !rows.length ||
    rows.some((r) => r.length !== columns.length || !r[0]?.trim()) ||
    new Set(rows.map((r) => r[0])).size !== rows.length
  )
    issues.push('请提供列数一致且首列可区分的示例记录');
  const intro = markdown.split(/^##[ \t]+/m)[0]!;
  const workspace = /工作空间\s*[「“【]([^」”】\n]+)[」”】]/.exec(intro)?.[1];
  const navigation =
    /左侧导航(?:包含|显示|为|入口为)?\s*[「“【]([^」”】\n]+)[」”】]/.exec(intro)?.[1] ??
    list.name.replace(/列表$/, '');
  const product = /^#\s+(.+)$/m.exec(intro)?.[1]?.trim() ?? navigation;
  const labels = [...columns];
  const search = columns.find((c) => list.body.includes(c + '搜索') || list.body.includes('搜索' + c));
  const filters = columns.filter((c) =>
    list.body.split(/[，。；\n]/).some((phrase) => {
      if (!phrase.includes('筛选')) return false;
      const normalized = phrase
        .replace(/^(?:可以|支持|可)?(?:按|根据)?(?:筛选)?/, '')
        .replace(/(?:进行|组合)?筛选.*$/, '');
      return (
        normalized
          .split(/[、与和及]/)
          .map((s) => s.trim())
          .includes(c) || phrase.includes('筛选' + c)
      );
    }),
  );
  // Matching zero rows is an ordinary table state. Only select the
  // original empty Symbol, and leave its content to the design system.
  const empty = !!(search || filters.length || /没有匹配|无结果|空状态/.test(list.body));
  if (list.body.includes('搜索') && !search) issues.push('请指明搜索对应的列');
  if (list.body.includes('筛选') && !filters.length) issues.push('请指明筛选对应的列');
  if (!detail && /查看详情|进入详情/.test(list.body)) issues.push('缺少详情段落');
  if (!create && /点击[「“【]?(?:新建|创建|添加)/.test(list.body)) issues.push('缺少录入字段与提交说明');
  if (/管理员(?:入口|视图)|底部(?:入口|切换)|管理视图/.test(intro))
    issues.push('请先核验带管理员入口的整栏导航');
  if (/批量(?:选|操作|删除)|拖拽|树形表格|可编辑表格|合并单元格/.test(list.body))
    issues.push('标准表格不支持此处的复杂行操作');
  const fields = (create ? inputLines(create) : []).map(({ label, text, choice, required }) => {
    if (!labels.includes(label)) labels.push(label);
    const key = fieldKey(labels.indexOf(label));
    const limit = Number(/(?:最多|不超过|上限为?)\s*(\d+)/.exec(text)?.[1]);
    const unique = /重名|唯一|(?:禁止|不能|不可)重复/.test(text);
    const options = choices(text);
    const value = /默认(?:选择|为)?\s*([^，。；\n]+)/
      .exec(text)?.[1]
      ?.replace(/[「」“”]/g, '')
      .trim();
    if ((choice && !options?.length) || (value && options && !options.includes(value)))
      issues.push(label + ' 的选项或默认值不完整');
    if (/多选|日期|上传|关联选择|联动/.test(text)) issues.push(label + ' 需要其他控件先例');
    return {
      key,
      label,
      required,
      unique,
      ...(limit ? { limit } : {}),
      ...(options ? { options } : {}),
      ...(value ? { value } : {}),
    };
  });
  if (new Set(fields.map((f) => f.key)).size !== fields.length) issues.push('请合并同名录入字段');
  const status = columns.find((c) => c.endsWith('状态'));
  const defaults: Record<string, string> = {};
  const submit = create && clicked(create.body).find((l) => !['取消', '返回'].includes(l));
  if (create) {
    if (!actionFor(list, create.name)) issues.push('请注明列表进入「' + create.name + '」的操作');
    if (!submit) issues.push('缺少提交动作的名称');
    if (!fields.some((f) => f.key === fieldKey(0) && f.required)) issues.push('列表首列应对应必填录入字段');
    for (const [i, c] of columns.entries()) {
      if (fields.some((f) => f.label === c)) continue;
      const pos = create.body.lastIndexOf(c + '为');
      const value =
        pos >= 0
          ? create.body
              .slice(pos + c.length + 1)
              .split(/[，,。；\n]/)[0]!
              .trim()
              .replace(/[「」“”]/g, '')
          : c === status
            ? /(?:新增|添加)[^。\n「“【]{0,16}[「“【]([^」”】]+)[」”】]/.exec(create.body)?.[1]
            : undefined;
      if (!value) issues.push('提交时「' + c + '」缺少取值依据');
      else defaults[fieldKey(i)] = value;
    }
  }
  let transition: RecordPlan['transition'];
  if (detail && /二次确认|再次确认|弹出确认/.test(detail.body)) {
    const action = clicked(detail.body)[0];
    const allowed = detail.body
      .split(/[。；\n]/)
      .find((s) => s.includes('只允许') || s.includes('仅限') || s.includes('仅允许'));
    const states = new Set(rows.map((row) => row[columns.indexOf(status ?? '')]).filter(Boolean));
    if (status) states.add(defaults[fieldKey(columns.indexOf(status))]);
    const from = [...states].filter((v) => v && allowed?.includes(v));
    const to = /(?:变为|更改为|改为|更新为)\s*[「“【]([^」”】]+)[」”】]/.exec(detail.body)?.[1];
    if (!status || !action || !to || from.length !== 1 || action.length > 8)
      issues.push('确认操作需要明确的按钮、允许状态和目标状态');
    else transition = { action, from: from[0]!, to };
  }
  if (detail && labels.length > 6) issues.push('摘要卡片最多有 6 个原始属性位');
  if (fields.length > 9) issues.push('当前单组表单可布置的字段不足');
  if ([product, navigation, workspace].some((s) => s && s.length > 18))
    issues.push('导航文字超过已验证的插槽容量');
  return {
    product,
    navigation,
    ...(workspace ? { workspace } : {}),
    list,
    ...(create ? { create } : {}),
    ...(detail ? { detail } : {}),
    columns,
    labels,
    rows,
    fields,
    defaults,
    issues,
    ...(submit ? { submit } : {}),
    empty,
    ...(search ? { search } : {}),
    filters,
    ...(transition ? { transition } : {}),
  };
}
