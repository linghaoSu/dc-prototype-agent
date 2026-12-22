// Compile explicit data and behavior from the requirement. This stage has
// no access to the Sketch catalogue. Unknown values stay unresolved.
import type { FigRecordFlow } from '@open-design/contracts';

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
  extensible?: boolean;
  primaryLabel?: string;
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
  transition?: NonNullable<FigRecordFlow['transition']> & { action: string };
  issues: string[];
}
export function sections(markdown: string) {
  const chunks = markdown.split(/^##[ \t]+/m);
  return chunks.slice(1).flatMap((chunk) => {
    const [title, ...body] = chunk.split(/\r?\n/);
    return title?.trim() ? [{ name: title.trim(), body: body.join('\n') }] : [];
  });
}

// Product documents include context, acceptance checks and implementation
// notes alongside screens. Only classify these for planning. The journal and
// source digest always use the complete, unchanged requirement.
const contextHeading =
  /^(?:需求描述|需求背景|概述|背景(?:与目标)?|目标|业务背景|需求概述|用户故事|使用场景|导航与入口|项目说明|页面说明|范围)$/;
const checksHeading =
  /^(?:验收(?:条件|标准|用例|场景|规则|清单)|测试用例|非功能需求|变更记录|待确认(?:问题|事项)?|附录)(?:[（(：: ].*)?$/;
const cleanHeading = (s: string) =>
  s
    .replace(/\*\*/g, '')
    .replace(/^(?:\d+(?:\.\d+)*[.、 ]+|[一二三四五六七八九十]+、)\s*/, '')
    .trim();
export function recordSections(markdown: string) {
  const intro = [markdown.split(/^##[ \t]+/m)[0]!];
  const pages: Section[] = [];
  for (const section of sections(markdown)) {
    const name = cleanHeading(section.name);
    if (checksHeading.test(name)) continue;
    // Feishu may serialize a check heading as a bold paragraph. Strip this
    // subsection from layout discovery only, regardless of its markup.
    const lines = section.body.split(/\r?\n/);
    const checks = lines.findIndex((line) =>
      checksHeading.test(cleanHeading(line.trim().replace(/^#{3,6}\s+/, ''))),
    );
    const body = lines
      .slice(0, checks < 0 ? undefined : checks)
      .join('\n')
      .replace(/\*\*/g, '')
      .replace(/`([^`\n]+)`/g, '$1');
    if (contextHeading.test(name) && !tabular({ name, body })) intro.push(body);
    else pages.push({ name, body });
  }
  return { intro: intro.join('\n'), pages };
}
function tabular(section: Section) {
  const lines = section.body.split(/\r?\n/).map((s) => s.trim());
  const split = (line: string) =>
    line
      .replace(/^\||\|$/g, '')
      .split('|')
      .map((s) => s.trim().replace(/\*\*/g, ''));
  const divider = lines.findIndex((s, i) => {
    if (!i || !s.includes('|') || !split(s).every((c) => /^:?-+:?$/.test(c))) return false;
    const headers = split(lines[i - 1]!);
    return !(
      headers.some((c) => /^(?:预期(?:结果|行为)?|期望结果|验收标准)$/.test(c)) &&
      headers.some((c) => /^(?:用例|场景|操作|操作步骤|前置条件)$/.test(c))
    );
  });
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
      const match = /^([^|#，,。；：:\n]{1,32}?)[：:\s（(，,]*(必填|必选|选填|可选填)(?!项)[）)]?(.*)/.exec(
        s,
      );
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

// A rule can address several named columns, then qualify each one in
// separate clauses. Only infer controls from explicit field evidence.
function formFields(section: Section, columns: string[]) {
  const declarations = inputLines(section).filter(
    ({ label }) =>
      columns.includes(label) ||
      (!columns.some((c) => label.includes(c)) && !/点击|提交|校验|提示|去除/.test(label)),
  );
  const rules = section.body.replace(/[「」“”【】"]/g, '').split(/\r?\n/);
  const result: typeof declarations = [];
  const names = [...columns].sort((a, b) => b.length - a.length);
  for (const label of columns) {
    if (!label) continue;
    const explicit = declarations.filter((d) => d.label === label);
    const evidence: string[] = [];
    let required = false;
    let choice = false;
    for (const line of rules) {
      if (!line.includes(label) || line.includes('|')) continue;
      let previous = false;
      for (const part of line.split(/[。；;，,]/)) {
        const clause = part.trim();
        const pos = clause.indexOf(label);
        const direct =
          pos >= 0 &&
          !names.some((other) => other !== label && other.includes(label) && clause.includes(other));
        const group = direct && /(?:和|与|及|、)/.test(clause);
        const follows: boolean =
          previous && /^(?:按|去(?:除|掉)后|若|如|为空|均|必|最多|不超过|不能|不可|需|重[复名])/.test(clause);
        if (direct || follows) {
          const tail = direct ? clause.slice(pos + label.length) : clause;
          const fieldRule = group ? clause : tail;
          if (/必填|必选|不能为空|不得为空|不可为空/.test(fieldRule)) required = true;
          if (/必选/.test(fieldRule)) choice = true;
          if (/最多|不超过|上限|唯一|重名|查重|不能重复|不可重复|禁止重复/.test(tail)) evidence.push(tail);
        }
        previous = direct || (follows && !/必填|必选/.test(clause));
      }
    }
    if (!explicit.length && required) explicit.push({ label, required, choice, text: '' });
    for (const item of explicit) result.push({ ...item, text: [item.text, ...evidence].join('，') });
  }
  return [...result, ...declarations.filter((d) => !columns.includes(d.label))];
}
const clicked = (s: string) =>
  Array.from(s.matchAll(/(?:点击|单击|选择|按下)\s*[「“【"]([^」”】"\n]{1,32})[」”】"]/g), (m) => m[1]!);
function choices(text: string) {
  const values =
    /(?:从|可选(?:择|值(?:为|是)?)?|选项(?:为|是)?)[：:]?\s*([^，。；\n]{1,240}?)(?:中选择|中选取|[，；。]|$)/.exec(
      text,
    )?.[1];
  if (!values) return;
  return values
    .split(/、|或|\s*\/\s*/)
    .map((v) => v.replace(/[「」“”【】"]/g, '').trim())
    .filter(Boolean);
}
function actionFor(section: Section, label: string) {
  return section.body.includes(label) || clicked(section.body).includes(label);
}
export const fieldKey = (index: number) => 'field' + index;
export function recordPlan(markdown: string): RecordPlan | undefined {
  const { pages, intro } = recordSections(markdown);
  const lists = pages.filter(
    (p) => tabular(p) && /搜索|筛选|查看详情|进入详情|列表|查询/.test(p.name + p.body),
  );
  if (lists.length !== 1 || pages.length > 3) return;
  const { columns, rows } = tabular(lists[0]!)!;
  const forms = pages.filter(
    (p) =>
      p !== lists[0] &&
      !/详情|明细/.test(p.name) &&
      (inputLines(p).length || (/必填|必选|不能为空/.test(p.body) && /提交|保存/.test(p.body))),
  );
  if (forms.length > 1) return;
  const list = lists[0]!,
    create = forms[0];
  const detail = pages.find((p) => p !== list && p !== create && /详情|明细|展示所选/.test(p.name + p.body));
  if (create === list || pages.some((p) => p !== list && p !== create && p !== detail)) return;
  // A schema/acceptance table alone does not establish a navigable collection.
  if (!/点击|搜索|筛选/.test(list.body) || (!create && !detail && !/搜索|筛选/.test(list.body))) return;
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
  const shell = intro + '\n' + list.body.split('|')[0];
  const workspace = /工作空间(?:为|是|[：:])?\s*[「“【"]([^」”】"\n]+)[」”】"]/.exec(shell)?.[1];
  const navigation =
    /左侧导航(?:包含|显示|为|入口为|[：:])?\s*[「“【"]([^」”】"\n]+)[」”】"]/.exec(shell)?.[1] ??
    list.name.replace(/列表$/, '');
  const product =
    Array.from(intro.matchAll(/^#[ \t]+(.+)$/gm), (m) => cleanHeading(m[1]!)).at(-1) ?? navigation;
  const labels = [...columns];
  const controls = list.body.replace(/[「」“”【】"]/g, '');
  const search = columns.find(
    (c) =>
      controls.includes(c + '搜索') ||
      controls.includes('搜索' + c) ||
      controls.includes(c + '模糊搜索') ||
      controls.includes(c + '进行搜索'),
  );
  const filters = columns.filter((c) =>
    controls.split(/[，。；\n]/).some((phrase) => {
      if (!phrase.includes('筛选')) return false;
      const normalized = phrase
        .replace(/^(?:可以|支持|可)?(?:按|根据)?(?:筛选)?/, '')
        .replace(/(?:进行|组合)?筛选.*$/, '');
      return (
        normalized
          .split(/[、与和及]/)
          .map((s) => s.trim())
          .includes(c) ||
        phrase.includes('筛选' + c) ||
        phrase.includes('按' + c + '筛选')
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
  if (/管理员(?:入口|视图)|底部(?:入口|切换)|管理视图/.test(shell))
    issues.push('请先核验带管理员入口的整栏导航');
  if (/批量(?:选|操作|删除)|拖拽|树形表格|可编辑表格|合并单元格/.test(list.body))
    issues.push('标准表格不支持此处的复杂行操作');
  const fields = (create ? formFields(create, columns) : []).map(({ label, text, choice, required }) => {
    if (!labels.includes(label)) labels.push(label);
    const key = fieldKey(labels.indexOf(label));
    const limit = Number(/(?:最多|不超过|上限为?)\s*(\d+)/.exec(text)?.[1]);
    const unique = /重名|唯一|查重|(?:禁止|不能|不可)重复/.test(text);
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
    const [entry, ...rest] = detail.body.split(/二次确认|再次确认|弹出确认/);
    const trigger = /(?:显示|展示|提供|出现)\s*[「“【"]([^」”】"\n]{1,32})[」”】"]\s*(?:按钮|入口|操作)/.exec(
      entry!,
    )?.[1];
    const action = trigger ?? clicked(entry!).find((l) => !['返回', '取消', '确认', '确定'].includes(l));
    const dialog = rest.join(' ');
    const confirm = clicked(dialog).find((l) => !['返回', '取消', '关闭', action].includes(l));
    const prompt = dialog
      .split(/[。；\n]/)
      .find((s) => /提示|展示|显示|包含/.test(s) && columns.some((c) => s.includes(c)));
    const context = columns.flatMap((c, i) => (prompt?.includes(c) ? [fieldKey(i)] : []));
    const allowed = detail.body
      .split(/[。；\n]/)
      .find((s) => /只允许|仅限|仅允许|仅(?:当|在|有|对)|仅[「“【]/.test(s));
    const states = new Set(rows.map((row) => row[columns.indexOf(status ?? '')]).filter(Boolean));
    if (status) states.add(defaults[fieldKey(columns.indexOf(status))]);
    const from = [...states].filter((v) => v && allowed?.includes(v));
    const to = /(?:变为|更改为|改为|更新为)\s*[「“【]([^」”】]+)[」”】]/.exec(detail.body)?.[1];
    if (!status || !action || !to || from.length !== 1 || action.length > 8)
      issues.push('确认操作需要明确的按钮、允许状态和目标状态');
    else {
      const success =
        /(?:确认成功|操作成功|成功后?|成功时)\s*[，,]?\s*(?:显示|提示|提示为)\s*[「“【]([^」”】\n]{1,80})[」”】]/.exec(
          detail.body,
        )?.[1] ??
        /(?:变为|更改为|改为|更新为)[^。；\n]{0,40}?(?:显示|提示)\s*[「“【"]([^」”】"\n]{1,80})[」”】"]/.exec(
          dialog,
        )?.[1];
      const repeat = /重复(?:提交|操作)[^。；\n]{0,12}提示\s*[「“【]([^」”】\n]{1,80})[」”】]/.exec(
        detail.body,
      )?.[1];
      transition = {
        action,
        ...(confirm ? { confirm } : {}),
        ...(context.length ? { context } : {}),
        ...(/隐藏|不再显示|仅(?:当|在)|仅显示/.test(detail.body) ? { hideWhenUnavailable: true } : {}),
        from: from[0]!,
        to,
        ...(success ? { success } : {}),
        ...(repeat ? { repeat } : {}),
      };
    }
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
