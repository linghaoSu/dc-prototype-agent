// The catalogue directs the lookup. Only an occurrence on the original
// artboard authorises a placement. Derive the FIG from that occurrence.
import type { FigElement, FigNavigationLink, FigSceneOrigin, FigScreen } from '@open-design/contracts';
import { deploymentVariants, interactionStates, stateSource } from './sketch-states.js';
import { bindDce6 } from './dce6.js';
import frames from './dce6-frames.json' with { type: 'json' };
import templates from './dce6-scenes.json' with { type: 'json' };
import references from './dce6-provenance.json' with { type: 'json' };
import {
  digest,
  designFingerprint,
  boardBackground,
  navigationPattern,
  type SketchLayer,
  type SketchSource,
} from './sketch-source.js';
import { visiblePlacements } from './sketch-source.js';
import { inspectBoard, isReferenceBoard, sketchMasters, type SketchSlot } from './sketch-patterns.js';

type Placed = FigSceneOrigin['placements'][number];
type Frame = (typeof frames.entries)[number];
function placement(role: string, slot: SketchSlot, item: Frame): Placed {
  const { master, layer, path, x, y, width, height } = slot;
  const verified = item.verified;
  const content = item.content;
  const expectedWidth = content?.[2] ?? item.width;
  const expectedHeight = content?.[3] ?? item.height;
  if (
    item.sourceId !== (item.occurrence ? layer : (master ?? layer)).do_objectID ||
    (item.occurrence
      ? !master ||
        master.do_objectID !== item.occurrence.master ||
        layer.symbolID !== item.occurrence.symbolId
      : master && item.symbolId !== layer.symbolID) ||
    (!master && item.groupId !== layer.do_objectID) ||
    item.name !== (item.occurrence ? layer.name : slot.name) ||
    (item.occurrence ? layer : (master ?? layer)).frame.width !== expectedWidth ||
    (item.occurrence ? layer : (master ?? layer)).frame.height !== expectedHeight ||
    !verified.saved ||
    verified.master !== 0 ||
    !Number.isFinite(verified.max) ||
    verified.max > 16
  )
    throw Error('组件与已验收的 Sketch 母版不一致 · ' + slot.name);
  return {
    role,
    path,
    rect: [x, y, width, height],
    overrides: digest(JSON.stringify(layer.overrideValues ?? [])),
    ...(master ? { symbolId: layer.symbolID! } : { groupId: item.groupId! }),
    maximumChannelDifference: verified.max,
    sketchPixelsOver16: verified.sketch,
  };
}

function checkSlot(role: 'bar' | 'sidebar' | 'title', slot: SketchSlot | undefined) {
  if (!slot)
    throw Error(
      '原始画板缺少可见的 ' +
        { bar: '顶栏', sidebar: '整栏导航', title: '页标题' }[role] +
        '，请先核对该位置的先例',
    );
  // An artboard can override a whole breadcrumb, including its icon and
  // trailing actions. Prefer the exact placement over the master defaults.
  const item =
    frames.entries.find((e) => e.groupId === slot.layer.do_objectID) ??
    frames.entries.find((e) => e.sourceId === slot.master?.do_objectID);
  const allowed = {
    bar: ['GlobalBar'],
    sidebar: ['Sidebar', 'KpandaRail'],
    title: ['PageTitle', 'CreateTitle', 'Breadcrumb', 'ServiceTitle', 'KpandaTitle'],
  };
  if (!item || !allowed[role].includes(item.kind)) throw Error('该位置的组件尚未通过验收 · ' + slot.name);
  return { item, record: placement(role, slot, item), slot };
}

// Business destinations are independent of layer coordinates. A disabled or
// invisible menu item never gets an action just because its title matches.
function navigationLinks(screens: FigScreen[]): FigNavigationLink[] {
  const links: FigNavigationLink[] = [];
  function link(label: string, name: RegExp, destination?: FigNavigationLink['destination']) {
    const page = screens.find((s) => name.test(s.name));
    if (page) links.push({ label, target: page.id });
    else if (destination) links.push({ label, destination });
  }
  link('模型服务', /模型服务列表/, 'services');
  link('服务观测', /运行监控/, 'monitor');
  link('模型测试', /模型测试列表/, 'tests');
  link('部署模板库', /模板列表/, 'templates');
  link('拓扑与配置', /模型服务详情/);
  link('资源列表', /资源列表/);
  link('运行监控', /运行监控/, 'monitor');
  link('测试任务', /服务测试任务/);
  link('历史版本', /历史版本/);
  link('扩缩容', /扩缩容/);
  links.push({ label: '操作日志', command: 'logs' });
  return links;
}

function useFrame(e: FigElement, item: Frame, options: NonNullable<FigElement['hints']> = {}) {
  e.designKey =
    item.designKey ??
    (item.kind === 'Sidebar'
      ? 'core/nav'
      : item.kind === 'StepFooter'
        ? 'extend/step-layout'
        : item.kind === 'StepFlow'
          ? 'extend/stepper'
          : item.kind === 'TemplateSettings'
            ? 'core/form'
            : item.kind === 'TemplateYaml'
              ? 'extend/code-editor'
              : 'core/header');
  e.hints = {
    nativeSymbol: true,
    ...(item.groupId ? { sketchGroupID: item.groupId } : { sketchSymbolID: item.symbolId! }),
    ...options,
  };
  Object.assign(e, bindDce6(e));
}

function directTitle(slot: SketchSlot) {
  const label = slot.layer.overrideValues?.find((o) => o.overrideName.endsWith('_stringValue'))?.value;
  return typeof label === 'string' ? label : undefined;
}

// Compose the two original groups at their placed sizes. The content
// group and its background are siblings in Sketch, with independent bounds.
// The natural content height can extend beyond the visible page.
function applyStepPage(
  screen: FigScreen,
  layer: SketchLayer,
  board: ReturnType<typeof inspectBoard>,
  origin: FigSceneOrigin,
  submit: FigElement,
  chrome: FigElement[],
) {
  const metadata = submit.hints?.templateStage === 'metadata';
  const overview = submit.hints?.templateOverview === true;
  const peer = submit.hints?.peer;
  const cancel = submit.links?.find((link) => link.label === '取消')?.target ?? submit.target;
  const template = overview || /导入模板|编辑模板/.test(screen.name);
  const edit = submit.hints?.editTemplate === true;
  const chosen = board.steps.find((v) => v.current === (metadata ? 1 : 0));
  const formKind = metadata ? 'TemplateSettings' : 'TemplateYaml';
  const fields = board.slots.find((slot) =>
    frames.entries.some((n) => n.kind === formKind && n.groupId === slot.layer.do_objectID),
  );
  const form = screen.elements.find((e) => e.id === screen.id + '/form');
  if (
    !form ||
    !fields ||
    !chosen ||
    !board.footer ||
    !board.patterns['step-page'] ||
    !cancel ||
    typeof peer !== 'string' ||
    !peer
  )
    throw Error('需要匹配原稿的分步表单、步骤组、页脚和跳转目标');
  const bind = (
    slot: SketchSlot,
    kind: string,
    target: FigElement,
    options: NonNullable<FigElement['hints']>,
  ) => {
    const item = frames.entries.find(
      (n) => n.kind === kind && n.sourceId === (slot.master ?? slot.layer).do_objectID,
    );
    if (!item) throw Error('尚未验收此场景组件 · ' + slot.name);
    const source = placement(kind, slot, item);
    origin.placements.push(source);
    const { x, y, width, height } = slot;
    Object.assign(target, { x, y, width, height });
    if (item.content) {
      const bg = visiblePlacements(layer).find(
        (v) => v.layer.do_objectID === item.backgroundId && v.layer._class === 'rectangle',
      );
      const [dx, dy] = item.content;
      if (
        !bg ||
        bg.layer.frame.width !== item.width ||
        bg.layer.frame.height !== item.height ||
        bg.x + dx! !== x ||
        bg.y + dy! !== y ||
        bg.path.slice(0, -1).join('/') !== slot.path.slice(0, -1).join('/')
      )
        throw Error('背景与表单并非原稿中的组合');
      source.members = [bg.layer.do_objectID, slot.layer.do_objectID];
      Object.assign(target, { x: bg.x, y: bg.y, width: item.width, height: item.height });
    }
    delete target.parent;
    useFrame(target, item, options);
  };
  const step = { ...form, id: screen.id + '/steps', text: '', name: '步骤', kind: 'panel' as const };
  bind(chosen.group, 'StepFlow', step, {
    activeIndex: chosen.current,
    ...(!template ? { step0: '配置信息', step1: '模板信息' } : {}),
  });
  form.name = metadata ? '模板信息' : 'YAML 配置';
  form.text = '';
  const options =
    screen.elements.find((e) => e.dataKey === '模板状态')?.options ??
    form.nativePreview?.fields?.find((e) => e.dataKey === '模板状态')?.options;
  bind(
    fields,
    formKind,
    form,
    metadata
      ? options?.[1]
        ? { alternative: options[1] }
        : {}
      : {
          language: 'yaml',
          importTemplate: template,
        },
  );
  const primary = overview
    ? '编辑模板'
    : metadata
      ? edit
        ? '保存'
        : template
          ? '导入模板'
          : '保存为部署模板'
      : '下一步';
  submit.name = primary;
  submit.text = primary;
  submit.links = [
    { label: '取消', target: cancel },
    ...(overview
      ? [{ label: '查看 YAML', command: 'yaml' as const }]
      : metadata
        ? [{ label: '上一步', target: peer }]
        : []),
  ];
  if (!metadata) {
    delete submit.operation;
    submit.action = 'navigate';
    submit.target = peer;
  }
  bind(board.footer, 'StepFooter', submit, { ...submit.hints, primary, importTemplate: template });
  screen.width = layer.frame.width;
  screen.height = layer.frame.height;
  screen.elements = [...chrome, step, form, submit];
}

// A placed group can include sibling instances, a background and an
// independent toolbar. Never rebuild these from similar looking controls.
function placedObject(
  slot: SketchSlot,
  item: Frame,
  role: string,
  seed: FigElement,
  origin: FigSceneOrigin,
  hints: NonNullable<FigElement['hints']> = {},
) {
  const { x, y, width, height } = slot;
  const el: FigElement = {
    id: seed.id,
    kind: 'panel',
    name: seed.name,
    text: '',
    x,
    y,
    width,
    height,
    fill: 'transparent',
    radius: 0,
    fontWeight: seed.fontWeight,
    fontSize: seed.fontSize,
    color: seed.color,
  };
  const source = placement(role, slot, item);
  origin.placements.push(source);
  useFrame(el, item, hints);
  return el;
}

function applyTestTable(
  screen: FigScreen,
  board: ReturnType<typeof inspectBoard>,
  layer: SketchLayer,
  origin: FigSceneOrigin,
  chrome: FigElement[],
) {
  const standard = board.tables.find(({ group }) =>
    frames.entries.some(
      (v) => (v.kind === 'ModelTests' || v.kind === 'ServiceTests') && v.groupId === group.layer.do_objectID,
    ),
  );
  if (!standard) return;
  const { group, toolbar, rows, header, pagination } = standard;
  const item = frames.entries.find((v) => v.groupId === group.layer.do_objectID)!;
  const description = board.slots.find((s) =>
    frames.entries.some((v) => v.groupId === s.layer.do_objectID && v.kind.endsWith('TestsDescription')),
  );
  const get = (id: string) => screen.elements.find((e) => e.id === screen.id + '/' + id);
  const table = get('table');
  if (
    !table ||
    !description ||
    !toolbar ||
    !pagination ||
    !rows.length ||
    group.width !== pagination.width ||
    description.x !== group.x ||
    description.y + description.height > group.y
  )
    throw Error('表格缺少原始说明、工具栏、行或分页');
  const about = frames.entries.find((v) => v.groupId === description.layer.do_objectID)!;
  const notes = placedObject(
    description,
    about,
    'explanation',
    { ...table, id: screen.id + '/description', name: '测试任务' },
    origin,
  );
  const grid = placedObject(group, item, 'table', table, origin);
  const source = origin.placements.at(-1)!;
  source.members = [toolbar, header, ...rows, pagination].map((n) => n.layer.do_objectID);
  // Carry actions and nonvisual requirement data only. Column labels, values
  // and clickable geometry are read from the saved FIG on every open.
  const create = get('create') ?? get('start-test');
  const open = screen.elements.find((e) => e.parent === screen.id + '/record-0' && e.target);
  const menu = screen.elements.find((e) => e.command === 'actions');
  grid.links = table.links ?? [
    ...(create?.target
      ? [{ label: '新建测试', target: create.target }]
      : create?.destination
        ? [{ label: '新建测试', destination: create.destination }]
        : []),
    ...(open?.target
      ? [{ label: '详情', target: open.target }]
      : [{ label: '详情', destination: 'testDetail' as const }]),
  ];
  const commands = menu?.commands ?? table.commands;
  if (commands) grid.commands = commands;
  const dataset = screen.elements.find((e) => e.rowIndex === 0)?.dataset ?? table.dataset;
  if (dataset)
    grid.dataset = Object.fromEntries(
      Object.entries(dataset).filter(([key]) => ['健康检查', '已通过', '服务版本', '当前版本'].includes(key)),
    );
  screen.width = layer.frame.width;
  screen.height = layer.frame.height;
  const menus = board.slots.flatMap((slot) => {
    const menu = frames.entries.find((v) => v.groupId === slot.layer.do_objectID && v.kind === 'ActionMenu');
    if (!menu) return [];
    const secondary = slot.name.startsWith('Dropdown List / 01_Normal');
    const mode = secondary ? 'status' : 'actions';
    const seed = { ...table, name: secondary ? '修改状态' : '任务操作', id: screen.id + '/menu-' + mode };
    const instance = placedObject(slot, menu, mode, seed, origin, { overlay: mode });
    instance.links = secondary
      ? [
          { label: '暂停', command: 'pause' },
          { label: '启动', command: 'resume' },
        ]
      : [
          { label: '下载报告', command: 'report' },
          { label: '重新执行', command: 'retry' },
          { label: '复制任务', command: 'duplicate' },
          { label: '修改状态', command: 'actions' },
          { label: '删除', command: 'delete' },
        ];
    return [instance];
  });
  if (!menus.some((e) => e.hints?.overlay === 'actions') || !menus.some((e) => e.hints?.overlay === 'status'))
    throw Error('原稿缺少任务操作菜单或状态子菜单');
  screen.elements = [...chrome, notes, grid, ...menus.sort((a, b) => b.x - a.x)];
}

// Select only the verified placements found together on this artboard.
// Each card keeps its own source instance, state, geometry and text overrides.
function applyCardList(
  screen: FigScreen,
  screens: FigScreen[],
  board: ReturnType<typeof inspectBoard>,
  layer: SketchLayer,
  origin: FigSceneOrigin,
  chrome: FigElement[],
) {
  const selected = board.slots.flatMap((slot) => {
    const item = frames.entries.find((entry) => entry.groupId === slot.layer.do_objectID);
    return item ? [{ slot, item }] : [];
  });
  const template = selected.some(({ item }) => item.kind === 'TemplateCard');
  const service = selected.some(({ item }) => item.kind === 'ServiceCard');
  if (!template && !service) return false;
  const get = (key: string) => screen.elements.find((n) => n.id === screen.id + '/' + key);
  const seed = get('table') ?? get('toolbar') ?? get('record-0');
  if (!seed) throw Error('需求未提供列表场景');
  const pick = (kind: string) => selected.filter((s) => s.item.kind === kind);
  function part(
    which: (typeof selected)[number],
    role: string,
    name: string,
    hints: NonNullable<FigElement['hints']> = {},
  ) {
    return placedObject(
      which.slot,
      which.item,
      role,
      { ...seed!, id: screen.id + '/' + role, name },
      origin,
      { collection: true, ...hints },
    );
  }
  function one(kind: string, role: string, name: string) {
    const list = pick(kind);
    if (list.length !== 1) throw Error('原稿缺少唯一的' + name);
    return part(list[0]!, role, name);
  }
  if (service) {
    const about = one('ServiceDescription', 'description', '模型服务说明');
    const toolbar = one('ServiceToolbar', 'toolbar', '服务工具栏');
    const create = get('create')?.target ?? get('toolbar')?.links?.[0]?.target;
    const detail =
      screen.elements.find((e) => e.parent === screen.id + '/record-0' && e.target)?.target ??
      get('record-0')?.links?.[0]?.target;
    if (!create || !detail) throw Error('部署或详情缺少需求目标');
    toolbar.links = [{ label: '新建部署', target: create }];
    const sources = pick('ServiceCard').sort((a, b) => a.slot.y - b.slot.y);
    const cards = sources.map((source, rowIndex) => {
      const seed = get('record-' + rowIndex);
      const e = part(source, 'record-' + rowIndex, '模型服务 ' + (rowIndex + 1));
      e.rowIndex = rowIndex;
      e.links = [{ label: '模型服务详情', target: detail }];
      if (seed?.dataset)
        e.dataset = Object.fromEntries(
          Object.entries(seed.dataset).filter(([key]) => ['部署方式', '镜像', '健康检查'].includes(key)),
        );
      return e;
    });
    const pager = one('ServicePager', 'pagination', '卡片分页');
    pager.hints = { ...pager.hints, total: cards.length, pageSize: cards.length, currentPage: 1 };
    Object.assign(pager, bindDce6(pager));
    const actions = one('ServiceActions', 'menu-actions', '服务操作');
    const secondary = one('ServiceSecondary', 'menu-status', '修改状态');
    actions.hints = { ...actions.hints, overlay: 'actions' };
    secondary.hints = { ...secondary.hints, overlay: 'status' };
    actions.links = serviceActions(screens);
    secondary.links = [
      { label: 'Sync 恢复', command: 'sync' },
      { label: '暂停更新', command: 'pause' },
    ];
    if (
      cards.some(
        (e, i) => e.x !== toolbar.x || e.width !== toolbar.width || e.y < (cards[i - 1]?.y ?? toolbar.y),
      ) ||
      pager.y < cards.at(-1)!.y + cards.at(-1)!.height
    )
      throw Error('服务卡片、工具栏和分页不在同一个原稿列表');
    screen.width = layer.frame.width;
    screen.height = layer.frame.height;
    screen.elements = [...chrome, about, toolbar, ...cards, pager, actions, secondary];
    return true;
  }
  const about = one('TemplateDescription', 'description', '模板说明');
  const toolbar = one('TemplateToolbar', 'toolbar', '模板工具栏');
  const create = get('create')?.target ?? get('toolbar')?.links?.[0]?.target;
  const detail =
    screen.elements.find((e) => e.parent === screen.id + '/record-0' && e.target)?.target ??
    get('record-0')?.links?.[0]?.target;
  if (!create || !detail) throw Error('模板导入或详情缺少需求中的目标页面');
  toolbar.links = [{ label: '导入模板', target: create }];
  const filters = one('TemplateFilters', 'filters', '模板筛选');
  const contributors = pick('TemplateCard').sort((a, b) => a.slot.y - b.slot.y || a.slot.x - b.slot.x);
  const cards = contributors.map((card, rowIndex) => {
    const e = part(card, 'record-' + rowIndex, '模板卡片 ' + (rowIndex + 1));
    e.rowIndex = rowIndex;
    e.links = [
      { label: '模板详情', target: detail },
      { label: '使用模板部署', destination: 'deploy' },
      { label: '删除模板', command: 'delete' },
    ];
    return e;
  });
  const tips = pick('TemplateTip').map((t) => {
    const tip = part(t, 'tooltip', '使用模板部署');
    const owner = cards.find(
      (c) => tip.x >= c.x && tip.x < c.x + c.width && tip.y >= c.y && tip.y < c.y + c.height,
    );
    if (!owner) throw Error('原稿提示缺少关联的卡片');
    tip.hints = { ...tip.hints, anchor: owner.id };
    return tip;
  });
  if (
    !cards.length ||
    cards.some(
      (c) =>
        c.x < filters.x + filters.width ||
        c.y < toolbar.y + toolbar.height ||
        c.x + c.width > layer.frame.width,
    )
  )
    throw Error('模板卡片与原稿筛选区或工具栏不匹配');
  screen.width = layer.frame.width;
  screen.height = layer.frame.height;
  screen.elements = [...chrome, about, toolbar, filters, ...cards, ...tips];
  return true;
}

// A scene kit is an ordered set of *placed* objects from one original
// board. Do not flatten each internal Symbol into a fresh top-level layer.
const formLayouts = {
  Deploy: {
    Surface: '表单背景',
    AdvancedResources: '高级配置',
    Resources: '资源配置',
    Tabs: '角色页签',
    SectionTitle: '资源标题',
    Mode: '推理模式',
    Model: '模型配置',
    Base: '基本信息',
    Footer: '提交并部署',
    Image: '镜像地址',
  },
  Hydra: {
    Surface: '表单背景',
    Resources: '资源配置',
    Mode: '推理模式',
    Model: '模型配置',
    Base: '基本信息',
    Footer: '提交并部署',
  },
};
type KitItem = { slot: SketchSlot; item: Frame };
function placedKit(layer: SketchLayer, masters: Map<string, SketchLayer>): KitItem[] {
  return visiblePlacements(layer).flatMap((position) => {
    const node = position.layer;
    const item = frames.entries.find((n) => n.groupId === node.do_objectID);
    if (!item) return [];
    const master = node._class === 'symbolInstance' ? masters.get(node.symbolID ?? '') : undefined;
    return [
      {
        item,
        slot: {
          ...position,
          master,
          name: master?.name ?? node.name,
          width: node.frame.width,
          height: node.frame.height,
        },
      },
    ];
  });
}
function serviceActions(screens: FigScreen[]): FigNavigationLink[] {
  const route = (label: string, name: RegExp): FigNavigationLink => {
    const target = screens.find((s) => name.test(s.name))?.id;
    return target ? { label, target } : { label };
  };
  return [
    { label: '查看 YAML', command: 'yaml' },
    { label: '修改状态', command: 'actions' },
    route('编辑 YAML', /编辑 YAML/),
    route('服务测试', /服务测试任务/),
    route('导出模版', /导出模板$/),
    route('更新服务', /更新服务/),
    route('扩缩容', /扩缩容/),
    { label: '删除服务', command: 'delete' },
  ];
}

type ScaleSource = { service: SketchLayer; dialog: SketchLayer };
function applyScaleDialog(
  screen: FigScreen,
  screens: FigScreen[],
  layer: SketchLayer,
  origin: FigSceneOrigin,
  chrome: FigElement[],
  companion: ScaleSource,
  masters: Map<string, SketchLayer>,
) {
  // The service view supplies the shell only. Its companion sketch is
  // a real scale dialog, with a disabled current and editable target count.
  const { dialog: dialogBoard, service: underlay } = companion;
  const controls = placedKit(dialogBoard, masters);
  const services = screens.find((s) => s.name === '模型服务列表');
  const submit = screen.elements.find((e) => e.operation === 'update');
  if (!services || !submit) throw Error('扩缩容缺少目标服务或提交操作');
  screen.width = layer.frame.width;
  screen.height = layer.frame.height;
  const before = origin.placements.length;
  if (
    underlay.frame.width !== layer.frame.width ||
    underlay.frame.height !== layer.frame.height ||
    !applyServicePage(screen, screens, underlay, origin, chrome, placedKit(underlay, masters))
  )
    throw Error('扩缩容缺少相同画板尺寸的服务详情');
  for (const placed of origin.placements.slice(before)) placed.sourceBoard = underlay.do_objectID;
  // Keep the real content behind the modal. It cannot start another flow.
  for (const el of screen.elements.slice(chrome.length)) delete el.links;
  const part = (kind: string, key: string, name: string) => {
    const matches = controls.filter(({ item }) => item.kind === kind);
    const match = matches[0];
    if (!match || matches.length !== 1) throw Error('扩缩容缺少唯一的原稿先例 · ' + name);
    const entry = placedObject(
      match.slot,
      match.item,
      key,
      { ...submit, id: screen.id + '/' + key, name },
      origin,
      {
        section: kind,
        dialog: 'Scale',
      },
    );
    origin.placements.at(-1)!.sourceBoard = dialogBoard.do_objectID;
    return entry;
  };
  const backdrop = part('ScaleBackdrop', 'backdrop', '扩缩容遮罩');
  if (backdrop.width !== screen.width || backdrop.x || backdrop.y) throw Error('扩缩容遮罩与画板宽度不匹配');
  backdrop.height = screen.height;
  const dialog = part('ScaleSimple', 'dialog', '扩缩容');
  dialog.links = [{ label: '取消', target: services.id }];
  dialog.operation = submit.operation!;
  dialog.target = services.id;
  const name = services.elements.find((e) => e.rowIndex === 0)?.dataset?.服务名称;
  dialog.text = name ? '扩缩容（服务 ' + name + '）' : '扩缩容';
  screen.elements.push(backdrop, dialog);
}

function applyOverlayPage(
  screen: FigScreen,
  screens: FigScreen[],
  layer: SketchLayer,
  origin: FigSceneOrigin,
  chrome: FigElement[],
  library: KitItem[],
) {
  const report = library.some(({ item }) => item.kind === 'ReportDialog');
  if (!report && !library.some(({ item }) => item.kind === 'YamlDialog')) return false;
  const family = report ? 'Report' : 'Yaml';
  const back = screens.find((s) => (report ? s.name === '测试任务详情' : s.name === '模型服务列表'));
  const deployment = screen.scene?.deployment;
  const submit = screen.elements.find((n) => n.operation);
  const backId = deployment
    ? (screen.elements.find((e) => e.id === screen.id + '/cancel')?.target ??
      submit?.links?.find((l) => l.label === '取消')?.target)
    : back?.id;
  if (!backId || (!report && !submit)) throw Error('弹窗缺少返回目标或提交动作');
  const names: Record<string, string> = report
    ? {
        Description: '测试说明',
        Table: '测试任务',
        Menu: '任务操作',
        Backdrop: '报告遮罩',
        Dialog: '测试报告',
        Content: '报告正文',
      }
    : {
        Surface: '表单背景',
        Info: '基本信息',
        Footer: '提交修改',
        Label: '配置标签',
        Editor: 'YAML 配置',
        Help: '配置提示',
        Backdrop: '预览遮罩',
        Dialog: 'YAML 预览',
      };
  const parts = new Set(Object.keys(names));
  const body = library.flatMap(({ slot, item }) => {
    if (!item.kind.startsWith(family)) return [];
    const part = item.kind.slice(family.length);
    const name = names[part];
    if (!name || !parts.delete(part)) throw Error('弹窗原稿存在重复或未知区域 · ' + item.kind);
    const key = part === 'Footer' ? 'submit' : part.toLowerCase();
    const entry = placedObject(slot, item, key, { ...chrome[2]!, id: screen.id + '/' + key, name }, origin, {
      ...(deployment ? { deployMethod: deployment.method, updating: submit?.operation === 'update' } : {}),
      section: part === 'Footer' ? 'Footer' : item.kind,
      ...(part === 'Content' ? { cardGrid: 6 } : {}),
      ...(part === 'Dialog' || part === 'Backdrop' ? { dialog: family } : {}),
    });
    if (part === 'Dialog') {
      entry.links = [{ label: '关闭', target: backId }];
      if (report) entry.links.push({ label: '下载', command: 'report' });
    }
    if (part === 'Footer') {
      Object.assign(entry, {
        kind: 'button',
        text: deployment ? (submit?.operation === 'update' ? '提交更新' : '提交并部署') : '保存',
        target: submit?.target ?? backId,
        action: 'submit',
        operation: submit!.operation,
        links: [
          { label: '取消', target: backId },
          { label: '预览 YAML', command: 'yaml' },
        ],
      });
    }
    return [entry];
  });
  if (parts.size) throw Error('弹窗样板缺少对应的原稿组件 · ' + Array.from(parts).join('、'));
  screen.width = layer.frame.width;
  screen.height = layer.frame.height;
  screen.elements = [...chrome, ...body];
  return true;
}

function applyTesting(
  screen: FigScreen,
  screens: FigScreen[],
  layer: SketchLayer,
  origin: FigSceneOrigin,
  chrome: FigElement[],
  library: KitItem[],
) {
  const form = library.some(({ item }) => item.kind === 'NewTestName');
  if (!form && !library.some(({ item }) => item.kind === 'TestDetails')) return false;
  const groups = screen.elements.find((n) => n.caseGroups)?.caseGroups;
  const list = screens.find((s) => s.name === '模型测试列表');
  if (!list || !groups) throw Error('测试任务需要关联真实测试清单及用例');
  const part = (kind: string, role: string, name: string, hints: FigElement['hints'] = {}) => {
    const matches = library.filter(({ item }) => item.kind === kind);
    if (matches.length !== 1) throw Error('测试原稿缺少唯一的' + name);
    const { slot, item } = matches[0]!;
    return placedObject(slot, item, role, { ...chrome[2]!, id: screen.id + '/' + role, name }, origin, {
      section: kind,
      collection: true,
      ...hints,
    });
  };
  const body: FigElement[] = [];
  const back = { label: '取消', target: list.id };
  chrome[2]!.links = [{ ...back, label: '返回' }];
  if (form) {
    const original = screen.elements.find((e) => e.operation === 'create' || e.operation === 'update');
    if (!original) throw Error('缺少测试提交动作');
    const editing = original.operation === 'update';
    const name = part('NewTestName', 'name', '测试名称', { editing });
    const service = part('NewTestService', 'service', '目标服务');
    service.options = screen.elements.find((e) => e.dataKey === '目标服务' && e.options)?.options ?? [];
    const mandatory = part('NewTestCases', 'cases', '功能用例');
    mandatory.caseGroups = groups;
    const basic = part('NewTestBasic', 'basic', '基本功能', { cardGrid: 2, defaultChecked: true });
    const advanced = part('NewTestAdvanced', 'advanced', '高级功能', { cardGrid: 2, defaultChecked: false });
    basic.caseGroups = groups;
    advanced.caseGroups = groups;
    const footer = part('NewTestFooter', 'submit', '测试操作栏', { section: 'Footer' });
    Object.assign(footer, {
      text: editing ? '保存修改' : '创建测试',
      operation: original.operation,
      target: list.id,
      action: 'submit',
      links: [back],
    });
    body.push(
      part('NewTestSurface', 'surface', '用例表单背景'),
      name,
      service,
      part('NewTestScope', 'scope', '测试范围'),
      mandatory,
      basic,
      advanced,
      footer,
      part('NewTestTip', 'tip', '配置提示'),
    );
  } else {
    const detail = part('TestDetails', 'details', '测试任务详情', { cardGrid: 4 });
    detail.caseGroups = groups;
    const report = screens.find((s) => s.name === '测试报告');
    const edit = screens.find((s) => s.name === '编辑测试配置');
    detail.links = [
      ...(report ? [{ label: '测试报告', target: report.id }] : []),
      ...(edit ? [{ label: '编辑配置', target: edit.id }] : []),
    ];
    body.push(detail);
  }
  screen.width = layer.frame.width;
  screen.height = layer.frame.height;
  screen.elements = [...chrome, ...body];
  return true;
}

function applyServicePage(
  screen: FigScreen,
  screens: FigScreen[],
  layer: SketchLayer,
  origin: FigSceneOrigin,
  chrome: FigElement[],
  library: KitItem[],
) {
  // Keep the relationships between the two detail states, including the
  // expanded actions menu authored on the configuration artboard.
  const has = (kind: string) => library.some(({ item }) => item.kind === kind);
  const part = (kind: string, role: string, name: string, hints: FigElement['hints'] = {}) => {
    const matches = library.filter(({ item }) => item.kind === kind);
    if (matches.length !== 1) throw Error('原稿缺少唯一的' + name);
    const { slot, item } = matches[0]!;
    return placedObject(slot, item, role, { ...chrome[2]!, id: screen.id + '/' + role, name }, origin, {
      section: kind,
      collection: true,
      ...hints,
    });
  };
  const body: FigElement[] = [];
  const topology = has('ServiceTopology');
  if (topology || has('ConfigurationSettings')) {
    const summary = part(topology ? 'ServiceSummary' : 'ConfigurationSummary', 'summary', '模型服务基本信息');
    const tabs = topology
      ? part('ServiceTopology', 'topology', '服务拓扑')
      : part('ConfigurationTabs', 'tabs', '模型服务配置页签');
    const peer = screens.find((s) => s.name === (topology ? '拓扑与配置' : '模型服务详情'));
    if (peer) tabs.links = [{ label: topology ? '模型服务配置' : '服务拓扑', target: peer.id }];
    body.push(summary, tabs);
    if (!topology) {
      const settings = part('ConfigurationSettings', 'settings', '访问方式与模型权重');
      const menu = part('ConfigurationMenu', 'menu-actions', '服务操作', { serviceMenu: true });
      menu.links = serviceActions(screens);
      body.push(settings, menu);
    }
  } else if (has('MonitoringCharts')) {
    body.push(
      part('MonitoringDescription', 'description', '服务观测说明'),
      part('MonitoringCharts', 'charts', '服务观测仪表盘'),
      part('MonitoringSearch', 'search', '模型服务选项'),
    );
  } else return false;
  screen.width = layer.frame.width;
  screen.height = layer.frame.height;
  screen.elements = [...chrome, ...body];
  return true;
}

function applyDetailList(
  screen: FigScreen,
  screens: FigScreen[],
  layer: SketchLayer,
  origin: FigSceneOrigin,
  chrome: FigElement[],
  library: KitItem[],
) {
  const kind = (k: string) => library.find((v) => v.item.kind === k);
  const pod = kind('PodBasics');
  if (pod) {
    const list = screens.find((s) => s.name === '资源列表');
    if (list) chrome[1]!.links = [{ label: '返回', target: list.id }];
    const basics = placedObject(
      pod.slot,
      pod.item,
      'basics',
      { ...chrome[2]!, id: screen.id + '/basics', name: '容器组基本信息' },
      origin,
      { resourceDetail: true },
    );
    screen.width = layer.frame.width;
    screen.height = layer.frame.height;
    screen.elements = [...chrome, basics];
    return true;
  }
  const resource = kind('ResourceFirst');
  if (!resource && !kind('HistoryCurrent')) return false;
  const family = resource ? 'Resource' : 'History';
  const seed = chrome[2]!;
  const part = (
    name: string,
    role: string,
    label: string,
    options: NonNullable<FigElement['hints']> = {},
  ) => {
    const list = library.filter((v) => v.item.kind === family + name);
    if (list.length !== 1) throw Error('原稿缺少唯一的' + label);
    const { slot, item } = list[0]!;
    return placedObject(slot, item, role, { ...seed, id: screen.id + '/' + role, name: label }, origin, {
      collection: true,
      ...options,
    });
  };
  const description = part('Description', 'description', resource ? '资源列表说明' : '历史版本说明');
  const toolbar = part('Toolbar', 'toolbar', resource ? '资源工具栏' : '历史版本工具栏');
  const body: FigElement[] = [];
  if (resource) {
    const detail = screens.find((s) => s.name === '资源详情');
    const list = screens.find((s) => s.name === '资源列表');
    for (const [i, partName] of ['First', 'Second', 'Third'].entries()) {
      const table = part(partName, 'table-' + i, '角色资源表 ' + (i + 1), {
        resourceGrid: true,
        resourceDetail: screen === detail,
      });
      if (detail) table.links = [{ label: '资源详情', target: detail.id }];
      body.push(table);
    }
    const menu = part('Menu', 'menu-actions', '服务操作', { serviceMenu: true });
    menu.links = serviceActions(screens);
    body.push(toolbar, description, menu);
    if (screen === detail && list) seed.links = [{ label: '返回', target: list.id }];
  } else {
    const background = part('Surface', 'surface', '历史版本背景');
    const header = part('Columns', 'columns', '历史版本表头');
    const rows = ['Current', 'Previous', 'Older'].map((state, rowIndex) => {
      const row = part(state, 'record-' + rowIndex, '历史记录 ' + (rowIndex + 1), { historyRow: true });
      row.rowIndex = rowIndex;
      return row;
    });
    const pager = part('Pager', 'pagination', '版本分页');
    pager.hints = { ...pager.hints, total: rows.length, pageSize: 10, currentPage: 1 };
    Object.assign(pager, bindDce6(pager));
    body.push(description, background, toolbar, header, ...rows, pager);
  }
  screen.width = layer.frame.width;
  screen.height = layer.frame.height;
  screen.elements = [...chrome, ...body];
  return true;
}

function applyPlacedForm(
  screen: FigScreen,
  layer: SketchLayer,
  origin: FigSceneOrigin,
  chrome: FigElement[],
  library: KitItem[],
) {
  const family = (Object.keys(formLayouts) as (keyof typeof formLayouts)[]).find((k) =>
    library.some(({ item }) => item.kind === k + 'Surface'),
  );
  if (!family) return false;
  const partNames: Readonly<Record<string, string>> = formLayouts[family];
  const submit = screen.elements.find((e) => e.operation);
  const cancel =
    screen.elements.find((e) => e.id === screen.id + '/cancel')?.target ?? submit?.links?.[0]?.target;
  if (!submit || !cancel) throw Error('需求缺少表单操作或返回路径');
  const found = new Set<string>();
  const body = library.flatMap(({ slot, item }) => {
    if (!item.kind.startsWith(family)) return [];
    const part = item.kind.slice(family.length),
      name = partNames[part];
    if (!name || found.has(part)) throw Error('原稿中的表单区域无法唯一定位 · ' + part);
    found.add(part);
    const role = part === 'Footer' ? 'submit' : part.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase()).slice(1);
    const native = placedObject(slot, item, role, { ...submit, id: screen.id + '/' + role, name }, origin, {
      section: part,
      hydraLaunch: screen.scene?.deployment?.hydra ?? family === 'Hydra',
      deployMethod: family === 'Hydra' ? '预置模板' : '通用模板',
      updating: submit.operation === 'update',
    });
    if (part === 'Footer') {
      native.kind = 'button';
      native.name = native.text = submit.operation === 'update' ? '提交更新' : name;
      native.action = 'submit';
      if (submit.operation) native.operation = submit.operation;
      if (submit.target) native.target = submit.target;
      native.links = [
        { label: '取消', target: cancel },
        { label: '预览 YAML', command: 'yaml' },
      ];
    }
    return [native];
  });
  if (Object.keys(partNames).some((key) => !found.has(key))) throw Error('原稿中未找到完整的表单组合');
  screen.width = layer.frame.width;
  screen.height = layer.frame.height;
  screen.elements = [...chrome, ...body];
  return true;
}

export function applyBoard(
  screen: FigScreen,
  screens: FigScreen[],
  layer: SketchLayer,
  page: string,
  masters: Map<string, SketchLayer>,
  sourceDigest: string = frames.sourceSha256,
  scaleDialog?: ScaleSource,
) {
  const scene = screen.scene;
  if (
    !scene ||
    layer.do_objectID !== scene.board ||
    !isReferenceBoard(layer) ||
    (layer._class !== 'artboard' && !(layer._class === 'group' && layer.groupBehavior === 1))
  )
    throw Error('画板与所选样板不匹配，或原稿已停用');
  const board = inspectBoard(layer, masters);
  screen.background = boardBackground(layer);
  const sidebar = checkSlot('sidebar', board.sidebar),
    bar = checkSlot('bar', board.bar),
    title = checkSlot('title', board.title);
  const nav = navigationPattern(sidebar.slot.layer, masters);
  const get = (id: string) => screen.elements.find((e) => e.id === screen.id + '/' + id);
  const root = get('navigation'),
    top = get('bar'),
    heading = get('page-header');
  if (!root || !top || !heading) throw Error('样板未提供完整页面框架');
  const origin: FigSceneOrigin = {
    sourceDigest,
    page,
    width: layer.frame.width,
    height: layer.frame.height,
    navigation: nav,
    patterns: Object.keys(board.patterns),
    placements: [bar.record, sidebar.record, title.record],
  };
  let submit = screen.elements.find(
    (e) => e.hints?.templateStage === 'yaml' || e.hints?.templateStage === 'metadata',
  );
  // Both the detail view and the entry to editing show the original
  // metadata step. Only workspace templates can proceed to the YAML step.
  if (!submit && /^(模板详情|编辑模板)$/.test(screen.name) && board.patterns['step-page']) {
    const list = screens.find((s) => s.name === '模板列表与筛选');
    const editor = screens.find((s) => s.name === '编辑模板');
    const form = get('body');
    const peer = editor?.elements.find((e) => e.hints?.workspaceTarget)?.hints?.workspaceTarget;
    if (!list || !editor || !form || typeof peer !== 'string')
      throw Error('模板详情缺少列表或工作空间编辑流程');
    form.id = screen.id + '/form';
    submit = {
      ...form,
      id: screen.id + '/submit',
      kind: 'button',
      action: 'navigate',
      target: editor.id,
      links: [{ label: '取消', target: list.id }],
      hints: {
        templateOverview: true,
        templateStage: 'metadata',
        peer,
        ...(screen === editor ? { workspaceTarget: peer } : {}),
      },
    };
  }
  const previous = get('back');
  const caption = get('title');
  const kit = placedKit(layer, masters);
  const companion = templates.find((t) => t.board === scene.board)?.scale;
  if (companion) {
    if (
      !scaleDialog ||
      scaleDialog.service.do_objectID !== companion.service ||
      scaleDialog.dialog.do_objectID !== companion.dialog
    )
      throw Error('未核对扩缩容弹窗的原稿出处');
    applyScaleDialog(screen, screens, layer, origin, [top, root, heading], scaleDialog, masters);
  } else if (submit) applyStepPage(screen, layer, board, origin, submit, [top, root, heading]);
  else if (
    !applyOverlayPage(screen, screens, layer, origin, [top, root, heading], kit) &&
    !applyTesting(screen, screens, layer, origin, [top, root, heading], kit) &&
    !applyServicePage(screen, screens, layer, origin, [top, root, heading], kit) &&
    !applyDetailList(screen, screens, layer, origin, [top, root, heading], kit) &&
    !applyPlacedForm(screen, layer, origin, [top, root, heading], kit) &&
    !applyCardList(screen, screens, board, layer, origin, [top, root, heading])
  )
    applyTestTable(screen, board, layer, origin, [top, root, heading]);
  const label = directTitle(title.slot);
  const detail = title.item.kind === 'Breadcrumb' || title.item.kind === 'ServiceTitle';
  const explicitTitle = screen.name.split(' · ')[0]!;
  // Console titles come from the placed slot. Replace only business content
  // on intentional variants, leaving a parent breadcrumb in its own slot.
  const text = detail
    ? explicitTitle
    : /更新服务|编辑|导出|保存为|Hydra|模板详情/.test(explicitTitle)
      ? explicitTitle
      : (label ?? caption?.text ?? explicitTitle);
  const cluster = sidebar.item.kind === 'KpandaRail';
  const links = cluster ? root.links : navigationLinks(screens);
  const firstService = screens
    .find((s) => s.name.includes('模型服务列表'))
    ?.elements.find((n) => n.rowIndex === 0)?.dataset;
  const objectName = firstService?.['服务名称'] ?? firstService?.['名称'];
  const workspace = firstService?.['工作空间'];
  const prefix = detail && objectName && nav.depth === 'detail' ? '模型服务：' + objectName : undefined;
  Object.assign(top, {
    x: bar.slot.x,
    y: bar.slot.y,
    width: screen.width,
    height: bar.slot.height,
    text: '',
  });
  useFrame(top, bar.item);
  Object.assign(root, {
    x: sidebar.slot.x,
    y: sidebar.slot.y,
    width: sidebar.slot.width,
    height: cluster ? sidebar.slot.height : screen.height - sidebar.slot.y,
    text: '',
    links,
  });
  useFrame(root, sidebar.item, {
    scope: nav.workspace,
    level: nav.depth,
    ...(nav.workspace !== 'none' && workspace ? { workspace } : {}),
    ...(!cluster && nav.depth === 'detail' && objectName ? { object: objectName } : {}),
  });
  Object.assign(heading, {
    x: title.slot.x,
    y: title.slot.y,
    width: screen.width - title.slot.x,
    height: title.slot.height,
    text: cluster || title.item.kind === 'ServiceTitle' ? '' : text,
    name: text,
  });
  if (submit) {
    const back = submit.links?.find((l) => l.label === '取消');
    if (back) heading.links = [{ ...back, label: '返回' }];
  }
  if (previous?.target && !screen.elements.some((n) => n.hints?.resourceDetail))
    heading.links = [{ label: '返回', target: previous.target }];
  if (
    screen.elements.some(
      (e) => e.hints?.serviceMenu || (e.hints?.section === 'ServiceTopology' && e.links?.length),
    )
  )
    heading.links = [...(heading.links ?? []), { label: '服务操作', command: 'actions' }];
  const task = screen.elements.some((e) => e.hints?.section === 'TestDetails');
  if (task) {
    heading.links = [...(heading.links ?? []), { label: '任务操作', command: 'actions' }];
    heading.commands = ['pause', 'resume', 'retry', 'duplicate', 'complete', 'delete'];
  }
  useFrame(heading, title.item, {
    heading: true,
    ...(task ? { testTitle: true } : {}),
    type: detail || cluster ? '3rd' : '2nd',
    ...(prefix ? { prefix } : {}),
  });
  screen.elements = screen.elements.filter((e) => e !== previous && e !== caption);
  scene.origin = origin;
}

export async function assembleFromSource(source: SketchSource, draft: FigScreen[]) {
  const screens = draft.filter((s) => !s.scene?.state);
  const masters = sketchMasters(await source.page(frames.symbolsPage));
  const proof: Readonly<Record<string, string>> = references;
  const verified = new Set<string>();
  const verify = async (id: string) => {
    const { layer, page } = await source.board(id);
    if (layer.do_objectID !== id || layer.isVisible === false) throw Error('原稿画板已停用或来源不匹配');
    if (!verified.has(layer.do_objectID)) {
      if (
        !Object.hasOwn(proof, layer.do_objectID) ||
        designFingerprint(layer, masters) !== proof[layer.do_objectID]
      )
        throw Error('该画板或引用的 Sketch Symbol 已变更，请先复核受影响的组件');
      verified.add(layer.do_objectID);
    }
    return { layer, page };
  };
  const forms = deploymentVariants(screens);
  for (const screen of [...screens, ...forms]) {
    try {
      if (!screen.scene) throw Error('没有符合当前任务的已验证 Sketch 样板，请选择已有样板或补充原稿先例');
      const { layer, page } = await verify(screen.scene.board);
      const companion = templates.find((t) => t.board === layer.do_objectID)?.scale;
      const supplement = companion
        ? { service: (await verify(companion.service)).layer, dialog: (await verify(companion.dialog)).layer }
        : undefined;
      applyBoard(screen, screens, layer, page, masters, source.sha256, supplement);
    } catch (error) {
      throw Error(screen.name + ' · ' + (error instanceof Error ? error.message : '未找到原稿先例'));
    }
  }

  const partsByBoard = new Map<string, KitItem[]>();
  const states: FigScreen[] = [];
  for (const template of interactionStates(screens)) {
    const { layer, page } = await verify(template.board);
    const { width, height } = layer.frame;
    const origin: FigSceneOrigin = {
      sourceDigest: source.sha256,
      page,
      width,
      height,
      patterns: ['interaction-' + template.state],
      placements: [],
    };
    const id = 'state-' + template.state;
    const elements: FigElement[] = [];
    const seed = screens[0]?.elements[0];
    if (!seed) throw Error('找不到关联的业务页面');
    for (const kind of template.parts) {
      const board = stateSource(template, kind);
      if (!partsByBoard.has(board)) {
        const original = await verify(board);
        partsByBoard.set(board, placedKit(original.layer, masters));
      }
      const matches = partsByBoard.get(board)!.filter((p) => p.item.kind === kind);
      if (matches.length !== 1) throw Error(template.name + ' · 无法确认原始组件位置 ' + kind);
      const { slot, item } = matches[0]!;
      if (
        kind.endsWith('Backdrop') &&
        (slot.x !== 0 || slot.y !== 0 || slot.width !== width || slot.height !== height)
      )
        throw Error(template.name + ' · 遮罩与画板尺寸不一致');
      const element = placedObject(
        slot,
        item,
        kind,
        { ...seed, id: id + '/' + kind, name: kind.endsWith('Dialog') ? template.name : slot.layer.name },
        origin,
        {
          section: kind,
          interactionState: template.state,
          ...(template.state === 'sync' && item.designKey === 'extend/code-editor'
            ? { readonly: true, language: 'yaml' }
            : {}),
          ...(kind.endsWith('Dialog') ? { interactionDialog: true } : {}),
        },
      );
      if (board !== template.board) origin.placements.at(-1)!.sourceBoard = board;
      if (kind === 'RetryOption') {
        // The source has two choices. The requirement adds a third. Repeat
        // the same occurrence at its authored row pitch and record the
        // unmodified Sketch rect above as the evidence for this derivation.
        const group = elements.find((e) => e.hints?.section === 'RetryDialog')!;
        const siblings = matches[0]!.slot.path;
        const { layer: original } = await verify(board);
        const row = visiblePlacements(original).find((p) => p.layer.do_objectID === item.groupId)!;
        const before = visiblePlacements(original)
          .filter(
            (p) =>
              p.y < row.y &&
              p.x === row.x &&
              p.layer.frame.width === item.width &&
              p.layer.frame.height === item.height &&
              p.path.length === siblings.length &&
              p.path.slice(0, -1).every((id, idx) => id === siblings[idx]),
          )
          .sort((a, b) => b.y - a.y)[0];
        if (!before || row.y - before.y < item.height || row.y - before.y > group.height - item.height)
          throw Error('未找到相邻的重试选项');
        const pitch = row.y - before.y;
        element.y += pitch;
        element.name = '重新配置测试项';
        group.hints = { ...group.hints, repeatPitch: pitch };
      }
      elements.push(element);
    }
    states.push({
      id,
      name: '交互 · ' + template.name,
      width,
      height,
      elements,
      scene: { state: template.state, board: template.board, terms: [template.name], origin },
    });
  }
  draft.splice(0, draft.length, ...screens, ...states, ...forms);
}
