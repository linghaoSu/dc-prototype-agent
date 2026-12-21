import { useEffect, useRef, useState } from 'react';
import type {
  FigAnchor,
  FigElement,
  FigLink,
  FigMutation,
  FigPrototype,
  FigScreen,
} from '@open-design/contracts';
import { Link2, Unlink, X } from 'lucide-react';
import type { FigPane } from './useWorkbenchFig';

export function sameAnchor(a: FigAnchor, b: FigAnchor) {
  return (
    a.section === b.section && a.block?.id === b.block?.id && a.block?.granularity === b.block?.granularity
  );
}

function label(anchor: FigAnchor) {
  return anchor.section + (anchor.block ? ' · #' + anchor.block.id.split('::').at(-1)?.toUpperCase() : '');
}
export function figNode(screen: FigScreen | undefined, id: string) {
  for (const root of screen?.elements ?? []) {
    if (root.id === id) return root;
    const field = root.nativePreview?.fields?.find((f) => f.id === id);
    if (field) return field;
  }
}

// Coordinates of a slot are measured relative to its original Sketch instance.
// The current playback can move entire instances when a section collapses.
export function nodeAt(root: FigElement, x: number, y: number, visible: (field: FigElement) => boolean) {
  const slots = root.nativePreview?.fields ?? [];
  return (
    slots
      .filter(
        (f) =>
          f.width > 0 &&
          f.height > 0 &&
          x >= f.x &&
          y >= f.y &&
          x < f.x + f.width &&
          y < f.y + f.height &&
          visible(f),
      )
      .sort((a, b) => a.width * a.height - b.width * b.height)[0] ?? root
  );
}

export function FigNodeHighlight({
  scale,
  selected,
  field,
  offset,
}: {
  scale: number;
  selected: boolean;
  field?: FigElement;
  offset: number;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const item = ref.current;
    const stage = item?.closest('main');
    if (!selected || !item || !stage) return;
    const box = item.getBoundingClientRect(),
      boundary = stage.getBoundingClientRect();
    const dy = box.top - boundary.top,
      dx = box.left - boundary.left;
    if (dy < 16 || dy + box.height > stage.clientHeight - 56)
      stage.scrollTop += dy - Math.max(20, (stage.clientHeight - box.height) / 2);
    if (dx < 0 || dx + box.width > stage.clientWidth)
      stage.scrollLeft += dx - Math.max(8, (stage.clientWidth - box.width) / 2);
  }, [selected, field, scale, offset]);
  return (
    <span
      ref={ref}
      data-fig-highlight={selected ? 'selected' : 'hover'}
      aria-hidden
      style={{
        left: field?.x ?? 0,
        top: field?.y ?? 0,
        width: field?.width ?? '100%',
        height: field?.height ?? '100%',
        outlineWidth: Math.min(6, 2 / scale),
      }}
    />
  );
}

export function FigAssociations({
  doc,
  pane,
  screen,
  node,
  inspecting,
  busy,
  change,
  close,
  navigate,
}: {
  doc: FigPrototype;
  pane: FigPane;
  screen: FigScreen;
  node?: FigElement;
  inspecting: boolean;
  busy: boolean;
  change: (mutation: FigMutation) => void;
  close: () => void;
  navigate: (target: FigLink) => void;
}) {
  const [list, expand] = useState<'nodes' | 'blocks'>();
  const anchor = pane.anchor;
  const { links = [], unresolved = [] } = doc.requirement ?? {};
  const related = anchor ? links.filter((l) => sameAnchor(l, anchor)) : [];
  const matches = node ? links.filter((l) => l.screen === screen.id && l.node === node.id) : [];
  const connected = !!node && related.some((l) => l.node === node.id && l.screen === screen.id);
  const zh = pane.zh;
  const select = (link: FigLink) => {
    navigate(link);
    pane.onAnchor(link);
    expand(undefined);
  };
  const empty = inspecting
    ? zh
      ? '点选画板中的组件'
      : 'Pick a component'
    : zh
      ? '未关联节点'
      : 'No linked node';
  const labelFor = (link: FigLink) =>
    figNode(
      [...doc.screens, ...(doc.states ?? [])].find((s) => s.id === link.screen),
      link.node,
    )?.name ?? link.node;
  return (
    <div className="fs-bind" aria-label={zh ? '需求与节点关联' : 'Document links'}>
      <div className="fs-bind-row">
        <span title={node?.name}>{node?.name ?? empty}</span>
        {anchor && (
          <button
            type="button"
            aria-expanded={list === 'nodes'}
            title={label(anchor)}
            onClick={() => expand(list === 'nodes' ? undefined : 'nodes')}
          >
            {label(anchor)} ({related.length})
          </button>
        )}
        {matches.length > 0 && (
          <button
            type="button"
            aria-expanded={list === 'blocks'}
            onClick={() =>
              matches.length === 1 ? select(matches[0]!) : expand(list === 'blocks' ? undefined : 'blocks')
            }
          >
            {zh ? '查看关联' : 'Show links'} ({matches.length})
          </button>
        )}
        {!pane.readonly && node && anchor && !pane.stale && (
          <button
            disabled={busy}
            type="button"
            className={connected ? '' : 'on'}
            onClick={() =>
              change({
                action: 'link',
                expected: doc.revision,
                link: { section: anchor.section, block: anchor.block, screen: screen.id, node: node.id },
                remove: connected,
              })
            }
          >
            {connected ? <Unlink size={13} /> : <Link2 size={13} />}
            {connected ? (zh ? '解除关联' : 'Unlink') : zh ? '关联到此处' : 'Link here'}
          </button>
        )}
        {inspecting && node && !anchor && !matches.length && (
          <span>{zh ? '请在左侧选择区块' : 'Select a block on the left'}</span>
        )}
        {pane.stale && <span>{zh ? '请先对齐需求版本' : 'Check source version'}</span>}
        <button type="button" aria-label={zh ? '关闭节点定位' : 'Close inspector'} onClick={close}>
          <X size={14} />
        </button>
      </div>
      {list && (
        <div className="fs-bind-options">
          {(list === 'nodes' ? related : matches).map((l, index) => (
            <button type="button" key={index} onClick={() => select(l)}>
              {l.origin === 'manual' ? (zh ? '手动' : 'Manual') : zh ? '匹配' : 'Match'} ·{' '}
              {list === 'nodes' ? labelFor(l) : label(l)}
            </button>
          ))}
          {list === 'nodes' && !related.length && (
            <span>{zh ? '请点选画板节点并关联' : 'Pick a node to link'}</span>
          )}
        </div>
      )}
      {!!unresolved.length && (
        <small>
          {zh ? '待核对' : 'Unresolved'} · {unresolved.map((l) => label(l)).join(' / ')}
        </small>
      )}
    </div>
  );
}
