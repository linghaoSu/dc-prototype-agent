import type {
  FigElement,
  FigRecordFlow,
  FigSamplePage,
  FigSceneOrigin,
  FigScreen,
} from '@open-design/contracts';
import { boardBackground, type SketchSource } from './sketch-source.js';
import { matchesPlacement, placedObject } from './sketch-placements.js';
import { sampleInventory, type SampleSource } from './sample-inventory.js';
import { fitToolbar } from './toolbar-layout.js';
import { recordSamples } from './sample-fit.js';
import { fieldKey, type RecordPlan } from './record-plan.js';

function partsFor(sources: Map<string, SampleSource>, page: FigSamplePage) {
  function board(area: string) {
    const selection = page.selections.find((s) => s.area === area);
    const source = selection && sources.get(selection.board);
    if (!source || source.sample.unavailable) throw Error(page.name + ' · 缺少可验证的' + area);
    return source;
  }
  function find(label: string) {
    const selected = page.selections.find((s) => s.parts.includes(label));
    if (!selected) throw Error('没有绑定原始位置 · ' + label);
    const source = board(selected.area);
    const slots = source.parts.filter((p) => p.label === label);
    if (slots.length !== 1) throw Error('无法确定唯一的原始位置 · ' + label);
    return { source, ...slots[0]!.entry };
  }
  return { board, find };
}

function screenFor(
  plan: RecordPlan,
  page: FigSamplePage,
  sources: Map<string, SampleSource>,
  sourceDigest: string,
  view: FigRecordFlow['view'],
  viewport: number,
): FigScreen {
  const { board, find } = partsFor(sources, page);
  const base = board('主体');
  const { sample } = base;
  const state = view === 'confirm' || view === 'empty';
  const frame = state ? undefined : board('页面框架').sample;
  const origin: FigSceneOrigin = {
    sourceDigest,
    page: base.page,
    width: sample.width,
    height: sample.height,
    patterns: sample.patterns,
    ...(frame?.navigation ? { navigation: frame.navigation } : {}),
    placements: [],
  };
  const key = (label: string) => fieldKey(plan.columns.indexOf(label));
  const status = plan.columns.find((c) => c.endsWith('状态'));
  const records: FigRecordFlow = {
    view,
    key: fieldKey(0),
    ...(status ? { status: key(status) } : {}),
    ...(plan.transition ? { transition: plan.transition } : {}),
    ...(view === 'list'
      ? {
          ...(plan.search ? { search: key(plan.search) } : {}),
          filters: plan.filters.map(key),
          defaults: plan.defaults,
        }
      : {}),
  };
  const id = state ? 'state-' + view : view;
  const screen: FigScreen = {
    id,
    name: page.name,
    width: sample.width,
    height: state ? sample.height : viewport,
    ...(state ? {} : { background: boardBackground(base.layer) }),
    scene: {
      board: sample.board,
      terms: page.needs,
      origin,
      composition: page,
      records,
      ...(state ? { state: view } : {}),
    },
    elements: [],
  };
  function put(label: string, role: string, hints: NonNullable<FigElement['hints']> = {}, name = label) {
    const { source, slot, item } = find(label);
    const seed: FigElement = {
      id: id + '/' + role,
      name,
      kind: 'panel',
      text: '',
      x: 0,
      y: 0,
      width: slot.width,
      height: slot.height,
      fontSize: 13,
      fontWeight: 400,
      color: '#333333',
      fill: 'transparent',
      radius: 0,
    };
    const element = placedObject(slot, item, role, seed, origin, { recordRole: role, ...hints });
    if (source !== base) origin.placements.at(-1)!.sourceBoard = source.sample.board;
    screen.elements.push(element);
    return element;
  }
  if (view === 'empty') {
    const body = base.emptySlot;
    if (!body || !plan.empty) throw Error('缺少空态的原始表格区域');
    screen.width = body.width;
    screen.height = body.height;
    screen.background = body.background;
    const placeholder = put('表格空态', 'empty');
    Object.assign(placeholder, { x: body.x, y: body.y });
    return screen;
  }
  if (view === 'confirm') {
    const action = plan.transition!;
    const example =
      plan.rows.find((row) => row[plan.columns.indexOf(status!)] === action.from) ?? plan.rows[0]!;
    const context = action.context
      ?.map((key) => example[Number(key.slice('field'.length))] || '—')
      .join(' · ');
    const mask = put('对话框遮罩', 'mask', { interactionState: 'confirm', section: 'TaskBackdrop' });
    if (mask.x || mask.y || mask.height !== screen.height || mask.width !== screen.width)
      throw Error('遮罩与确认框画板不匹配');
    const dialog = put(
      '二次确认',
      'confirm',
      {
        caption: action.action,
        ...(action.confirm ? { confirm: action.confirm } : {}),
        ...(context ? { recordExample: context } : {}),
        from: action.from,
        to: action.to,
        section: 'ConfirmDialog',
        interactionState: 'confirm',
        interactionDialog: true,
      },
      action.action,
    );
    dialog.command = 'confirmStatus';
    return screen;
  }
  const bar = put('全局顶栏', 'bar');
  bar.width = screen.width;
  const rail = put('整栏导航', 'sidebar', {
    level: 'product',
    scope: frame!.navigation!.workspace,
    product: plan.product,
    ...(plan.workspace ? { workspace: plan.workspace } : {}),
  });
  rail.height = screen.height - rail.y;
  rail.links = [{ label: plan.navigation, target: 'list' }];
  const title =
    view === 'list'
      ? '普通页标题'
      : view === 'create'
        ? '返回式页标题'
        : plan.transition
          ? '面包屑与主操作'
          : '面包屑';
  const heading = put(
    title,
    'heading',
    {
      heading: true,
      type: view === 'list' ? '2nd' : '3rd',
      ...(view === 'detail'
        ? { prefix: plan.navigation, ...(plan.transition ? { trigger: plan.transition.action } : {}) }
        : {}),
    },
    page.name,
  );
  heading.text = page.name;
  heading.width = screen.width - heading.x;
  if (view !== 'list') heading.links = [{ label: '返回', target: 'list' }];
  if (view === 'list') {
    put('可折叠说明', 'help', {
      caption: plan.navigation,
      description:
        plan.list.body
          .split(/\r?\n/)
          .map((s) => s.trim())
          .find((s) => s && !s.includes('|'))
          ?.split('。')[0] ?? plan.navigation,
    });
    const barLayout = sample.toolbar!;
    const layout = fitToolbar(barLayout, plan.filters, !!plan.search, plan.create?.name ?? plan.primaryLabel);
    if (layout.missing) throw Error('工具栏宽度不足');
    const filters: NonNullable<FigElement['hints']> = {};
    for (const [i, name] of plan.filters.entries()) {
      filters['filterLabel' + i] = name;
      filters['filterKey' + i] = key(name);
      filters['filterTextWidth' + i] = layout.labels[i]!;
    }
    const table = put('标准表格', 'table', {
      ...(plan.search ? { search: plan.search, searchWidth: layout.searchWidth } : {}),
      ...filters,
      compact: barLayout.compact,
      selectWidth: barLayout.selectWidth,
      labelGap: barLayout.labelGap,
      filterGap: barLayout.gap,
      ...(status ? { statusIndex: plan.columns.indexOf(status) } : {}),
      ...(plan.create || plan.primaryLabel
        ? { create: plan.create?.name ?? plan.primaryLabel!, primaryWidth: layout.primaryWidth }
        : {}),
    });
    // Applied once as native instance overrides. The live projection reads
    // every visible label, value, width and event target from the FIG.
    table.dataset = { headers: JSON.stringify(plan.columns), rows: JSON.stringify(plan.rows) };
    table.links = [
      ...(plan.detail ? [{ label: '详情', target: 'detail' }] : []),
      ...(plan.create ? [{ label: plan.create.name, target: 'create' }] : []),
    ];
  } else if (view === 'create') {
    const surface = put('表单容器', 'surface');
    const footer = find('取消与提交');
    surface.height = screen.height - footer.slot.height - surface.y;
    const first = Math.min(...plan.fields.map((f) => find(f.options ? '单选下拉' : '单行输入').slot.y));
    let top = first;
    for (const [i, field] of plan.fields.entries()) {
      const control = put(
        field.options ? '单选下拉' : '单行输入',
        'input-' + i,
        { label: field.label, ...(field.limit ? { maxLength: field.limit } : {}), unique: field.unique },
        field.label,
      );
      control.required = field.required;
      control.dataKey = field.key;
      control.initialValue = field.value ?? '';
      if (field.options) control.options = field.options;
      control.y = top;
      top += control.height;
    }
    if (plan.extensible && Number.isFinite(top)) {
      screen.height = Math.max(screen.height, top + footer.slot.height);
      surface.height = screen.height - footer.slot.height - surface.y;
      rail.height = screen.height - rail.y;
    } else if (top > screen.height - footer.slot.height) throw Error('字段超出可用表单空间');
    const submit = put('取消与提交', 'submit', { section: 'Footer' }, plan.submit!);
    submit.y = screen.height - submit.height;
    submit.action = 'submit';
    submit.text = plan.submit!;
    submit.links = [{ label: '取消', target: 'list' }];
  } else {
    const info = put('键值摘要', 'summary');
    info.dataset = { headers: JSON.stringify(plan.labels), values: JSON.stringify(plan.rows[0]) };
    // The source group contains a summary followed by optional report
    // sections. Its height is pinned to its remaining native children.
    info.height = Math.min(info.height, screen.height - info.y);
  }
  return screen;
}
export async function buildRecordScreens(
  source: SketchSource,
  plan: RecordPlan,
  inventory?: Awaited<ReturnType<typeof sampleInventory>>,
) {
  const { samples, sources } = inventory ?? (await sampleInventory(source));
  const pages = recordSamples(samples, plan);
  const blocked = pages.find((p) => p.blockers.length);
  if (blocked) throw Error(blocked.name + ' · ' + blocked.blockers.join('、'));
  const first = partsFor(sources, pages[0]!).board('主体');
  const views: FigRecordFlow['view'][] = ['list'];
  if (plan.create) views.push('create');
  if (plan.detail) views.push('detail');
  if (plan.transition) views.push('confirm');
  if (plan.empty) views.push('empty');
  const screens = views.map((view, i) =>
    screenFor(plan, pages[i]!, sources, source.sha256, view, first.sample.height),
  );
  const empty = screens.find((s) => s.scene?.state === 'empty');
  if (empty && screens[0]?.elements.find((e) => e.hints?.recordRole === 'table')?.width !== empty.width)
    throw Error('没有同宽的原始表格空态');
  return screens;
}

// On upgrade check the locked occurrences without reselecting or refilling
// the designer's instance slots. No stored inventory can authorize a change.
export async function verifyRecordScreens(source: SketchSource, screens: FigScreen[]) {
  const { sources } = await sampleInventory(source);
  for (const screen of screens) {
    const scene = screen.scene,
      origin = scene?.origin;
    if (!scene?.records || !origin || !sources.has(scene.board) || !origin.placements.length)
      throw Error('原始样板已发生变化 · ' + screen.name);
    for (const ref of origin.placements) {
      const board = sources.get(ref.sourceBoard ?? scene.board);
      const node = screen.elements.find((el) => el.id === screen.id + '/' + ref.role);
      const part = board?.parts.find((p) => p.entry.slot.path.join('/') === ref.path.join('/'))?.entry;
      if (!part || !node || !matchesPlacement(part, ref, node.hints))
        throw Error('无法重新核验原稿位置 · ' + ref.role);
    }
    origin.sourceDigest = source.sha256;
  }
}
