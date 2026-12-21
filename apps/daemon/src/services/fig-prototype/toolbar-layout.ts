import type { SceneGraph, SceneNode } from '@open-pencil/scene-graph';
import type { FigElement, FigSample, FigToolbarLayout } from '@open-design/contracts';

// DaoToolbar's filter slot scopes these widths to its DaoSelect widgets.
// They do not apply to form controls or the pagination page size selector.
export function toolbarMetrics(compact: boolean): FigToolbarLayout {
  return {
    compact,
    selectWidth: compact ? 140 : 160,
    labelGap: compact ? 6 : 8,
    gap: compact ? 10 : 12,
    searchMin: 200,
    searchMax: 450,
  };
}

export function fitToolbar(
  toolbar: NonNullable<FigSample['toolbar']>,
  filters: string[],
  search: boolean,
  primaryLabel?: string,
) {
  const { width, actions, labelGap, selectWidth, gap, searchMin, searchMax } = toolbar;
  // The accepted labels are one-line, 13 px Han slots. A full em is also
  // a conservative reservation for an ASCII character in a mixed label.
  const labels = filters.map((label) => [...label].length * 13);
  const controls = labels.reduce((n, text) => n + text + labelGap + selectWidth + gap, 0);
  // Both .dao-toolbar__search and __actions use flex: 1. Padding and
  // fixed content, including the label, are outside that pair of flex items.
  const button = toolbar.primary;
  const primary = button ? button.width + gap : 0;
  // Keep the original insets and the original minimum. Long labels grow
  // towards the left without moving the right edge or shrinking selects.
  const primaryWidth =
    primaryLabel && button
      ? Math.max(button.width, Math.ceil(button.padding + [...primaryLabel].length * button.fontSize))
      : 0;
  const fixed = primaryWidth ? primaryWidth + gap : 0;
  const free = width - 2 * 12 - controls - fixed - (search ? gap : 0);
  const room = free - Math.max(0, actions - primary);
  const missing = Math.max(0, (search ? searchMin : 0) - room);
  const searchWidth =
    !search || missing ? 0 : Math.min(room, searchMax, Math.max(searchMin, Math.floor(free / 2)));
  return { labels, searchWidth, primaryWidth, missing };
}

type Change = (n: SceneNode, patch: Partial<SceneNode>) => void;

// Only the width of an actual DaoToolbar filter is constrained by the theme.
// A Sketch master can be 170px wide even where a placed instance is 160px.
// Apply this once at creation. Reading a FIG must never redo a designer's edit.
export function sizeToolbarFilters(
  graph: SceneGraph,
  toolbar: SceneNode,
  change: Change,
  hints?: NonNullable<FigElement['hints']>,
) {
  const children = (node: SceneNode) => graph.getChildren(node.id).filter((c) => c.visible && c.opacity > 0);
  const need = (node: SceneNode | undefined, part: string) => {
    if (!node) throw Error('缺少工具栏原始图层 · ' + part);
    return node;
  };
  const onlyText = (node: SceneNode) =>
    need(
      children(node).find((c) => c.type === 'TEXT'),
      '文字',
    );
  if (!toolbar.name.startsWith('Toolbar /') || ![42, 54].includes(toolbar.height))
    throw Error('未核验的筛选工具栏');
  const rules = toolbarMetrics(toolbar.height === 42);
  const stack = need(
    children(toolbar).find((n) => children(n).some((c) => /^label-select(-\d+)?$/.test(c.name))),
    '筛选组',
  );
  const controls = children(stack);
  const filters = controls.filter((c) => /^label-select(-\d+)?$/.test(c.name)).sort((a, b) => a.x - b.x);
  const action = need(
    children(toolbar).find((n) => n !== stack && n.x > stack.x && n.x + n.width <= toolbar.width),
    '右侧操作区',
  );
  function resize(widget: SceneNode, width: number) {
    const dx = width - widget.width;
    if (!dx) return;
    const layers = children(widget);
    const bg = need(
      layers.find((n) => n.x === 0 && n.width === widget.width && n.name.includes('/ Bg /')),
      '控件背景',
    );
    const surface = need(
      children(bg).find((n) => n.x === 0 && n.width === widget.width),
      '背景填充',
    );
    const text = onlyText(widget);
    if (!Number.isFinite(width) || text.width + dx <= 0) throw Error('工具栏控件可用宽度不足');
    change(surface, { width });
    change(bg, { width });
    change(text, { width: text.width + dx });
    if (widget.name.startsWith('Input /')) {
      // In the compact variant the 14px arrow is inset by 6px.
      const arrow = need(
        layers.find((n) => n.name.startsWith('Icon /') && n.name.includes('arrow')),
        '下拉箭头',
      );
      change(arrow, { x: arrow.x + dx });
    }
    change(widget, { width });
  }
  if (hints?.create) {
    const button = need(
      children(action).find((n) => n.name.startsWith('Button / 01_Big')),
      '主操作',
    );
    const label = onlyText(button);
    const width = Number(hints.primaryWidth);
    const delta = width - button.width;
    if (
      !Number.isFinite(width) ||
      delta < 0 ||
      label.width + delta < [...String(hints.create)].length * label.fontSize
    )
      throw Error('工具栏主操作缺少足够的单行文字空间');
    if (delta) {
      resize(button, width);
      change(action, { x: action.x - delta, width: action.width + delta });
    }
    change(label, { text: String(hints.create) });
  }
  let cursor = 0;
  for (const [i, group] of filters.entries()) {
    const caption = hints?.['filterLabel' + i];
    if (hints && !caption) {
      change(group, { visible: false });
      continue;
    }
    const title = onlyText(group);
    const textWidth = hints ? Number(hints['filterTextWidth' + i]) : title.width;
    if (!Number.isFinite(textWidth) || textWidth <= 0) throw Error('缺少筛选标签宽度');
    const left = textWidth + rules.labelGap;
    const input = need(
      children(group).find((n) => n.name.startsWith('Input /') && /_@?select$/i.test(n.name)),
      '筛选下拉',
    );
    resize(input, rules.selectWidth);
    if (hints) {
      change(title, { text: String(caption), width: textWidth });
      change(onlyText(input), { text: '全部' });
    }
    if (input.x !== left) change(input, { x: left });
    const width = left + rules.selectWidth;
    if (group.x !== cursor || group.width !== width) change(group, { x: cursor, width });
    cursor += width + rules.gap;
  }
  const search = need(
    controls.find((c) => c.name.startsWith('Search /')),
    '搜索框',
  );
  if (!hints || hints.search) {
    const room = action.x - stack.x - cursor - rules.gap;
    const width = Math.min(
      room,
      rules.searchMax,
      Math.max(rules.searchMin, Number(hints?.searchWidth ?? search.width)),
    );
    if (!Number.isFinite(width) || width < rules.searchMin)
      throw Error('工具栏宽度不足，请减少常驻筛选或改用条件搜索');
    resize(search, width);
    if (search.x !== cursor) change(search, { x: cursor });
    if (hints) change(onlyText(search), { text: '输入' + hints.search + '搜索' });
    cursor += width;
  } else {
    change(search, { visible: false });
    cursor = Math.max(0, cursor - rules.gap);
  }
  if (stack.x + cursor + rules.gap > action.x) throw Error('工具栏筛选项与操作区重叠');
  if (cursor === 0) change(stack, { visible: false });
  else if (stack.width !== cursor) change(stack, { width: cursor });
}
