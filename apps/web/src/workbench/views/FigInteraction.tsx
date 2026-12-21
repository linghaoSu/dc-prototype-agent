import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { FigElement, FigScreen } from '@open-design/contracts';
import { NativeSymbolPreview } from './NativeSymbolPreview';
import type { Row } from './FigTasks';
import { serviceYaml } from './FigServices';
import { syncView } from './FigSync';

type Props = {
  frame: FigScreen;
  record: Row;
  name: string;
  changed: boolean;
  previous?: Row | undefined;
  yamlText?: string | undefined;
  confirmation: string;
  setConfirmation: (value: string) => void;
  cancel: () => void;
  confirm: (option: number) => void;
};

const emptyPage = { data: [], total: 0, currentPage: 1, pageSize: 1, pageCount: 1 };
const part = (e: FigElement) => String(e.hints?.section);
const slot = (e: FigElement) => String(e.hints?.slot);

function variants(frame: FigScreen, choice: number) {
  const retry = frame.elements.find((e) => part(e) === 'RetryDialog')?.nativePreview?.svg;
  const states: Record<string, { svg: string; from: string }> = {};
  if (retry)
    for (const i of [0, 1, 2])
      for (const key of ['surface', 'radio']) {
        states['retry-' + i + '-' + key] = {
          svg: retry,
          from: 'retry-' + (i === choice ? 0 : 1) + '-' + key,
        };
      }
  return states;
}

// Only the data in Sketch's raster editor sample is replaced. Its container,
// two headings, margins and available scroll height come from FIG instances.
function YamlDiff({
  frame,
  current,
  target,
  inline,
  offset,
}: {
  frame: FigScreen;
  current: string;
  target: string;
  inline: boolean;
  offset: number;
}) {
  const get = (key: string) => frame.elements.find((e) => part(e) === key);
  const body = get('SyncRegion'),
    left = get('SyncCurrent'),
    right = get('SyncDesired');
  if (!body || !left || !right) return null;
  const gutter = left.x - body.x;
  const top = Math.max(left.y + left.height, right.y + right.height) + gutter + offset;
  const end = body.x + body.width - gutter;
  const height = body.y + body.height + offset - top - gutter;
  if (inline) {
    const before = current.split('\n'),
      after = target.split('\n');
    const lines = Array.from({ length: Math.max(before.length, after.length) }, (_, i) => {
      if (before[i] === after[i]) return ['  ' + before[i]];
      return [
        ...(before[i] === undefined ? [] : ['- ' + before[i]]),
        ...(after[i] === undefined ? [] : ['+ ' + after[i]]),
      ];
    }).flat();
    return (
      <pre aria-label="YAML 变更" style={{ left: left.x, top, height, width: end - left.x }}>
        {lines.join('\n')}
      </pre>
    );
  }
  return (
    <>
      <pre aria-label="当前 YAML" style={{ left: left.x, top, height, width: right.x - left.x - gutter }}>
        {current}
      </pre>
      <pre aria-label="目标 YAML" style={{ left: right.x, top, height, width: end - right.x }}>
        {target}
      </pre>
    </>
  );
}

// The native dialog owns focus and Escape. Its content is exactly the
// state frame in the same FIG, including the backdrop, buttons and text.
export function FigInteraction({
  frame,
  record,
  name,
  changed,
  previous,
  yamlText,
  confirmation,
  setConfirmation,
  cancel,
  confirm,
}: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const [size, setSize] = useState({ width: frame.width, height: frame.height });
  const [choice, setChoice] = useState(changed ? 1 : 0);
  const [inline, setInline] = useState(false);
  const [search, setSearch] = useState('');
  const [resource, setResource] = useState<number>();
  const [seen, view] = useState<number[]>([]);
  const [expanded, toggle] = useState(true);
  const kind = frame.scene?.state;
  const viewData = useMemo(() => syncView(frame, name, search, resource), [frame, name, search, resource]);
  const { options, selected, active, visible, resolve: resourceName, headers, hidden, offsets } = viewData;
  const isTemplate = !!record.模板名称 && !record.服务名称;
  const variant = useMemo(() => {
    const states = variants(frame, choice);
    if (!expanded) {
      const closed = frame.elements.find((e) => part(e).startsWith('SyncCollapsed'))?.nativePreview;
      if (closed) states['resource-arrow'] = { svg: closed.svg, from: 'resource-arrow' };
    }
    return states;
  }, [frame, choice, expanded]);
  const prepareList = useMemo(
    () => (root: DocumentFragment) => viewData.prepareList(root, inline),
    [viewData, inline],
  );
  const prepareChoices = (root: DocumentFragment) => {
    for (const el of root.querySelectorAll('[data-loom-slot="retry-0"],[data-loom-slot="retry-2"]')) {
      el.setAttribute('opacity', '0.45');
    }
  };
  const offset = offsets.get(frame.elements.find((e) => part(e) === 'SyncRegion')?.id ?? '') ?? 0;
  const viewed = new Set(
    [...seen, viewData.original?.hints?.resource, active].filter((n) => typeof n === 'number'),
  );
  const scale = Math.min(1, size.width / frame.width, size.height / frame.height);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    const observe = new ResizeObserver(() =>
      setSize({ width: dialog.clientWidth, height: dialog.clientHeight }),
    );
    dialog.showModal();
    observe.observe(dialog);
    return () => {
      observe.disconnect();
      dialog.close();
    };
  }, []);
  function pick(id: number) {
    setResource(id);
    toggle(true);
    view((current) => (current.includes(id) ? current : [...current, id]));
  }
  function play(f: FigElement) {
    const action = slot(f);
    if (f.hints?.closeYaml || action === 'cancel' || action === 'cancel-icon') cancel();
    else if (action === 'confirm') confirm(choice);
    else if (typeof f.hints?.option === 'number') setChoice(f.hints.option);
    else if (action === 'split' || action === 'inline') setInline(action === 'inline');
    else if (typeof f.hints?.resource === 'number') pick(f.hints.resource);
    else if (action === 'expand') {
      const section = frame.elements.find((e) => e.id === f.parent);
      if (section && part(section) === 'SyncOpen') toggle((v) => !v);
      else {
        const candidate = headers.get(f.parent ?? '');
        if (candidate) pick(Number(candidate.hints?.resource));
      }
    }
  }
  function value(f: FigElement) {
    if (f.hints?.yamlPreview && yamlText !== undefined) return yamlText;
    if (f.kind === 'input') return kind === 'delete' ? confirmation : search;
    if (/^resource-\d+-name$/.test(slot(f))) return resourceName(f.text);
    switch (slot(f)) {
      case 'resource-continuation':
        return resourceName(f.text);
      case 'dialog-heading':
        if (kind === 'delete') return record.任务名称 ? f.text : isTemplate ? '删除模板' : '删除服务';
        if (kind === 'pause') return f.text + '（' + name + '）';
        return f.text.replace(/([：:])[^）)]*([）)])/, (_, left, right) => left + name + right);
      case 'delete-warning':
        return record.任务名称
          ? f.text
          : isTemplate
            ? '删除后该模板将无法恢复，请谨慎操作。'
            : '删除后该模型服务将无法恢复，请谨慎操作。';
      case 'delete-label':
        return '请输入 ' + name + ' 执行删除操作';
      case 'retry-instruction':
        return changed ? '服务版本已更新，必须全部重试' : f.text;
      case 'viewed':
        return visible.length ? '已查看 ' + viewed.size + '/' + options.length : '无匹配资源';
      case 'sync-instruction':
        return inline
          ? '− 表示当前 YAML 中移除的行，+ 表示目标 YAML 中新增的行。'
          : f.text.replace(/(恢复服务\s+)[^，]+/, (_, prefix) => prefix + name);
      case 'current-heading':
        return inline ? 'YAML 变更' : f.text;
      case 'resource-heading':
        return viewData.heading(f);
      default:
        return f.text;
    }
  }
  const yaml =
    kind === 'sync' && selected
      ? serviceYaml(record, previous, {
          name: resourceName(String(selected.hints?.resourceName)),
          kind: String(selected.hints?.resourceType),
        })
      : undefined;
  const label = frame.name.replace(/^交互 · /, '');
  return (
    <dialog
      ref={ref}
      className="fs-state"
      aria-label={label}
      onCancel={cancel}
      onClick={(e) => {
        if (e.target === e.currentTarget) cancel();
      }}
    >
      <div
        className="fs-state-frame"
        style={{
          width: frame.width,
          height: frame.height,
          transform: 'translate(-50%, -50%) scale(' + scale + ')',
        }}
        data-state={kind}
      >
        {frame.elements.map((e) => {
          if (hidden.has(e.id)) return null;
          const section = part(e);
          const backdrop = section.endsWith('Backdrop');
          if (!expanded && ['SyncCurrent', 'SyncDesired', 'SyncRegion'].includes(section)) return null;
          if (inline && section === 'SyncDesired') return null;
          return (
            <div
              key={e.id}
              data-layer={e.id}
              style={{
                position: 'absolute',
                left: e.x,
                top: e.y + (offsets.get(e.id) ?? 0),
                width: e.width,
                height: e.height,
                ...(backdrop
                  ? {
                      transform:
                        'scale(' +
                        size.width / (frame.width * scale) +
                        ',' +
                        size.height / (frame.height * scale) +
                        ')',
                      cursor: 'default',
                    }
                  : {}),
              }}
              onClick={backdrop ? cancel : undefined}
            >
              <NativeSymbolPreview
                element={viewData.project(e)}
                playback={{
                  insideDialog: true,
                  label: viewData.aria,
                  prepare:
                    section === 'SyncResources'
                      ? prepareList
                      : changed && kind === 'retry'
                        ? prepareChoices
                        : undefined,
                  states: variant,
                  value,
                  play,
                  options: () => [],
                  page: emptyPage,
                  locked: (f) =>
                    (slot(f) === 'confirm' && kind === 'delete' && (!name || confirmation !== name)) ||
                    (changed && typeof f.hints?.option === 'number' && f.hints.option !== 1),
                  visible: (f) => !hidden.has(slot(f)),
                  pressed: (f) =>
                    slot(f) === 'expand'
                      ? section === 'SyncOpen' && expanded
                      : typeof f.hints?.resource === 'number'
                        ? active === f.hints.resource
                        : typeof f.hints?.option === 'number'
                          ? choice === f.hints.option
                          : slot(f) === 'inline'
                            ? inline
                            : slot(f) === 'split'
                              ? !inline
                              : undefined,
                  change: (_f, v) => (kind === 'delete' ? setConfirmation(v) : setSearch(v)),
                }}
              />
            </div>
          );
        })}
        {expanded && yaml && <YamlDiff frame={frame} inline={inline} offset={offset} {...yaml} />}
      </div>
    </dialog>
  );
}
