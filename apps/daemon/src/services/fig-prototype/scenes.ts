import { compatibleState } from './sketch-states.js';
import precedents from './dce6-precedents.json' with { type: 'json' };
import { layoutScene } from './layouts.js';
import { bindDce6 } from './dce6.js';
import type { FigPrecedent, FigPrototype, FigScreen } from '@open-design/contracts';
import templates from './dce6-scenes.json' with { type: 'json' };

// Only match declared intent, never search user-entered values or reuse
// project text as a global recommendation. Shared design keys break ties.
export function sceneLibrary(screens: FigScreen[]): NonNullable<FigPrototype['sceneLibrary']> {
  const recommendations = screens.flatMap((screen) => {
    const composition=screen.scene?.composition;
    if(composition) return composition.candidates.map(candidate=>({
      screen:screen.id, board:candidate.board, terms:candidate.matched,
      sharedKeys:[...new Set(screen.elements.flatMap(e=>e.designKey?[e.designKey]:[]))],
      ...(composition.selections.some(s=>s.board===candidate.board)?{applied:screen.scene!.origin!.placements
        .filter(p=>(p.sourceBoard??screen.scene!.board)===candidate.board).map(p=>p.groupId??p.symbolId!)}:{}),
    }));
    if (screen.scene?.state) return [];
    const keys = new Set(screen.elements.map((e) => e.designKey));
    const actions = new Set(screen.elements.flatMap((e) => e.commands ?? (e.command ? [e.command] : [])));
    const intents = [screen.name.toLowerCase()];
    if (actions.has('retry')) intents.push('重试', '删除任务');
    if (actions.has('sync')) intents.push('同步恢复');
    if (actions.has('cases')) intents.push('功能用例');
    if (actions.has('report')) intents.push('下载报告');
    return templates
      .flatMap((template) => {
        const applied =
          screen.scene?.board === template.board
            ? screen.elements.flatMap((e) => (e.sceneSymbol ? [e.sceneSymbol] : []))
            : undefined;
        const terms = applied
          ? screen.scene!.terms
          : template.terms.filter((term) => intents.some((intent) => intent.includes(term)));
        if (!terms.length) return [];
        const sharedKeys = template.designKeys.filter((key) => keys.has(key));
        const direct = terms.some((term) => intents[0]!.includes(term));
        return [{ screen: screen.id, board: template.board, terms, sharedKeys, direct, applied }];
      })
      .sort(
        (a, b) =>
          Number(!!b.applied) - Number(!!a.applied) ||
          Number(b.direct) - Number(a.direct) ||
          b.sharedKeys.length - a.sharedKeys.length,
      )
      .map(({ screen, board, terms, sharedKeys, applied }) => ({
        screen,
        board,
        terms,
        sharedKeys,
        ...(applied ? { applied: [...new Set(applied)] } : {}),
      }));
  });
  const origins = screens.flatMap(s=>s.scene?.origin?[{screen:s.id,board:s.scene.board,evidence:s.scene.origin}]:[]);
  // Discoverable by both the UI and "workbench fig show". These examples
  // never enter the ranked candidate list or authorize placement.
  return { templates, recommendations, precedents: {
      sourceDigest: precedents.sourceDigest, examples: precedents.examples as FigPrecedent[],
    }, ...(origins.length ? { origins } : {}) };
}

export function sceneCompatible(screen: FigScreen) {
  if (screen.scene?.records) return !!screen.scene.origin?.placements.length &&
    screen.scene.composition?.selections.every(s=>templates.some(t=>t.board===s.board));
  if (screen.scene?.state) return compatibleState(screen);
  const template = templates.find((t) => t.board === screen.scene?.board);
  return (
    (!screen.scene || !!template) &&
    screen.elements.every(
      (e) =>
        !e.sceneSymbol ||
        (template &&
          templates.some(
            (t) => t.scene === template.scene && t.components.some((c) => c.symbolID === e.sceneSymbol),
          )),
    )
  );
}

// Project the measured Sketch slots into the console viewport. Keep all
// requirement IDs, commands and editable content on the resulting FIG layers.
export function applyScene(screen: FigScreen, markdown: string): FigScreen {
  const candidates = sceneLibrary([screen]).recommendations.filter((m) =>
    m.terms.some((term) => screen.name.toLowerCase().includes(term)),
  );
  const section = markdown.split(/^## /m).find((s) => s.startsWith(screen.name));
  const general =
    (screen.elements.some((e) => e.choice?.selected && e.choice.value === '通用模板') &&
      !/默认(?:进入|选择|为)?【?(优选|预置)模板/.test(section ?? '')) ||
    /默认(?:进入|选择|为)?【?通用模板/.test(section ?? '');
  const stage = screen.elements.find((e) => e.hints?.templateStage)?.hints?.templateStage;
  const preset =
    stage && templates.find((t) => t.name === (stage === 'yaml' ? '导入模板 · YAML' : '导入模板 · 基本信息'));
  const selected =
    (preset && { board: preset.board, terms: preset.terms }) ||
    (/拓扑与配置/.test(screen.name) &&
      candidates.find((m) => templates.some((t) => t.board === m.board && t.name === '服务配置'))) ||
    (general &&
      candidates.find((m) => templates.some((t) => t.board === m.board && t.name === '通用模板部署'))) ||
    candidates[0];
  if (!selected) return screen;
  const template = templates.find((t) => t.board === selected.board)!;
  const part = (name: string) => template.components.find((c) => c.name === name);
  const get = (key: string) => screen.elements.find((e) => e.id === screen.id + '/' + key);
  type Element = FigScreen['elements'][number];
  const children = (e: Element) => screen.elements.filter((n) => n.parent === e.id);
  function bind(e: Element, source: (typeof template.components)[number]) {
    e.sceneSymbol = source.symbolID;
    e.name = source.name;
    e.designKey ??= 'core/card';
    Object.assign(e, bindDce6(e));
  }
  const table = get('table'),
    form = get('form'),
    summary = get('summary');
  if (form && get('model')) {
    const source = templates.find((t) => t.name === '优选模板部署')!;
    for (const [key, name] of [
      ['form', '部署基本信息'],
      ['model', '模型配置'],
      ['inference', '推理模式'],
      ['resources', '部署资源配置'],
    ] as const) {
      bind(get(key)!, source.components.find((c) => c.name === name)!);
    }
    for (const e of screen.elements)
      if (e.choice) {
        e.choice.selected = e.choice.value === (general ? '通用模板' : '预置模板');
        e.border = e.choice.selected ? '#008fff' : '#d2daeb';
      }
  } else if (table && part('服务卡片')) {
    const source = part('服务卡片')!;
    const headerHeight = source.slots.find((s) => s[2] === source.width && s[3] !== source.height)![3]!;
    const divider = source.slots.find((s) => s[2] === 1)![0]!;
    const column = get('columns')!;
    screen.elements = screen.elements.filter((e) => e !== column && e.parent !== column.id);
    function place(
      key: string,
      x: number,
      y: number,
      width: number,
      height: number,
      extra: Partial<Element> = {},
    ) {
      const el = get(key);
      if (el) Object.assign(el, { x, y, width, height }, extra);
    }
    function layer(
      parent: Element,
      key: string,
      text: string,
      x: number,
      y: number,
      width: number,
      height: number,
      extra: Partial<Element> = {},
    ) {
      screen.elements.push({
        id: parent.id + '/' + key,
        parent: parent.id,
        name: key,
        text,
        kind: 'text',
        fontSize: 13,
        fontWeight: 400,
        radius: 0,
        fill: 'transparent',
        color: '#626970',
        x,
        y,
        width,
        height,
        ...extra,
      });
    }
    place('title', 240, 62, 500, 36, { fontSize: 20 });
    place('page-header', 210, 50, 1230, 60, { fill: 'transparent' });
    const rows = children(table).filter((e) => e.rowIndex !== undefined);
    const cards = rows.map((_, i) => source.height + (i < 2 ? 32 + i : 68));
    const blockHeight = cards.reduce((n, h) => n + h + 20, -20);
    screen.height = 278 + blockHeight + 134;
    get('navigation')!.height = screen.height - 50;
    place('body', 240, 110, 1170, screen.height - 110, { fill: 'transparent' });
    for (const [i, label] of ['模型服务', '推理模式'].entries()) {
      layer(get('body')!, 'concept-' + i, label, 240, 110 + i * 42, 1170, 32, {
        fill: '#f7f9fc',
        radius: 5,
        designKey: 'core/card',
      });
      Object.assign(screen.elements.at(-1)!, bindDce6(screen.elements.at(-1)!));
    }
    place('tools', 240, 204, 1170, 54, { fill: '#f8fafc', radius: 6 });
    place('status-filter', 252, 216, 154, 30, { fill: '#ffffff', border: '#c4ccdc', borderWidth: 1 });
    place('filter', 428, 216, 460, 30, { radius: 15 });
    place('advanced', 914, 216, 94, 30);
    place('publish', 1176, 216, 112, 30, { parent: get('tools')!.id });
    place('create', 1304, 216, 94, 30);
    place('table', 240, 278, 1170, blockHeight, { fill: 'transparent', designKey: 'core/card' });
    Object.assign(table, bindDce6(table));
    place('prevPage', 1200, screen.height - 106, 92, 32);
    place('nextPage', 1310, screen.height - 106, 92, 32);
    let top = table.y;
    for (const row of rows) {
      const i = row.rowIndex!,
        y = top;
      top += cards[i]! + 20;
      bind(row, source);
      Object.assign(row, {
        x: table.x,
        y,
        width: table.width,
        height: cards[i]!,
        radius: 9,
        shadow: true,
        fill: '#ffffff',
      });
      const banner: Element = {
        ...row,
        id: row.id + '/banner',
        parent: row.id,
        kind: 'panel',
        height: headerHeight,
        name: '服务信息',
        fill: '#f7f9fc',
        shadow: false,
      };
      for (const key of ['dataset', 'rowIndex', 'sceneSymbol', 'component', 'designKey', 'props'] as const)
        delete banner[key];
      screen.elements.splice(screen.elements.indexOf(row) + 1, 0, banner);
      place('actions-' + i, 1322, y + 5, 80, 32);
      place('cell-' + i + '-0', 260, y + 5, 180, 32, { fontWeight: 600 });
      place('cell-' + i + '-2', 451, y + 5, 104, 32);
      place('cell-' + i + '-3', 1200, y + 5, 110, 32);
      const data = row.dataset!;
      const metrics = [
        '集群',
        '推理模式',
        'GPU类型',
        'GPU型号',
        '命名空间',
        '模型访问名称',
        '编排框架',
        '创建时间',
      ];
      metrics.forEach((key, j) => {
        const x = 260 + Math.floor(j / 4) * 310,
          top = y + headerHeight + 10 + (j % 4) * 38;
        layer(row, 'label-' + key, key, x, top, 104, 30, { align: 'right', color: '#929aa4' });
        if (key === '命名空间') place('cell-' + i + '-1', x + 120, top, 186, 30);
        else
          layer(row, 'value-' + key, data[key]!, x + 120, top, 186, 30, {
            dataKey: key,
            color: '#30353b',
            fontWeight: 500,
          });
      });
      const mid = row.x + Math.round((divider * row.width) / source.width);
      layer(row, 'divider', '', mid, y + 64, 1, 116, { kind: 'panel', fill: '#dfe5ed' });
      ['实例数', '资源状态', '同步状态'].forEach((key, j) => {
        const x = mid + 24 + j * 146;
        layer(row, 'status-' + key, data[key]!, x, y + 86, 144, 38, {
          dataKey: key,
          fontSize: 19,
          fontWeight: 600,
          color: '#26374b',
        });
        layer(row, 'caption-' + key, key, x, y + 128, 144, 26);
      });
    }
  } else layoutScene(screen, template);
  screen.scene = { board: template.board, terms: selected.terms };
  return screen;
}
