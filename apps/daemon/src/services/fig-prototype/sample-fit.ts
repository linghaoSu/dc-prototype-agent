import type { FigSample, FigSampleFit, FigSamplePage } from '@open-design/contracts';
import { fitToolbar } from './toolbar-layout.js';
import { recordPlan, recordSections, type RecordPlan } from './record-plan.js';

type Need = {
  name: string;
  parts: string[];
  shell?: 'selector' | 'none';
  grid?: {
    extensible?: boolean;
    columns: number;
    rows: number;
    filters: number;
    labels: string[];
    search: boolean;
    primaryLabel?: string;
  };
  extras?: { area: string; label: string }[];
  observed?: boolean;
  emptyWidth?: number;
};

function fit(sample: FigSample, need: Need): FigSampleFit {
  const fit: FigSampleFit = { board: sample.board, matched: [], missing: [], adjustments: [] };
  if (sample.unavailable) {
    fit.missing.push(sample.unavailable);
    return fit;
  }
  const parts = new Set(sample.parts.map((p) => p.label));
  for (const label of need.parts) {
    const available = parts.has(label) || ((need.observed || need.grid) && sample.patterns.includes(label));
    (available ? fit.matched : fit.missing).push(label);
  }
  if (need.emptyWidth && sample.emptyBody?.width !== need.emptyWidth)
    fit.missing.push('需要 ' + need.emptyWidth + ' px 宽的原始空态区域');
  if (need.grid) {
    const expected = need.grid,
      actual = sample.grid;
    if (!actual) fit.missing.push('已验收的表格实例');
    else {
      for (const [key, unit] of [
        ['columns', '列'],
        ['rows', '行'],
        ['filters', '个筛选位'],
      ] as const) {
        const caption = expected[key] + unit;
        if (key !== 'rows' && expected.extensible && actual[key] < expected[key])
          fit.adjustments.push('复用原稿实例扩展至' + caption);
        else if (actual[key] < expected[key])
          fit.missing.push('需要 ' + caption + '，原稿仅有 ' + actual[key]);
        else if (actual[key] !== expected[key])
          fit.adjustments.push('从 ' + actual[key] + unit + ' 取用 ' + caption);
        else fit.matched.push(caption);
      }
    }
  }
  if (need.grid && sample.grid) {
    const bar = sample.toolbar;
    if (!bar) fit.missing.push('可核验宽度的工具栏');
    else {
      const { searchWidth, primaryWidth, missing } = fitToolbar(
        bar,
        need.grid.labels,
        need.grid.search,
        need.grid.primaryLabel,
      );
      if (need.grid.primaryLabel && !bar.primary) fit.missing.push('可核验的主按钮文字层');
      if (bar.primary && primaryWidth > bar.primary.width)
        fit.adjustments.push('按原始文字和内边距将主操作加宽至 ' + primaryWidth + ' px');
      if (missing > 0) fit.missing.push('工具栏还需要 ' + missing + ' px，请减少常驻筛选或改用条件搜索');
      else if (searchWidth) fit.matched.push('搜索框 ' + searchWidth + ' px');
      if (need.grid.filters && bar.sourceSelectWidths.some((w) => w !== bar.selectWidth))
        fit.adjustments.push('按前端规格将下拉框调至 ' + bar.selectWidth + ' px，标签单独计宽');
    }
  }
  if (need.shell) {
    if (sample.navigation?.workspace === need.shell && sample.navigation.depth === 'product')
      fit.matched.push(need.shell === 'selector' ? '工作空间选择器' : '无工作空间导航');
    else
      fit.adjustments.push(
        need.shell === 'selector' ? '需组合带工作空间选择器的产品导航' : '需组合无工作空间的产品导航',
      );
  }
  for (const part of need.extras ?? []) if (!parts.has(part.label)) fit.adjustments.push('另取' + part.label);
  return fit;
}
const contains = (s: FigSample, label: string) => s.parts.some((p) => p.label === label);
const hasFrame = (s: FigSample, workspace: Need['shell']) =>
  s.navigation?.workspace === workspace &&
  s.navigation?.depth === 'product' &&
  ['普通页标题', '整栏导航', '全局顶栏'].every((label) => contains(s, label));
function rank(samples: FigSample[], need: Need) {
  const candidates = samples
    .map((sample) => ({ sample, fit: fit(sample, need) }))
    .filter(({ fit }) =>
      need.grid ? fit.matched.includes('标准表格') : fit.matched.some((m) => need.parts.includes(m)),
    )
    .sort(
      (a, b) =>
        a.fit.missing.length - b.fit.missing.length ||
        // Fit the visible grid without forcing a wide viewport or losing columns.
        (need.grid ? (a.sample.grid?.columns ?? Infinity) - (b.sample.grid?.columns ?? Infinity) : 0) ||
        b.fit.matched.length - a.fit.matched.length ||
        a.fit.adjustments.length - b.fit.adjustments.length ||
        a.sample.width - b.sample.width ||
        a.sample.board.localeCompare(b.sample.board),
    );
  return candidates.slice(0, 4).map((c) => c.fit);
}
export function matchPage(samples: FigSample[], need: Need): FigSamplePage {
  const { name, shell, parts, extras = [] } = need;
  const candidates = rank(samples, need);
  const target = candidates.find((c) => !c.missing.length);
  const primary = samples.find((s) => s.board === target?.board);
  const page: FigSamplePage = {
    name,
    needs: [
      ...parts,
      ...extras.map((p) => p.label),
      ...(shell ? [shell === 'selector' ? '工作空间选择器' : '无工作空间导航'] : []),
    ],
    candidates,
    selections: [],
    blockers: [],
  };
  if (!primary) {
    page.blockers.push(
      ...(candidates[0]?.missing.length ? candidates[0].missing : ['未找到已核验的结构组合']),
    );
    return page;
  }
  // Observations are useful for comparison. Auto-placement additionally
  // requires an adapter for the requested fields and actions.
  if (need.observed) return page;
  const add = (area: string, sample: FigSample, items: string[]) =>
    page.selections.push({ area, board: sample.board, parts: items });
  add(
    '主体',
    primary,
    parts.filter((label) => contains(primary, label)),
  );
  const valid = samples.filter((s) => !s.unavailable);
  if (shell) {
    const frame = hasFrame(primary, shell)
      ? primary
      : valid
          .filter((s) => hasFrame(s, shell) && !s.parts.some((p) => /遮罩|对话框|确认/.test(p.label)))
          .sort(
            (a, b) =>
              Number(!!b.grid) - Number(!!a.grid) ||
              Math.abs(a.width - primary.width) - Math.abs(b.width - primary.width) ||
              a.board.localeCompare(b.board),
          )[0];
    if (frame) add('页面框架', frame, ['全局顶栏', '整栏导航', ...(need.grid ? ['普通页标题'] : [])]);
    else page.blockers.push('没有已核验的对应工作空间导航');
  }
  for (const { area, label } of extras) {
    const source = contains(primary, label)
      ? primary
      : valid.find((s) => s.width === primary.width && contains(s, label));
    if (source) add(area, source, [label]);
    else page.blockers.push('缺少同宽的' + label);
  }
  if (page.blockers.length) page.selections = [];
  return page;
}
export function recordSamples(samples: FigSample[], plan: RecordPlan) {
  const shell = plan.workspace ? 'selector' : 'none';
  const needs: Need[] = [
    {
      name: plan.list.name,
      shell,
      parts: [
        '标准表格',
        '可折叠说明',
        '工具栏',
        '分页',
        ...(plan.search ? ['搜索'] : []),
        ...(plan.filters.length ? ['下拉筛选'] : []),
        ...(plan.create ? ['主操作'] : []),
      ],
      grid: {
        extensible: !!plan.extensible,
        columns: plan.columns.length,
        rows: plan.rows.length,
        filters: plan.filters.length,
        labels: plan.filters,
        search: !!plan.search,
        ...(plan.create || plan.primaryLabel
          ? { primaryLabel: plan.create?.name ?? plan.primaryLabel! }
          : {}),
      },
    },
  ];
  if (plan.create)
    needs.push({
      name: plan.create.name,
      shell,
      parts: [
        '返回式页标题',
        '表单容器',
        ...(plan.fields.some((f) => !f.options) ? ['单行输入'] : []),
        ...(plan.fields.some((f) => f.options) ? ['单选下拉'] : []),
        '取消与提交',
      ],
    });
  if (plan.detail)
    needs.push({
      name: plan.detail.name,
      shell,
      parts: ['键值摘要'],
      extras: [{ area: '详情页标题', label: plan.transition ? '面包屑与主操作' : '面包屑' }],
    });
  if (plan.transition)
    needs.push({
      name: plan.transition.action,
      parts: ['二次确认'],
      extras: [{ area: '遮罩', label: '对话框遮罩' }],
    });
  const pages = needs.map((need) => matchPage(samples, need));
  if (plan.empty) {
    const tableId = pages[0]?.selections.find((s) => s.area === '主体')?.board;
    const table = samples.find((s) => s.board === tableId)?.toolbar;
    pages.push(
      matchPage(samples, {
        name: '表格空态',
        parts: ['表格空态'],
        ...(table ? { emptyWidth: table.width } : {}),
      }),
    );
  }
  if (plan.issues.length) {
    pages[0]!.blockers.push(...plan.issues);
  }
  // A proposed composition is atomic: never promise a partial layout when
  // another required screen (including its empty state) cannot be built.
  if (pages.some((page) => page.blockers.length)) for (const page of pages) page.selections = [];
  return pages;
}

// Outside a supported behavior profile we can still show the actual
// structural precedents. Never infer an action from a similar business title.
const clues: [RegExp, string][] = [
  [/表格|列表|数据行/, '数据行'],
  [/分页|每页/, '分页'],
  [/筛选/, '下拉筛选'],
  [/搜索/, '搜索'],
  [/步骤|分步|下一步/, '水平步骤组'],
  [/卡片网格|卡片墙/, '卡片网格'],
  [/卡片列表/, '卡片列表'],
  [/单行输入|输入框|必填/, '单行输入'],
  [/单选|下拉|必选/, '单选下拉'],
  [/表单|提交/, '字段表单'],
  [/详情|基本信息/, '键值摘要'],
  [/二次确认|再次确认/, '二次确认'],
  [/图表|折线图/, '图表组'],
  [/对话框|弹框|弹窗/, '对话框'],
  [/抽屉/, '抽屉'],
  [/标签页|页签/, '页签'],
  [/左侧导航/, '整栏导航'],
  [/管理员入口|管理员视图/, '管理员入口'],
  [/拖拽排序/, '拖拽排序'],
  [/甘特图/, '甘特图'],
];
export function suggestSamples(samples: FigSample[], markdown: string, title: string) {
  const plan = recordPlan(markdown);
  if (plan) return recordSamples(samples, plan);
  const { pages } = recordSections(markdown);
  return (pages.length ? pages : [{ name: title, body: markdown }]).slice(0, 32).map(({ name, body }) => {
    const parts = clues.filter(([re]) => re.test(name + '\n' + body)).map(([, label]) => label);
    return matchPage(samples, { name, parts, observed: true });
  });
}
