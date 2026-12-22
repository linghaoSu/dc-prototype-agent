import { groupPages } from '@open-design/contracts';
import type { FigGroup, FigScreen, FigGroups } from '@open-design/contracts';
import type { FigProgram } from '@open-design/contracts';
import { executeProgram } from './agent-assembly.js';
import { fieldKey, type RecordPlan } from './record-plan.js';
import { buildRecordScreens } from './record-assembly.js';
import { sampleInventory } from './sample-inventory.js';
import type { SketchSource } from './sketch-source.js';

export function collectionPlan(group: FigGroup, title: string): RecordPlan {
  const pages = group.pages.filter((p) => !p.later);
  const list = pages.find((p) => p.role === 'list') ?? pages[0];
  if (!list) throw Error(group.name + ' · 本组没有本期列表，请将相关页面移到所属列表组，或调整页面类型');
  const create = pages.find((p) => p.role === 'create');
  const detail = pages.find((p) => p.role === 'detail');
  const columns = group.visible ?? group.columns;
  if (columns.length < 2 || !group.rows.length) throw Error(group.name + ' · 请确认至少两列和一条示例记录');
  const rows = group.rows.map((row) => columns.map((c) => row[group.columns.indexOf(c)]!));
  const fields = (group.inputs ?? columns).map((label, i) => ({
    key: fieldKey(columns.includes(label) ? columns.indexOf(label) : columns.length + i),
    label,
    required: label === columns[0],
    unique: label === columns[0],
  }));
  return {
    extensible: true,
    product: title,
    navigation: group.name,
    list: { name: list.name, body: list.purpose },
    columns,
    labels: columns,
    rows,
    fields,
    ...(group.workspace ? { workspace: group.workspace } : {}),
    ...(group.search ? { search: group.search } : {}),
    filters: group.filters ?? [],

    defaults: Object.fromEntries(rows[0]!.map((v, i) => [fieldKey(i), v])),
    empty: false,
    issues: [],
    ...(create ? { create: { name: create.name, body: create.purpose }, submit: '创建' } : {}),
    ...(detail ? { detail: { name: detail.name, body: detail.purpose } } : {}),
  };
}

function scopeScreens(screens: FigScreen[], group: FigGroup, revision: number, pending: string[]) {
  const prefix = group.id + '-';
  for (const screen of screens) {
    screen.id = prefix + screen.id;
    const flow = screen.scene!.records!;
    Object.assign(flow, {
      group: group.id,
      groupName: group.name,
      pageName: screen.name,
      groupRevision: revision,
      ...(pending.length ? { pendingPages: pending } : {}),
    });
    for (const e of screen.elements) {
      e.id = prefix + e.id;
      if (e.target) e.target = prefix + e.target;
      for (const link of e.links ?? []) if (link.target) link.target = prefix + link.target;
    }
  }
}

export async function assembleGroups(
  source: SketchSource,
  title: string,
  plan: FigGroups,
  ids: string[],
  mode: 'standard' | 'agent',
  program?: FigProgram,
) {
  const groups = plan.groups.filter((g) => ids.includes(g.id));
  const inventory = await sampleInventory(source);
  const screens: FigScreen[] = [];
  for (const group of groups) {
    if (mode === 'agent') {
      const direct = executeProgram(source, inventory, group, title, program);
      const missing = group.pages
        .filter((p) => !p.later && !direct.some((s) => s.name === p.name))
        .map((p) => p.name);
      scopeScreens(direct, group, plan.revision, missing);
      for (const s of direct) {
        s.scene!.records!.generationMode = mode;
        const ops = program?.pages.find((p) => p.name === s.name);
        if (ops) s.scene!.records!.directPage = ops;
      }
      screens.push(...direct);
      continue;
    }
    const form = collectionPlan(group, title);
    const specs = groupPages(group);
    const boards: FigScreen[] = [];
    const pending: string[] = [];
    for (const { page, view, id } of specs) {
      const { create, detail, ...base } = form;
      const fields = (page.fields ?? group.inputs ?? form.columns).map((label, i) => {
        const key = fieldKey(
          form.columns.includes(label) ? form.columns.indexOf(label) : form.columns.length + i,
        );
        return { label, key, required: label === form.columns[0], unique: label === form.columns[0] };
      });
      const primaryLabel = specs.find((o) => o.id === 'create')?.page.name;
      const request: RecordPlan =
        view === 'list'
          ? {
              ...base,
              ...(primaryLabel ? { primaryLabel } : {}),
              list: { name: page.name, body: page.purpose },
            }
          : view === 'create'
            ? { ...base, fields, create: { name: page.name, body: page.purpose }, submit: page.name }
            : { ...base, detail: { name: page.name, body: page.purpose } };
      try {
        const rendered = await buildRecordScreens(source, request, inventory);
        const screen = rendered.find((s) => s.id === view)!;
        screen.id = id;
        for (const el of screen.elements) el.id = id + el.id.slice(view.length);
        boards.push(screen);
      } catch (e) {
        if (view === 'list') throw e;
        pending.push(page.name + ' · ' + String(e));
      }
    }
    if (!boards.length) throw Error(pending.join('、') || '没有本期页面');
    const entry = boards.find((s) => s.id === 'list') ?? boards[0]!;
    const table = entry.elements.find((e) => e.hints?.recordRole === 'table');
    if (table) {
      const create = boards.find((s) => s.id === 'create');
      if (!create && table.hints) delete table.hints.create;
      table.links = boards
        .filter((s) => s !== entry)
        .map((s) => ({ label: s.id === 'detail' ? '详情' : s.name, target: s.id }));
    } else
      for (const board of boards)
        for (const el of board.elements)
          for (const link of el.links ?? []) if (link.target === 'list') link.target = entry.id;
    scopeScreens(boards, group, plan.revision, pending);
    for (const b of boards) b.scene!.records!.generationMode = mode;
    screens.push(...boards);
  }
  // Reserve real, navigable FIG destinations for groups that have not been built yet.
  const shell = screens.find((s) => s.scene?.records?.view === 'list');
  if (shell)
    for (const g of plan.groups) {
      if (ids.includes(g.id) || !g.pages.some((p) => !p.later)) continue;
      const stub = structuredClone(shell);
      stub.id = g.id + '-list';
      stub.name = g.name + ' · 待生成';
      const scene = stub.scene!;
      scene.records = {
        group: g.id,
        groupName: g.name,
        view: 'list',
        key: 'field0',
        placeholder: true,
        generationMode: mode,
      };
      delete scene.composition;
      const allowed = new Set(['bar', 'sidebar', 'heading']);
      scene.origin!.placements = scene.origin!.placements.filter((p) => allowed.has(p.role));
      stub.elements = stub.elements.filter((e) => allowed.has(String(e.hints?.recordRole)));
      for (const e of stub.elements) {
        e.id = stub.id + '/' + String(e.hints?.recordRole);
        if (e.hints?.recordRole === 'heading') e.text = e.name = stub.name;
      }
      screens.push(stub);
    }
  const lists = plan.groups.flatMap((g) => {
    const entries = screens.filter((s) => s.scene?.records?.group === g.id);
    return entries.find((s) => s.scene?.records?.view === 'list') ?? entries[0] ?? [];
  });
  for (const screen of screens) {
    const rail = screen.elements.find((n) => n.hints?.recordRole === 'sidebar');
    if (rail) {
      rail.links = lists.map((s) => ({ label: s.scene!.records!.groupName!, target: s.id }));
      rail.hints = {
        ...rail.hints,
        activeList:
          lists.find((s) => s.scene?.records?.group === screen.scene?.records?.group)?.id ?? screen.id,
      };
    }
    const table = screen.elements.find((n) => n.hints?.recordRole === 'table');
    if (!table) continue;
    const cols = JSON.parse(table.dataset!.headers!) as string[];
    for (const [i, col] of cols.entries()) {
      if (!i) continue;
      const relation = plan.groups
        .find((g) => g.id === screen.scene?.records?.group)
        ?.relations?.find((r) => r.column === col);
      const matches = lists.filter((s) => s !== screen && s.scene?.records?.groupName === relation?.group);
      const match = matches.length === 1 ? matches[0] : undefined;
      if (match) {
        const target =
          screens.find(
            (s) =>
              s.scene?.records?.group === match.scene?.records?.group && s.scene?.records?.view === 'detail',
          ) ?? match;
        table.links!.push({ label: '关联列' + i, target: target.id });
      }
    }
  }
  return screens;
}
