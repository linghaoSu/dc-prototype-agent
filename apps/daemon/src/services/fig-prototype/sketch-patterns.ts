// Find visible occurrences on an artboard. Component families describe a
// candidate. The actual instance, dimensions and parent determine its role.
import { visiblePlacements, type SketchLayer } from './sketch-source.js';

type Placed = ReturnType<typeof visiblePlacements>[number];
export type SketchSlot = Placed & {
  name: string;
  width: number;
  height: number;
  master: SketchLayer | undefined;
};
const sameParent = (left: SketchSlot, right: SketchSlot) =>
  left.path.length === right.path.length && left.path.slice(0, -1).every((v, i) => v === right.path[i]);
const within = (container: SketchSlot, slot: SketchSlot) =>
  slot.path.length > container.path.length && container.path.every((v, i) => v === slot.path[i]);
const onTop = (a: SketchSlot, b: SketchSlot) =>
  a.y + a.height <= b.y + 1 && Math.abs(a.x - b.x) <= 1 && Math.abs(a.width - b.width) <= 1;
const adjacent = (a: SketchSlot, b: SketchSlot) => onTop(a, b) && Math.abs(a.y + a.height - b.y) < 1e-6;
const at = (s: SketchSlot, x: number, y: number) => Math.abs(s.x - x) < 1e-6 && Math.abs(s.y - y) < 1e-6;
const real = (item: SketchSlot) => !!item.master;
export function sketchMasters(page: SketchLayer) {
  const entries = new Map<string, SketchLayer>();
  const walk = (node: SketchLayer) => {
    if (node._class === 'symbolMaster' && node.symbolID) {
      if (entries.has(node.symbolID)) throw Error('原始 Sketch 含重复的 Symbol 标识');
      entries.set(node.symbolID, node);
    }
    for (const child of node.layers ?? []) walk(child);
  };
  walk(page);
  return entries;
}
// A backup of a design is ineligible. A database backup/restore flow
// is a business task and may itself have a separately marked draft copy.
export function isReferenceBoard(layer: SketchLayer) {
  const title = layer.name.replace(/备份数据|备份管理|创建备份|备份恢复|备份策略/g, '');
  return layer.isVisible !== false && !/❌|废弃|弃用|作废|备份|过期|旧版|设计说明|交互说明/.test(title);
}

export function inspectBoard(board: SketchLayer, masters: Map<string, SketchLayer>) {
  const { width, height } = board.frame;
  const slots: SketchSlot[] = [];
  for (const place of visiblePlacements(board)) {
    const { x, y, layer } = place;
    const { width: w, height: h } = layer.frame;
    if (w <= 0 || h <= 0 || x + w <= 0 || x >= width || y + h <= 0 || y >= height) continue;
    const master = layer._class === 'symbolInstance' ? masters.get(layer.symbolID ?? '') : undefined;
    if (!master && layer._class !== 'group') continue;
    slots.push({ ...place, name: master?.name ?? layer.name, width: w, height: h, master });
  }
  const symbols = slots.filter(real);
  const groups = slots.filter((s) => !s.master);
  const family = (prefix: string) => symbols.filter((s) => s.name.startsWith(prefix));
  const below = (n: SketchSlot, parent: SketchSlot) =>
    n.path.length === parent.path.length + 1 && within(parent, n);
  const ordered = (a: SketchSlot, b: SketchSlot) => a.y - b.y;
  const gridHeaders = family('Table / Bg / 01_Header');
  const gridRows = family('Table / Bg /')
    .filter((n) => /\d+_Row/.test(n.name))
    .sort(ordered);
  const pagers = family('Table / 05_Pagination / 0');
  const tools = family('Toolbar /');
  const panels = family('Dialog /').filter((s) => /^Dialog \/ 0[1234]_/.test(s.name));

  const bar = family('Global / 01_NavBar').find((s) => at(s, 0, 0) && s.height === 50);
  const sidebar =
    family('Navigation /').find((s) => at(s, 0, 50) && s.width === 210) ??
    groups.find((s) => s.name === 'P-NAV-3rd' && at(s, 0, 50) && s.width === 210);
  const title = slots.find((s) => s.name.startsWith('PageTitle /') && at(s, 210, 50) && s.height === 60);
  const labels = family('Text field /');
  const footer = family('Footer / Step').find(
    (s) => s.height === 50 && Math.abs(s.x - 210) < 1e-6 && Math.abs(s.y + s.height - height) <= 1,
  );
  const tabs = family('Tab /');
  const active = tabs.find(
    (s) =>
      s.name.includes('selected') &&
      tabs.some((t) => sameParent(s, t) && t.name.includes('normal') && Math.abs(s.y - t.y) < 2),
  );
  const steps = groups.flatMap((group) => {
    const children = family('Steps / 01_Horizontal')
      .filter((n) => within(group, n))
      .sort((a, b) => a.x - b.x);
    const first = children[0];
    if (
      !first ||
      children.length < 2 ||
      !children.every(
        (n) =>
          sameParent(n, first) && Math.abs(n.y - first.y) <= 1 && n.path.length === group.path.length + 1,
      )
    )
      return [];
    // A partly off-board composition (e.g. an annotated tooltip example)
    // is not a precedent for the full stepper. Exclude overlapping states.
    if (children.some((slot, i) =>
      slot.x < 0 || slot.y < 0 || slot.x + slot.width > width || slot.y + slot.height > height ||
      (i > 0 && slot.x < children[i - 1]!.x + children[i - 1]!.width - 1e-6)
    )) return [];
    if (children.filter((s) => s.name.includes('Processing')).length !== 1) return [];
    const current = children.findIndex((s) => s.name.includes('Processing'));
    if (!children.every((s, i) => i === current || s.name.includes(i < current ? 'Completed' : 'Todo')))
      return [];
    // A centring group can wrap the rows inside a full-width step panel.
    // Use that outer group so its background and padding survive promotion.
    const panel = groups.find((p) => p.name === 'Steps' && within(p, group));
    return [{ group: panel ?? group, children, current }];
  });
  const tables = groups.flatMap((group) => {
    if (group.width < 160 || group.height < 42) return [];
    const child = slots.filter((n) => within(group, n));
    const header = child.find((n) => n.name.startsWith('Table / Bg / 01_Header') && n.master);
    if (!header) return [];
    const rows = child
      .filter((n) => /^Table \/ Bg \/ \d+_Row/.test(n.name) && n.master && onTop(header, n))
      .sort((a, b) => a.y - b.y);
    if (!rows.length) return [];
    const toolbar = child.find((n) => n.name.startsWith('Toolbar /') && onTop(n, header));
    const pagination = child.find(
      (n) => /^Table \/ 05_Pagination \/ 0[12]_/.test(n.name) && n.master && onTop(rows.at(-1)!, n),
    );
    // Only the closest common container is reusable. The enclosing page or
    // overlay must not inherit a nested table's toolbar or pagination.
    if (
      child.some(
        (n) =>
          !n.master &&
          within(n, header) &&
          within(n, rows[0]!) &&
          (!toolbar || within(n, toolbar)) &&
          (!pagination || within(n, pagination)),
      )
    )
      return [];
    return [{ group, header, rows, toolbar, pagination }];
  });
  // Older artboards keep the header, rows, and pager directly on the
  // artboard. Require an unbroken vertical stack at the same width and
  // make sure no row can be borrowed from a neighbouring card or overlay.
  const stacks = gridHeaders
    .flatMap((header) => {
      const rows: SketchSlot[] = [];
      for (const n of gridRows) if (adjacent(rows.at(-1) ?? header, n)) rows.push(n);
      const last = rows.at(-1);
      if (!last) return [];
      const parent = groups.find((p) => below(header, p) && sameParent(header, last));
      const pagination = pagers.find((n) => adjacent(last, n) && (!parent || within(parent, n)));
      const toolbar = tools.find((n) => adjacent(n, header) && (!parent || within(parent, n)));
      return [{ header, rows, toolbar, pagination }];
    })
    .sort((a, b) => ordered(a.header, b.header));
  const modal = family('Dialog /').find((s) => /^Dialog \/ 0[123]_/.test(s.name));
  const drawer = family('Dialog / 04_Drawer')[0];
  const yaml = family('Yaml /')[0];
  const accordion = family('Accordions / 02_EditorStyle');
  const explanation = family('Accordions / 03_Explanation')[0];
  const tool = family('Toolbar /')[0];
  const cards = family('Card View /');
  const cardRows = groups.filter(
    (s) => s.name.startsWith('Card /') && s.width >= width / 2 && s.height >= 80,
  );
  const patterns: Record<string, SketchSlot[]> = {};
  function match(id: string, ...items: (SketchSlot | undefined)[]) {
    if (items.length && items.every(Boolean)) patterns[id] = items as SketchSlot[];
  }
  match('console', bar, sidebar, title);
  match('create', bar, sidebar, title?.name.includes('05_Create') ? title : undefined);
  if (!sidebar && !bar) match('login', family('Login / Input')[0], family('Login / 01_Button')[0]);
  if (active)
    match(
      'tabs',
      active,
      tabs.find((t) => sameParent(active, t) && t.name.includes('normal')),
    );
  if (active && sidebar && family('Card /').length)
    match('object-tabs', sidebar, title, active, family('Card /')[0]);
  const paged = stacks.find((t) => t.pagination && t.toolbar);
  if (paged) match('paged-table', paged.toolbar, paged.header, paged.rows[0], paged.pagination);
  const compact = tables.find((t) =>
    symbols.some((s) => within(t.group, s) && s.name.startsWith('Table / 02_Compact /')),
  );
  if (compact) match('compact-table', compact.group, compact.header, compact.rows[0]);
  const table = stacks.find((t) => t.toolbar);
  const subdivisions = tables
    .filter((t) => groups.some((g) => g === t.group && /^table/i.test(g.name)))
    .sort((a, b) => ordered(a.header, b.header));
  if (
    subdivisions.length >= 2 &&
    subdivisions
      .slice(1)
      .every((t, i) => sameParent(subdivisions[i]!.group, t.group) && onTop(subdivisions[i]!.group, t.group))
  )
    match('grouped-tables', ...subdivisions.map((t) => t.group));
  const charts = groups.find((g) => g.name === 'Charts' && tools.some((t) => within(g, t)));
  if (charts)
    match(
      'monitoring',
      explanation,
      charts,
      tools.find((t) => within(charts, t)),
    );
  if (tables.length >= 2 && family('Card /').length && title && !panels.length)
    match('summary-tables', title, family('Card /')[0], tables[0]!.group, tables[1]!.group);
  if (table && explanation && explanation.y + explanation.height <= table.header.y)
    match('help-table', explanation, table.toolbar, table.header);
  if (tool && cards.length >= 2) {
    const first = cards.find(
      (a) =>
        a.y >= tool.y + tool.height &&
        cards.some((b) => a !== b && sameParent(a, b) && a.y === b.y && a.x + a.width <= b.x),
    );
    if (first)
      match(
        'card-grid',
        tool,
        first,
        cards.find(
          (b) => first !== b && sameParent(first, b) && first.y === b.y && first.x + first.width <= b.x,
        ),
      );
  }
  if (tool && cardRows.length >= 2) {
    const first = cardRows.find(
      (a) => a.y >= tool.y + tool.height && cardRows.some((b) => a !== b && sameParent(a, b) && onTop(a, b)),
    );
    if (first)
      match(
        'card-list',
        tool,
        first,
        cardRows.find((b) => first !== b && sameParent(first, b) && onTop(first, b)),
      );
  }
  if (labels.length >= 2 && title?.name.includes('05_Create'))
    match('field-form', title, labels[0], labels[1]);
  if (height > 1600 && labels.length >= 3 && accordion.length >= 2)
    match('long-form', title, labels[0], accordion[0], accordion[1]);
  if (labels.length && active && family('CPU-Memory /').length)
    match('resource-form', labels[0], active, family('CPU-Memory /')[0]);
  if (steps.length) {
    const step = steps[0]!;
    match('step-group', step.group, ...step.children);
    if (footer && step.group.y + step.group.height < footer.y) match('step-page', title, step.group, footer);
    const box = groups.find((g) => /^(Dialog|Modal|Drawer)/i.test(g.name) && within(g, step.group));
    if (box) match('step-overlay', box, step.group);
    match('step-yaml', step.group, yaml, footer);
  }
  if (footer && !steps.length) match('form-footer', title, footer);
  if (modal)
    match(
      modal.name.includes('03_Delete')
        ? 'confirm-delete'
        : modal.name.includes('01_Alert')
          ? 'alert'
          : 'dialog',
      modal,
    );
  if (drawer) match('drawer', drawer);
  const overlay = modal ?? drawer;
  if (overlay && table) match('table-overlay', table.toolbar, table.header, overlay);
  if (overlay) {
    const code = slots.find(
      (n) =>
        /^Yaml \/ 0/.test(n.name) &&
        n.x >= overlay.x &&
        n.y >= overlay.y &&
        n.x + n.width <= overlay.x + overlay.width &&
        n.y + n.height <= overlay.y + overlay.height &&
        sameParent(n, overlay),
    );
    match('yaml-overlay', overlay, code);
  }
  return { slots, symbols, sidebar, bar, title, footer, steps, tables, stacks, patterns };
}
