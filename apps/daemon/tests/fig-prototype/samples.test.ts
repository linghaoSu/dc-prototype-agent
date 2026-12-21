import { expect, it } from 'vitest';
import type { FigSample } from '@open-design/contracts';
import { recordPlan } from '../../src/services/fig-prototype/record-plan.js';
import { suggestSamples } from '../../src/services/fig-prototype/sample-fit.js';
import { fitToolbar, toolbarMetrics } from '../../src/services/fig-prototype/toolbar-layout.js';
import { toolbarSpec } from '../../src/services/fig-prototype/dce6.js';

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
  sample('details', ['键值摘要', '面包屑与主操作']),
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
