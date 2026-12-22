// A source reference points to an item in the PRD. It is never a component id.
export type FigPageRole = 'list' | 'create' | 'detail' | 'edit' | 'dialog' | 'yaml' | 'steps' | 'other';
export type FigPageSpec = {
  name: string;
  purpose: string;
  role: FigPageRole;
  later: boolean;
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
  const output = input.map((item: FigGroup) => {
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
      return {
        name: title,
        purpose: short(p.purpose || title, 300),
        role: p.role,
        later: p.later === true,
      };
    });
    if (
      !Array.isArray(item.columns) ||
      !Array.isArray(item.rows) ||
      item.columns.length > 12 ||
      item.rows.length > 10
    )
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
  for (const g of output)
    for (const r of g.relations) if (!names.has(r.group)) throw Error('找不到关联组 · ' + r.group);
  return output;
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
