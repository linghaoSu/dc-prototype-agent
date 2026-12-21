import type { FigSample } from '@open-design/contracts';
import frames from './dce6-frames.json' with { type: 'json' };
import templates from './dce6-scenes.json' with { type: 'json' };
import { toolbarMetrics } from './toolbar-layout.js';
import { inspectBoard, isReferenceBoard, sketchMasters } from './sketch-patterns.js';
import { boardVerifier, checkSlot, placement, placedKit, type KitItem } from './sketch-placements.js';
import {
  boardBackground,
  navigationPattern,
  visiblePlacements,
  type SketchSource,
  type SketchLayer,
} from './sketch-source.js';

// This is the adapter boundary. Only the importer knows the names of the
// promoted Sketch groups. The matcher never looks at those names, the page
// title, its position in the index, the original product or sample values.
const roles: Record<string, string> = {
  TableEmpty: '表格空态',
  GlobalBar: '全局顶栏',
  Sidebar: '整栏导航',
  KpandaRail: '整栏导航',
  PageTitle: '普通页标题',
  CreateTitle: '返回式页标题',
  Breadcrumb: '面包屑',
  ServiceTitle: '面包屑',
  KpandaTitle: '面包屑',
  ServiceTests: '标准表格',
  ModelTests: '标准表格',
  NewTestName: '单行输入',
  NewTestService: '单选下拉',
  NewTestSurface: '表单容器',
  NewTestFooter: '取消与提交',
  NewTestScope: '单选组',
  NewTestBasic: '基础选项',
  NewTestAdvanced: '高级选项',
  NewTestCases: '多选组',
  TestDetails: '键值摘要',
  PodBasics: '属性卡片',
  ConfirmDialog: '二次确认',
  TaskBackdrop: '对话框遮罩',
  RetryDialog: '选项对话框',
  RetryOption: '选项卡片',
  DeleteDialog: '删除确认',
  StepFlow: '水平步骤组',
  StepFooter: '步骤操作',
  TemplateYaml: '代码表单',
  TemplateSettings: '基本信息表单',
  ServiceCard: '横向信息卡',
  TemplateCard: '网格卡片',
  TemplateFilters: '条件筛选',
  MonitoringCharts: '图表组',
  MonitoringSearch: '搜索区',
  ServiceTopology: '拓扑图',
  ServiceSummary: '对象信息',
  ConfigurationSummary: '对象信息',
  ConfigurationSettings: '分组配置',
  ResourceFirst: '分组表格',
  ResourceSecond: '分组表格',
  ResourceThird: '分组表格',
  ServiceActions: '批量操作',
  ServiceSecondary: '行内操作',
  ReportTable: '报告表格',
  HistoryCurrent: '当前行',
  HistoryPrevious: '历史行',
  HistoryOlder: '历史行',
  HistoryColumns: '表头',
  SyncDialog: '对比对话框',
  SyncCurrent: '当前值',
  SyncDesired: '目标值',
  SyncResources: '关联对象',
  SyncContinuation: '连接线',
  SyncOpen: '展开节点',
  SyncRegion: '树形区域',
  SyncSample: '树节点',
  SyncCollapsed4: '折叠节点',
  SyncCollapsed5: '折叠节点',
  SyncInfo: '辅助信息',
  YamlDialog: '代码对话框',
  YamlLabel: '字段标签',
  YamlEditor: '代码编辑器',
  YamlHelp: '字段提示',
  ReportDialog: '报告对话框',
  ReportContent: '报告内容',
  DeployImage: '镜像选择',
  DeploySectionTitle: '分组标题',
  DeployAdvancedResources: '高级资源配置',
};
function role(item: KitItem['item']) {
  return (
    roles[item.kind] ??
    (
      [
        [/Description$/, '可折叠说明'],
        [/Toolbar$/, '工具栏'],
        [/Pager$/, '分页'],
        [/Surface$/, '内容背景'],
        [/Footer$/, '页底操作'],
        [/Tabs$/, '页签组'],
        [/Menu$/, '操作菜单'],
        [/Tip$/, '提示气泡'],
        [/Base$|Info$/, '基本信息'],
        [/Backdrop$/, '遮罩'],
        [/Resources$/, '资源配置'],
        [/Mode$/, '模式选择'],
        [/Model$/, '参数组'],
      ] as const
    ).find(([re]) => re.test(item.kind))?.[1] ??
    item.designKey ??
    '原始组'
  );
}
function area(label: string): FigSample['parts'][number]['area'] {
  if (/整栏导航|全局顶栏|页标题|面包屑/.test(label)) return '框架';
  if (/对话框|遮罩|确认|气泡|菜单/.test(label)) return '浮层';
  if (/提交|操作|工具栏|筛选|分页/.test(label)) return '操作';
  return '内容';
}
const patternNames: Record<string, string> = {
  console: '控制台',
  create: '创建页',
  tabs: '页签',
  'object-tabs': '对象页签',
  'paged-table': '分页表格',
  'compact-table': '紧凑表格',
  'grouped-tables': '分组表格',
  'summary-tables': '摘要与明细',
  monitoring: '监控图表',
  'help-table': '说明与表格',
  'card-grid': '卡片网格',
  'card-list': '卡片列表',
  'field-form': '字段表单',
  'long-form': '长表单',
  'resource-form': '资源表单',
  'step-group': '水平步骤组',
  'step-page': '分步页面',
  'step-overlay': '分步浮层',
  'step-yaml': '分步代码表单',
  'form-footer': '表单页脚',
  'confirm-delete': '删除确认',
  alert: '提示框',
  dialog: '对话框',
  drawer: '抽屉',
  'table-overlay': '表格与浮层',
  'yaml-overlay': '代码浮层',
};
export type SampleSource = {
  sample: FigSample;
  layer: SketchLayer;
  page: string;
  parts: { label: string; entry: KitItem }[];
  emptySlot?: { width: number; height: number; x: number; y: number; background: string };
};
function describe(
  layer: SketchLayer,
  page: string,
  masters: Map<string, SketchLayer>,
  sourceName: string,
): SampleSource {
  if (
    !isReferenceBoard(layer) ||
    (layer._class !== 'artboard' && !(layer._class === 'group' && layer.groupBehavior === 1))
  )
    throw Error('原稿已停用');
  const inspected = inspectBoard(layer, masters);
  const { width, height } = layer.frame;
  const sample: FigSample = {
    board: layer.do_objectID,
    sourceName,
    width,
    height,
    patterns: Object.keys(inspected.patterns).map((p) => patternNames[p] ?? p),
    parts: [],
  };
  const parts: SampleSource['parts'] = [];
  function add(entry: KitItem) {
    if (parts.some((p) => p.entry.slot.layer === entry.slot.layer)) return;
    const label =
      entry.item.kind === 'ServiceTitle' && entry.slot.master?.name.endsWith('button @1')
        ? '面包屑与主操作'
        : role(entry.item);
    const { rect, symbolId, groupId } = placement(label, entry.slot, entry.item);
    sample.parts.push({
      area: area(label),
      label,
      rect,
      ...(symbolId ? { symbolId } : { groupId: groupId! }),
    });
    parts.push({ label, entry });
  }
  for (const key of ['bar', 'sidebar', 'title'] as const) {
    const slot = inspected[key];
    if (!slot) continue;
    const hasMaster = frames.entries.some(
      (e) => e.sourceId === slot.master?.do_objectID || e.groupId === slot.layer.do_objectID,
    );
    if (!hasMaster) continue;
    add(checkSlot(key, slot));
    if (key === 'sidebar') sample.navigation = navigationPattern(slot.layer, masters);
  }
  for (const entry of placedKit(layer, masters)) {
    const { x, y, width: w, height: h } = entry.slot;
    if (x + w <= 0 || y + h <= 0 || x >= width || y >= height) continue;
    add(entry);
  }
  // Empty is a table body in the original design. A loose occurrence on a
  // page or an icon from a search dialog cannot supply this placement.
  let emptySlot: SampleSource['emptySlot'];
  const empty = frames.entries.find((f) => f.kind === 'TableEmpty');
  if (
    empty?.symbolId &&
    templates
      .find((t) => t.board === layer.do_objectID)
      ?.components.some((c) => c.symbolID === empty.symbolId)
  ) {
    const positions = visiblePlacements(layer);
    const slot = positions.find((p) => p.layer.symbolID === empty.symbolId);
    const parent = slot?.path.at(-2);
    const siblings = positions.filter((p) => p.path.at(-2) === parent);
    const bg = siblings.find((p) => p.layer.name === 'content-bg');
    const header = siblings.find(
      (p) => p.layer.name.startsWith('Table / ') && p.layer.name.includes('_header'),
    );
    const master = masters.get(empty.symbolId);
    if (
      !slot ||
      !parent ||
      !bg ||
      !header ||
      !master ||
      header.x !== bg.x ||
      header.layer.frame.width !== bg.layer.frame.width ||
      slot.layer.overrideValues?.length
    )
      throw Error('无法核验表格空态的位置');
    const top = header.y + header.layer.frame.height;
    const width = bg.layer.frame.width,
      height = bg.y + bg.layer.frame.height - top;
    const x = slot.x - bg.x,
      y = slot.y - top;
    if (
      2 * x + slot.layer.frame.width !== width ||
      2 * y + slot.layer.frame.height !== height ||
      x < 0 ||
      y < 0
    )
      throw Error('空态未位于原始表格内容区中心');
    add({
      item: empty,
      slot: {
        ...slot,
        master,
        name: master.name,
        width: slot.layer.frame.width,
        height: slot.layer.frame.height,
      },
    });
    sample.emptyBody = { width, height };
    emptySlot = { width, height, x, y, background: boardBackground(bg.layer) };
  }
  for (const { label, entry } of parts) {
    if (label !== '标准表格') continue;
    const table = inspected.tables.find((t) => t.group.layer === entry.slot.layer);
    if (
      !table?.pagination ||
      !table.toolbar ||
      !table.rows.length ||
      table.group.width !== table.pagination.width
    )
      throw Error('未找到连续的工具栏、表头、行与分页');
    const labels = inspected.symbols.filter(
      (s) =>
        s.path.length === table.group.path.length + 2 &&
        s.path.at(-2) === table.header.path.at(-2) &&
        s.path.slice(0, -2).every((p, i) => p === table.group.path[i]) &&
        s.y === table.header.y &&
        s.height === table.header.height &&
        !s.name.startsWith('Table / Bg /'),
    );
    if (!labels.length) throw Error('未找到表格列的原始实例');
    const controls = visiblePlacements(table.toolbar.master ?? table.toolbar.layer);
    const toolbar = controls.map((p) => p.layer.name);
    const actions = controls.find((c) => c.layer.name === 'CTA');
    const primary = controls.find(
      (c) => c.layer.name.startsWith('Button /') && c.layer.name.includes('01_Primary'),
    );
    const inputs = controls.filter((c) => c.layer.name.startsWith('Input /'));
    if (!actions || ![54, 42].includes(table.toolbar.height)) throw Error('未核验的工具栏结构或密度');
    let primaryMetrics: NonNullable<FigSample['toolbar']>['primary'];
    if (primary) {
      const master = masters.get(primary.layer.symbolID ?? '');
      const text = master?.layers?.find((node) => node._class === 'text' && node.isVisible !== false);
      const fontSize =
        text?.attributedString?.attributes?.[0]?.attributes?.MSAttributedStringFontAttribute?.attributes
          ?.size;
      if (!master || !text || !fontSize || fontSize <= 0 || master.frame.width < text.frame.width)
        throw Error('无法核验工具栏主按钮的字体和内边距');
      primaryMetrics = {
        width: primary.layer.frame.width,
        padding: master.frame.width - text.frame.width,
        fontSize,
      };
    }
    sample.toolbar = {
      ...toolbarMetrics(table.toolbar.height === 42),
      width: table.toolbar.width,
      height: table.toolbar.height,
      actions: actions.layer.frame.width,
      ...(primaryMetrics ? { primary: primaryMetrics } : {}),
      sourceSelectWidths: inputs.map((i) => i.layer.frame.width),
      search: toolbar.some((label) => label.startsWith('Search /')),
    };
    const filters = toolbar.filter((name) => /^label-select-\d+$/.test(name)).length;
    sample.grid = { columns: labels.length, rows: table.rows.length, filters };
    sample.patterns.push('工具栏', '表头', '数据行', '分页');
    if (filters) sample.patterns.push('下拉筛选');
    if (toolbar.some((label) => label.startsWith('Search /'))) sample.patterns.push('搜索');
    if (toolbar.some((label) => label.includes('01_Primary'))) sample.patterns.push('主操作');
  }
  if (!parts.length) sample.unavailable = '尚无可实例化的原稿组';
  return { sample, layer, page, parts, ...(emptySlot ? { emptySlot } : {}) };
}

/** One scan per request. A changed board is an explicit gap, never usable
 * through a cached recommendation or a client-supplied board id. */
export async function sampleInventory(source: SketchSource) {
  const masters = sketchMasters(await source.page(frames.symbolsPage));
  const verify = boardVerifier(source, masters);
  const sources = new Map<string, SampleSource>();
  const samples: FigSample[] = [];
  // This list board supplies the verified unscoped shell. Its business
  // content is not a table template and cannot authorize any data rows.
  const candidates = [
    ...templates,
    {
      board: 'F70D9084-8DDB-4C02-9EEB-2ED50FB1EC9C',
      name: '无工作空间 · 产品导航',
      width: 1280,
      height: 800,
    },
  ];
  for (const { board, name: sourceName, width, height } of candidates) {
    try {
      const { layer, page } = await verify(board);
      const candidate = describe(layer, page, masters, sourceName);
      sources.set(board, candidate);
      samples.push(candidate.sample);
    } catch (error) {
      samples.push({
        board,
        sourceName,
        width,
        height,
        patterns: [],
        parts: [],
        unavailable: error instanceof Error ? error.message : '无法核验原始画板',
      });
    }
  }
  return { sources, samples };
}
