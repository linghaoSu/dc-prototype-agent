import type { FigGroup, FigScreen, FigGroups } from '@open-design/contracts';
import type { FigProgram } from '@open-design/contracts';
import { executeProgram } from './agent-assembly.js';
import { fieldKey, type RecordPlan } from './record-plan.js';
import { buildRecordScreens } from './record-assembly.js';
import { sampleInventory } from './sample-inventory.js';
import type { SketchSource } from './sketch-source.js';

export function collectionPlan(group: FigGroup, title: string): RecordPlan {
  const pages = group.pages.filter((p) => !p.later);
  const list = pages.find((p) => p.role === 'list');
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
      for (const s of direct) s.scene!.records!.generationMode = mode;
      screens.push(...direct);
      continue;
    }
    const form = collectionPlan(group, title);
    const selected = [form.list.name, form.create?.name, form.detail?.name];
    const pending = group.pages
      .filter((p) => !p.later && !selected.includes(p.name))
      .map(
        (p) =>
          p.name +
          ' · 需要独立的' +
          (({ dialog: '弹窗', steps: '分步表单', yaml: 'YAML', edit: '编辑表单' } as Record<string, string>)[
            p.role
          ] ?? '页面') +
          '样板',
      );
    let boards: FigScreen[];
    try {
      boards = await buildRecordScreens(source, form, inventory);
    } catch (error) {
      if (!form.detail && !form.create) throw error;
      const { create, detail, ...listOnly } = form;
      boards = await buildRecordScreens(source, listOnly, inventory);
      for (const page of [create, detail])
        if (page)
          pending.push(page.name + ' · ' + (error instanceof Error ? error.message : '原稿位置无法核验'));
    }
    scopeScreens(boards, group, plan.revision, pending);
    for (const b of boards) b.scene!.records!.generationMode = mode;
    screens.push(...boards);
  }
  const lists = screens.filter((s) => s.scene?.records?.view === 'list');
  for (const screen of screens) {
    const rail = screen.elements.find((n) => n.hints?.recordRole === 'sidebar');
    if (rail) {
      rail.links = lists.map((s) => ({ label: s.scene!.records!.groupName!, target: s.id }));
      rail.hints = { ...rail.hints, activeList: screen.scene!.records!.group + '-list' };
    }
    const table = screen.elements.find((n) => n.hints?.recordRole === 'table');
    if (!table) continue;
    const cols = JSON.parse(table.dataset!.headers!) as string[];
    for (const [i, col] of cols.entries()) {
      if (!i) continue;
      const relation = groups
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
