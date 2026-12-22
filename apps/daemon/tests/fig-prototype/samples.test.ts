import { expect, it } from 'vitest';
import type { FigSample } from '@open-design/contracts';
import { recordPlan } from '../../src/services/fig-prototype/record-plan.js';
import { suggestSamples } from '../../src/services/fig-prototype/sample-fit.js';
import { fitToolbar, toolbarMetrics } from '../../src/services/fig-prototype/toolbar-layout.js';
import { toolbarSpec } from '../../src/services/fig-prototype/dce6.js';
import frames from '../../src/services/fig-prototype/dce6-frames.json' with { type: 'json' };
import { matchesPlacement, placement } from '../../src/services/fig-prototype/sketch-placements.js';

it('checks both the source Symbol and the specific FIG occurrence when reopening a placed component', () => {
  const item = frames.entries.find((entry) => entry.occurrence && entry.groupId && !entry.content)!;
  const { master, symbolId } = item.occurrence!;
  const { width, height, name } = item;
  const frame = { x: 0, y: 0, width, height };
  const slot = {
    ...frame,
    name,
    path: [item.sourceId],
    layer: { _class: 'symbolInstance', name, do_objectID: item.sourceId, frame, symbolID: symbolId },
    master: { _class: 'symbolMaster', name, do_objectID: master, frame, symbolID: symbolId },
  };
  const ref = placement('heading', slot, item);
  const hints = { sketchGroupID: item.groupId! };
  expect(matchesPlacement({ slot, item }, ref, hints)).toBe(true);
  expect(matchesPlacement({ slot, item }, { ...ref, symbolId: 'other' }, hints)).toBe(false);
  expect(matchesPlacement({ slot, item }, ref, { sketchGroupID: 'other' })).toBe(false);
});

function sample(board: string, labels: string[], props: Partial<FigSample> = {}): FigSample {
  return {
    board,
    width: 1280,
    height: 700,
    sourceName: '无关业务',
    patterns: [],
    parts: labels.map((label) => ({ label, area: '内容', rect: [0, 0, 100, 30] })),
    ...props,
  };
}
const shell = (mode: 'selector' | 'none') =>
  sample(mode, ['全局顶栏', '整栏导航', '普通页标题'], {
    navigation: { workspace: mode, depth: 'product', bottom: { heading: '', actions: [] } },
  });
const grid: FigSample = sample('table', ['标准表格', '可折叠说明'], {
  grid: { columns: 5, rows: 4, filters: 2 },
  patterns: ['分页', '工具栏', '下拉筛选', '搜索', '主操作'],
  toolbar: {
    ...toolbarMetrics(false),
    width: 1010,
    height: 54,
    actions: 158,
    primary: { width: 84, padding: 32, fontSize: 13 },
    sourceSelectWidths: [170, 170],
    search: true,
  },
});
const catalogue = [
  shell('none'),
  shell('selector'),
  grid,
  sample('details', ['键值摘要', '面包屑与主操作', '面包屑']),
  sample('form', ['返回式页标题', '表单容器', '单行输入', '单选下拉', '取消与提交']),
  sample('confirm', ['二次确认', '对话框遮罩']),
  sample('empty', ['表格空态'], { emptyBody: { width: 1010, height: 160 } }),
];

const note = `# 物品借用
工作空间「北楼」，左侧导航包含「借用」。
## 借用列表
按资产编号搜索，按类型和状态筛选。点击「新建借用」录入，点击编号查看详情。
|资产编号|类型|状态|
|---|---|---|
|A3|普通|使用中|
|B5|专用|已归还|
## 新建借用
- 资产编号必填，最多 12 个字符，不能重名。
- 类型必选，可选普通或专用，默认为普通。
- 点击「提交」后新增一条「使用中」记录。
## 借用详情
仅允许对使用中的记录操作。点击「归还」二次确认，确认后状态变为「已归还」。`;

it('compiles only stated fields, defaults and transitions, independent of the catalogue', () => {
  expect(recordPlan(note)).toMatchObject({
    navigation: '借用',
    workspace: '北楼',
    filters: ['类型', '状态'],
    search: '资产编号',
    fields: [
      { key: 'field0', required: true, limit: 12, unique: true },
      { key: 'field1', options: ['普通', '专用'], value: '普通' },
    ],
    defaults: { field2: '使用中' },
    transition: { action: '归还', from: '使用中', to: '已归还' },
    issues: [],
  });
  expect(recordPlan(note.replace('「使用中」记录', '记录'))?.issues).toContain('提交时「状态」缺少取值依据');
  expect(recordPlan(note.replace('对使用中的记录', '对所有记录'))?.issues).toHaveLength(1);
  expect(recordPlan('## 列表说明\n|字段|类型|\n|---|---|\n|编号|文本|')).toBeUndefined();
});

it('recognizes record pages inside a discussion document and keeps acceptance tables out of the data', () => {
  const markdown =
    note
      .replace('工作空间', '## 需求描述\n工作空间')
      .replaceAll('新建借用', '登记借用')
      .replace('## 登记借用', '## 登记借用\n### 表单字段')
      .replace('仅允许', '点击「返回」回到列表。仅允许') +
    '\n## 验收标准\n|场景|预期结果|\n|---|---|\n|搜索|列表过滤|\n|空值|编号必填|';
  const plan = recordPlan(markdown);
  expect(plan).toMatchObject({
    product: '物品借用',
    navigation: '借用',
    workspace: '北楼',
    create: { name: '登记借用' },
    detail: { name: '借用详情' },
    issues: [],
    transition: { action: '归还', from: '使用中', to: '已归还' },
  });
  const pages = suggestSamples(catalogue, markdown, '物品借用');
  expect(pages).toHaveLength(5);
  expect(pages.every((p) => p.selections.length && !p.blockers.length)).toBe(true);
  expect(recordPlan(markdown + '\n## 另一列表\n按编号搜索\n|编号|名称|\n|---|---|\n|X|Y|')).toBeUndefined();
});

// Fictional record data. Freezing a discussion preserves the PRD wrapper
// and its acceptance table. Neither one is another screen.
const registration = `# 器材借用登记与查询
## 需求描述
# 器材借用管理
工作空间「创意工作室」需要登记拍摄设备的借用情况。左侧导航包含「借用记录」。
## 借用记录列表
按借用编号搜索，按状态筛选。点击借用编号查看详情，点击「登记借用」进入录入页。
| 借用编号 | 设备 | 借用人 | 状态 |
| --- | --- | --- | --- |
| B001 | 相机 | 小林 | 借用中 |
| B002 | 补光灯 | 小周 | 已归还 |
| B003 | 三脚架 | 小方 | 借用中 |
## 登记借用
- 点击「提交登记」时，先去掉借用编号和借用人的首尾空格。去除后为空，按必填未填处理；非空再检查长度。借用编号最多 12 个字符，借用人最多 8 个字符。
- 使用去掉首尾空格后的借用编号在全部借用记录中查重。借用编号必须唯一，已归还的 B002 也不可复用。重复时统一提示「借用编号已存在」。
- 设备必选，可选相机、补光灯或三脚架。
- 校验失败时，留在当前表单，保留已填值和已选设备，提示对应错误，不新增记录。
- 校验通过后，保存去掉首尾空格的借用编号和借用人，返回列表，在顶部新增一条「借用中」记录。
- 点击「取消」直接返回列表，不保存本次登记。
**验收条件**
以下场景独立验证。
| 场景 | 操作 | 预期结果 |
| --- | --- | --- |
| 正常登记 | 输入未使用的12字符借用编号和8字借用人 | 登记成功，列表顶部新增一条「借用中」记录 |
| 重复 | 输入 B002 | 借用编号已存在，列表保持不变 |
## 借用详情
展示所选记录的借用编号、设备、借用人和状态。可以返回列表。`;
const noWrapper = (s: string) => s.replace('## 需求描述\n', '');
const noTable = (s: string) => s.replace(/\| 场景 [\s\S]*?## 借用详情/, '重复时列表不变。\n## 借用详情');
const splitFields = (s: string) =>
  s.replace(
    /- 点击「提交登记」[^\n]+/,
    `- 借用编号必填，最多 12 个字符，不能重复。
- 借用人必填，最多 8 个字符。
- 点击「提交登记」时去除首尾空格。`,
  );

it.each([
  ['locked PRD', registration],
  ['without introduction', noWrapper(registration)],
  ['prose checks', noTable(registration)],
  ['split fields', splitFields(registration)],
  ['reformatted', noTable(splitFields(noWrapper(registration))).replace('**验收条件**', '### 验收条件')],
] as const)('matches the same verified slots for %s', (_, source) => {
  const plan = recordPlan(source);
  expect(plan).toMatchObject({
    product: '器材借用管理',
    navigation: '借用记录',
    workspace: '创意工作室',
    search: '借用编号',
    filters: ['状态'],
    defaults: { field3: '借用中' },
    submit: '提交登记',
    issues: [],
    fields: [
      { key: 'field0', label: '借用编号', required: true, unique: true, limit: 12 },
      { key: 'field1', label: '设备', required: true, unique: false, options: ['相机', '补光灯', '三脚架'] },
      { key: 'field2', label: '借用人', required: true, unique: false, limit: 8 },
    ],
  });
  expect(plan?.rows.map((r) => r[0])).toEqual(['B001', 'B002', 'B003']);
  const pages = suggestSamples(catalogue, source, '登记');
  expect(pages.flatMap((p) => p.blockers)).toEqual([]);
  expect(pages.map((p) => [p.name, p.selections[0]?.board])).toEqual([
    ['借用记录列表', 'table'],
    ['登记借用', 'form'],
    ['借用详情', 'details'],
    ['表格空态', 'empty'],
  ]);
});

it('separates the visible action from its submit command and binds the requested record attributes', () => {
  const v2 =
    splitFields(noTable(registration)) +
    `
- 仅当记录状态为「借用中」时，详情页显示「归还设备」按钮。点击后弹出二次确认框，提示当前记录的借用编号和设备名称。
- 点击「取消」后关闭确认框，仍停留在原借用详情页，记录状态不变。
- 点击「确认归还」后，当前记录的状态变为「已归还」，显示「归还成功」，详情页隐藏「归还设备」按钮。已归还的设备不得在同一条借用记录中再次归还。
- 返回列表时保留原搜索关键词和状态筛选条件，按最新状态显示结果。`;
  expect(recordPlan(v2)).toMatchObject({
    issues: [],
    transition: {
      action: '归还设备',
      confirm: '确认归还',
      from: '借用中',
      to: '已归还',
      context: ['field0', 'field1'],
      success: '归还成功',
      hideWhenUnavailable: true,
    },
  });
  expect(suggestSamples(catalogue, v2, '').map((p) => p.name)).toEqual([
    '借用记录列表',
    '登记借用',
    '借用详情',
    '归还设备',
    '表格空态',
  ]);
});

it('composes by slot capacity and workspace scope, never by a product title', () => {
  const propose = (markdown: string) =>
    suggestSamples(
      [
        { ...grid, board: 'lookalike', sourceName: '物品借用', grid: { columns: 2, rows: 5, filters: 2 } },
        ...catalogue,
      ],
      markdown,
      '借用',
    );
  for (const [source, rail] of [
    [note, 'selector'],
    [note.replace('工作空间「北楼」', '不设工作空间'), 'none'],
  ] as const) {
    const pages = propose(source);
    expect(pages.map((p) => p.selections.map((s) => s.board))).toEqual([
      ['table', rail],
      ['form', rail],
      ['details', rail, 'details'],
      ['confirm', 'confirm'],
      ['empty'],
    ]);
    expect(pages.flatMap((p) => p.blockers)).toEqual([]);
    expect(pages[0]!.candidates[0]!.adjustments.join()).toContain('160 px');
  }
  const observed = propose('## 另一业务\n需要表格、搜索和分页。');
  expect(observed[0]!.candidates.length).toBeGreaterThan(0);
  expect(observed[0]!.selections).toHaveLength(0);
});

it('fails before generation if a required slot or a current source is unavailable', () => {
  for (const samples of [
    catalogue.filter((s) => s.board !== 'selector'),
    catalogue.map((s) => (s.board === 'table' ? { ...s, unavailable: '原始 Symbol 已变化' } : s)),
    catalogue.map((s) => (s.board === 'empty' ? { ...s, emptyBody: { width: 1310, height: 160 } } : s)),
    catalogue.map((s) => (s.board === 'table' ? { ...s, toolbar: { ...grid.toolbar!, width: 546 } } : s)),
  ]) {
    const pages = suggestSamples(samples, note, '借用');
    expect(pages.flatMap((p) => p.blockers).length).toBeGreaterThan(0);
    expect(pages.flatMap((p) => p.selections)).toHaveLength(0);
  }
});

it('reserves full select widths plus labels and apportions the remaining space to both flex items', () => {
  const toolbar = grid.toolbar!;
  expect(fitToolbar(toolbar, ['状态'], true, '新建借用')).toEqual({
    labels: [26],
    searchWidth: 336,
    primaryWidth: 84,
    missing: 0,
  });
  expect(fitToolbar({ ...toolbar, ...toolbarMetrics(true) }, ['状态'], true, '新建借用')).toMatchObject({
    searchWidth: 350,
    missing: 0,
  });
  expect(fitToolbar(toolbar, [], true).searchWidth).toBe(450);
  expect(fitToolbar({ ...toolbar, width: 600 }, ['状态'], true, '新建借用')).toMatchObject({
    searchWidth: 200,
    missing: 0,
  });
  expect(fitToolbar({ ...toolbar, width: 599 }, ['状态'], true, '新建借用')).toMatchObject({
    searchWidth: 0,
    missing: 1,
  });
  expect(fitToolbar({ ...toolbar, width: 388 }, ['状态'], false, '新建借用').missing).toBe(0);
  expect(fitToolbar({ ...toolbar, width: 387 }, ['状态'], false, '新建借用').missing).toBe(1);
});

it('reserves original button insets and grows the primary instance for a longer action', () => {
  const wide = fitToolbar(grid.toolbar!, ['状态'], true, '新建借阅单');
  expect(wide).toEqual({ labels: [26], searchWidth: 329, primaryWidth: 97, missing: 0 });
  expect(fitToolbar({ ...grid.toolbar!, width: 600 }, ['状态'], true, '新建借阅单').missing).toBe(13);
  const pages = suggestSamples(catalogue, note.replaceAll('新建借用', '新建借阅单'), '借阅');
  expect(pages[0]!.candidates.find((c) => c.board === 'table')?.adjustments).toContain(
    '按原始文字和内边距将主操作加宽至 97 px',
  );
});

it('hands off the filter slot with the class that actually scopes the Vue width', () => {
  for (const compact of [false, true]) {
    const spec = toolbarSpec({ compact, search: true, filter: true });
    expect(spec.slotComponents?.filter).toEqual({
      component: 'dao-select',
      props: { size: compact ? 'sm' : 'md' },
      bindings: { class: 'classNames.widget' },
      labelClassBinding: 'classNames.label',
    });
    expect(spec.bindings).toEqual(['search', 'fuzzy']);
  }
  expect(toolbarSpec({ compact: false, filter: false, search: true, conditions: true }).bindings).toEqual([
    'search',
    'fuzzy',
    'searchOptions',
  ]);
  expect(toolbarSpec({ compact: true, filter: false, search: false })).toMatchObject({
    events: ['refresh'],
    props: { hideSearch: true },
  });
});

import Database from 'better-sqlite3';
import { parseGroupReply, parseProgram, type FigGroup } from '@open-design/contracts';
import { groupStore } from '../../src/services/fig-prototype/groups.js';
import { collectionPlan } from '../../src/services/fig-prototype/group-assembly.js';
import { executeProgram, resolveSlot } from '../../src/services/fig-prototype/agent-assembly.js';

const exampleGroup: FigGroup = {
  id: 'g1',
  name: '设备',
  locked: false,
  columns: ['编号', '类型', '说明'],
  visible: ['编号', '类型'],
  rows: [['A', '普通', '备注']],
  pages: [{ name: '目录', role: 'list', purpose: '查看设备', later: false }],
};
it('accepts an agent clarification and a structured list without a markdown table or search keyword', () => {
  expect(parseGroupReply('{"question":"展示哪些列？"}', '设备').groups).toEqual([]);
  const reply = parseGroupReply(JSON.stringify({ groups: [exampleGroup] }), '权限按所属部门控制');
  const plan = collectionPlan(reply.groups[0]!, '库存');
  expect(plan.rows).toEqual([['A', '普通']]);
  expect(reply.groups[0]!.columns).toHaveLength(3);
  expect(suggestSamples(catalogue, note, '物品借用').length).toBeGreaterThan(0);
});
it('rejects stale revisions and changes to locked groups independently of the original document', () => {
  const db = new Database(':memory:');
  try {
    db.exec(
      'CREATE TABLE workbench_fig_groups(project_id TEXT,req_id TEXT,digest TEXT,revision INTEGER,plan TEXT, PRIMARY KEY(project_id,req_id,digest))',
    );
    const store = groupStore(db, 'a', 'a', 'one');
    const saved = store.save('正文', {
      operation: 'save',
      digest: 'one',
      revision: 0,
      groups: [exampleGroup],
    });
    const locked = store.save('正文', {
      operation: 'lock',
      digest: 'one',
      revision: saved.revision,
      id: 'g1',
    });
    expect(() => store.save('正文', { operation: 'unlock', digest: 'one', revision: 1, id: 'g1' })).toThrow(
      '更新',
    );
    expect(() =>
      store.save('正文', {
        operation: 'save',
        digest: 'one',
        revision: locked.revision,
        groups: [exampleGroup],
      }),
    ).toThrow('解锁');
    expect(groupStore(db, 'a', 'a', 'two').read('新版').groups).toEqual([]);
  } finally {
    db.close();
  }
});
it('direct execution validates origin and never substitutes a ranked board', () => {
  const inventory = { samples: catalogue, sources: new Map() };
  const report = { samples: catalogue, pages: [], sourceDigest: 'v1', digest: 'doc' };
  const program = parseProgram('{"pages":[{"name":"目录","nodes":[{"slot":"99.1"}]}]}', report);
  expect(() => resolveSlot(inventory, '99.1')).toThrow('99.1');
  const source = { sha256: 'v2' } as Parameters<typeof executeProgram>[0];
  expect(() => executeProgram(source, inventory, exampleGroup, '库存', program)).toThrow('Sketch');
  expect(() =>
    executeProgram(source, inventory, exampleGroup, '库存', { ...program, sourceDigest: 'v2' }),
  ).toThrow('99.1');
});

import { groupPages, readFigBrief, repairFigReply } from '@open-design/contracts';
import { allocateColumns } from '../../src/services/fig-prototype/native-record.js';
it('keeps all nine columns, gives dense values room and overflows instead of clipping', () => {
  const headers = Array.from({ length: 9 }, (_, i) => '列' + i);
  const widths = allocateColumns(headers, [['long identifier sample']], 1100);
  expect(widths).toHaveLength(9);
  expect(widths.reduce((a, b) => a + b, 0)).toBe(1100);
  expect(widths[0]).toBeGreaterThan(widths[1]!);
  expect(allocateColumns(headers, [], 350).every((w) => w >= 72)).toBe(true);
});
it('reserves missing destinations and preserves multiple forms with separate ids', () => {
  const g = {
    ...exampleGroup,
    relations: [{ column: '类型', group: '分类' }],
    pages: [
      ...exampleGroup.pages,
      ...['edit', 'steps', 'dialog', 'yaml'].map((role) => ({
        name: role,
        role,
        later: false,
        layout: 'create',
        fields: ['内容'],
      })),
    ],
  };
  const { groups } = parseGroupReply(JSON.stringify({ groups: [g] }), '');
  expect(groups[1]).toMatchObject({ name: '分类', locked: false });
  expect(groupPages(groups[0]!).map((p) => p.id)).toEqual([
    'list',
    'create',
    'create-2',
    'create-3',
    'create-4',
  ]);
});
it('includes the last chunk and passes rejected instructions back for correction', async () => {
  const brief = await readFigBrief('文'.repeat(54000) + '末项', async (text) =>
    text.includes('末项') ? '尾' : '前',
  );
  expect(brief.endsWith('尾')).toBe(true);
  const calls: string[] = [];
  const reply = await repairFigReply(
    async (prompt) => {
      calls.push(prompt);
      return calls.length === 1 ? '{}' : '{"question":"选择哪一页？"}';
    },
    '拆分',
    (v) => parseGroupReply(v, ''),
  );
  expect(calls[1]).toContain('没有收到分组清单');
  expect(reply.question).toContain('哪一页');
});
