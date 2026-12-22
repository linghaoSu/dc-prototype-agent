// A source reference points to an item in the PRD. It is never a component id.
export type FigPageRole = 'list' | 'create' | 'detail' | 'edit' | 'dialog' | 'yaml' | 'steps' | 'other';
export type FigPageSpec = {
  name: string;
  purpose: string;
  role: FigPageRole;
  later: boolean;
  layout?: 'create' | 'detail';
  fields?: string[];
};
export type FigGroup = {
  id: string;
  name: string;
  locked: boolean;
  pages: FigPageSpec[];
  search?: string;
  filters?: string[];
  workspace?: string;
  relations?: { column: string; group: string }[];
  visible?: string[];
  inputs?: string[];
  columns: string[];
  rows: string[][];
};
export type FigGroups = { digest: string; revision: number; groups: FigGroup[] };
export type FigGroupRequest = Pick<FigGroups, 'digest' | 'revision'> &
  ({ operation: 'save'; groups: FigGroup[] } | { operation: 'lock' | 'unlock'; id: string });
export const figRoles: Record<FigPageRole, string> = {
  list: '列表',
  create: '创建表单',
  detail: '详情',
  edit: '编辑表单',
  dialog: '弹窗',
  yaml: 'YAML',
  steps: '分步表单',
  other: '待定',
};
function short(s: unknown, limit: number) {
  if (typeof s !== 'string' || !s.trim() || s.trim().length > limit || /[\r\n\0]/.test(s))
    throw Error('分组包含空白、过长或非法文本');
  return s.trim();
}
export function checkGroups(input: unknown, _body: string): FigGroup[] {
  if (!Array.isArray(input) || !input.length || input.length > 48) throw Error('请提供 1 至 48 个需求组');

  const ids = new Set<string>(),
    names = new Set<string>(),
    pages = new Set<string>();
  const output: FigGroup[] = input.map((item: FigGroup) => {
    const id = short(item?.id, 40),
      name = short(item.name, 48);
    if (!/^[a-z][a-z0-9-]*$/.test(id) || ids.has(id) || names.has(name))
      throw Error('组标识或名称重复、格式无效');
    ids.add(id);
    names.add(name);
    if (!Array.isArray(item.pages) || !item.pages.length || item.pages.length > 80)
      throw Error(name + ' 需要至少一个页面');
    const specs = item.pages.map((p) => {
      const title = short(p?.name, 96);
      if (pages.has(title) || !Object.hasOwn(figRoles, p.role) || typeof p.role !== 'string')
        throw Error('页面重复或类型无效 · ' + title);

      pages.add(title);
      if (p.layout !== undefined && !['create', 'detail'].includes(p.layout))
        throw Error(title + ' · 请指定表单或摘要布局');
      const fields = p.fields?.map((v) => short(v, 48));
      if (fields && (!fields.length || new Set(fields).size !== fields.length))
        throw Error(title + ' · 页面字段为空或重复');
      return {
        ...(p.layout ? { layout: p.layout } : {}),
        ...(fields ? { fields } : {}),
        name: title,
        purpose: short(p.purpose || title, 300),
        role: p.role,
        later: p.later === true,
      };
    });
    if (!Array.isArray(item.columns) || !Array.isArray(item.rows) || item.rows.length > 10)
      throw Error(name + ' 列或示例记录过多');
    const columns = item.columns.map((c) => short(c, 24));
    const rows = item.rows.map((row) => {
      if (!Array.isArray(row) || row.length !== columns.length) throw Error(name + ' 样例数据与列数不同');
      return row.map((v) => short(v, 64));
    });
    if (new Set(columns).size !== columns.length || new Set(rows.map((r) => r[0])).size !== rows.length)
      throw Error(name + ' 列名或首列值重复');
    const visible = (item.visible ?? columns).map((c) => short(c, 24));
    const inputs = (item.inputs ?? columns).map((c) => short(c, 24));
    for (const fields of [inputs, visible])
      if (new Set(fields).size !== fields.length || fields.some((c) => !columns.includes(c)))
        throw Error(name + ' 展示或输入字段需要与业务列一致');
    if (columns.length && visible[0] !== columns[0]) throw Error(name + ' 请将唯一标识放在首列');
    const filters = (item.filters ?? []).map((v) => short(v, 24));
    const relations = (item.relations ?? []).map((r) => ({
      column: short(r.column, 24),
      group: short(r.group, 48),
    }));
    if (
      filters.length > columns.length ||
      relations.length > columns.length ||
      [...filters, ...relations.map((r) => r.column), ...(item.search ? [item.search] : [])].some(
        (c) => !columns.includes(c),
      )
    )
      throw Error(name + ' 搜索、筛选和关联列必须出现在表头中');
    return {
      id,
      name,
      locked: item.locked === true,
      pages: specs,
      columns,
      visible,
      inputs,
      rows,
      filters,
      relations,
      ...(item.search ? { search: short(item.search, 24) } : {}),
      ...(item.workspace ? { workspace: short(item.workspace, 48) } : {}),
    };
  });
  for (const g of [...output])
    for (const r of g.relations ?? []) {
      if (names.has(r.group)) continue;
      let id = 'g' + (output.length + 1);
      while (ids.has(id)) id += 'x';
      ids.add(id);
      names.add(r.group);
      const title = pages.has(r.group) ? r.group + ' · ' + id : r.group;
      pages.add(title);
      output.push({
        id,
        name: r.group,
        locked: false,
        columns: [],
        rows: [],
        pages: [{ name: title, purpose: '关联目标待补充', role: 'other', later: false }],
      });
    }
  return output;
}
export function pageLayout(p: FigPageSpec) {
  if (p.role === 'list' || p.role === 'create' || p.role === 'detail') return p.role;
  return p.layout ?? (p.role === 'edit' || p.role === 'steps' ? 'create' : 'detail');
}
export function groupPages(group: FigGroup) {
  const counts = new Map<string, number>();
  return group.pages
    .filter((p) => !p.later)
    .map((page) => {
      const view = pageLayout(page);
      const index = (counts.get(view) ?? 0) + 1;
      counts.set(view, index);
      return { page, view, id: index === 1 ? view : view + '-' + index };
    });
}
export function parseGroupReply(text: string, body: string) {
  const data = JSON.parse(
    text
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/, ''),
  );
  const question = data?.question ? short(data.question, 600) : '';
  if (question && !data.groups?.length) return { question, groups: [] as FigGroup[] };
  if (!Array.isArray(data?.groups)) throw Error('没有收到分组清单');
  return {
    question,
    groups: checkGroups(
      data.groups.map((g: FigGroup, i: number) => ({ ...g, id: 'g' + (i + 1), locked: false })),
      body,
    ),
  };
}
