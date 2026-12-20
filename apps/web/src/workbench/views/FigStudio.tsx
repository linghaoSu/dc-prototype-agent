import { useProjectWorkspaceScope, projectWorkspaceContext } from '../../collab/useProjectWorkspaceScope';
import { WorkbenchDropdown } from '../components/WorkbenchDropdown';
import { useWorkspaceContext } from '../../collab/useWorkspaceContext';
import { workspaceIdentityCacheKey, workspaceProjectHeaders } from '../../collab/workspace-identity';
import { useEffect, useRef, useState } from 'react';
import {
  DESIGN_LOOM_PRODUCT,
  type FigElement,
  type FigChange,
  type FigMutation,
  type FigResponse,
  type WorkbenchPinDto,
} from '@open-design/contracts';
import { createWorkbenchPin, loadWorkbenchPins, patchWorkbenchPin } from '../../providers/workbench-pins';
import { ArrowLeft, ChevronDown, Play, Layers, MessageSquare, Undo2, Redo2, MoreHorizontal } from 'lucide-react';
import './fig-studio.css';

type Edits = Record<string, FigChange>;
type Props = { project: string; req: string; review: string | null };
function spec(e: FigElement) {
  return {
    package: '@dao-style/core',
    component: e.component,
    props: e.props,
    variant: e.variant,
    slots: e.kind === 'button' ? { default: e.text } : undefined,
    attrs: e.kind === 'input' ? { placeholder: e.text } : undefined,
    binding:
      e.kind === 'input'
        ? 'v-bind="inputAttrs"'
        : e.kind === 'button'
          ? '<span @click="dispatch"><dao-button v-bind="props">{{ label }}</dao-button></span>'
          : 'dao-option',
    options: e.options,
    events: e.action
      ? { [e.action === 'filter' ? 'input' : 'click']: { action: e.action, target: e.target } }
      : {},
    style: {
      width: e.width,
      height: e.height,
      color: e.color,
      background: e.fill,
      fontSize: e.fontSize,
      fontWeight: e.fontWeight,
      borderRadius: e.radius,
    },
  };
}
function download(href: string, name: string) {
  const a = document.createElement('a');
  a.href = href;
  a.download = name;
  a.click();
}
const fields = { x: 'X', y: 'Y', width: 'W', height: 'H', radius: '圆角', fontSize: '字号', fontWeight: '字重' };
function LayerPanel({
  node,
  change,
  nodes,
}: {
  node: FigElement;
  change: (changes: FigChange[]) => void;
  nodes: FigElement[];
}) {
  const update = (attributes: FigChange['attributes']) => change([{ id: node.id, attributes }]);
  const styles = (e: FigElement) => ({
    fill: e.fill,
    color: e.color,
    radius: e.radius,
    fontSize: e.fontSize,
    fontWeight: e.fontWeight,
  });
  const variants = nodes.filter(
    (e, i) =>
      e.variant &&
      e.component === node.component &&
      nodes.findIndex((n) => n.variant === e.variant && n.component === e.component) === i,
  );
  return (
    <>
      <strong>{node.variant || node.component || node.name}</strong>
      {node.kind !== 'panel' && (
        <label>
          文本
          <input value={node.text} maxLength={256} onChange={(e) => update({ text: e.target.value })} />
        </label>
      )}
      <h4>布局与外观</h4>
      <section>
        {(Object.keys(fields) as (keyof typeof fields)[]).map((k) =>
          node.kind === 'panel' && k.startsWith('font') ? null : (
            <label key={k}>
              {fields[k]}
              <input type="number" value={node[k]} onChange={(e) => update({ [k]: Number(e.target.value) })} />
            </label>
          ),
        )}
      </section>
      {(['fill', 'color'] as const).map((k) =>
        node[k] === 'transparent' || (node.kind === 'panel' && k === 'color') ? null : (
          <label key={k}>
            {k === 'color' ? '文字颜色' : '填充'}{' '}
            <input type="color" value={node[k]} onChange={(e) => update({ [k]: e.target.value })} />
            {node[k]}
          </label>
        ),
      )}
      {node.component && (
        <details>
          <summary>
            <MoreHorizontal size={15} /> 组件操作
          </summary>
          <button
            onClick={() => {
              const variant = prompt('新组件名称')?.trim();
              if (variant) change([{ id: node.id, attributes: styles(node), variant }]);
            }}
          >
            派生新组件
          </button>
          {variants.map((v) => (
            <button
              key={v.variant}
              onClick={() => change([{ id: node.id, attributes: styles(v), variant: v.variant }])}
            >
              应用 {v.variant}
            </button>
          ))}
          {node.variant && (
            <>
              <button
                onClick={() =>
                  change(
                    nodes
                      .filter((n) => n.component === node.component && n.variant === node.variant)
                      .map((n) => ({ id: n.id, attributes: styles(node) })),
                  )
                }
              >
                同步样式到关联实例
              </button>
              <button onClick={() => change([{ id: node.id, attributes: {}, variant: '' }])}>解除关联</button>
            </>
          )}
        </details>
      )}
    </>
  );
}

export default function FigStudio(props: Props) {
  const workspace = useWorkspaceContext();
  const scope = useProjectWorkspaceScope(props.project);
  if (workspace.identityChangePending || (workspace.loading && !workspace.context) || (scope.loading && !scope.scope)) return null;
  const context = projectWorkspaceContext(scope.scope) ?? workspace.context;
  const headers = context ? workspaceProjectHeaders(context) : {};
  return <Studio key={workspaceIdentityCacheKey(context)} {...props} headers={headers} />;
}

function Studio({ project, req, review, headers }: Props & { headers: HeadersInit }) {
  const url = '/api/projects/' + encodeURIComponent(project) + '/requirements/' + encodeURIComponent(req) + '/fig';
  const [data, setData] = useState<FigResponse>(),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const doc = data?.document;
  const [mode, setMode] = useState<'预览' | '设计' | '交付'>('预览'),
    [tree, setTree] = useState(false),
    [comments, setComments] = useState(false);
  const [page, setPage] = useState(''),
    [selected, select] = useState(''),
    [zoom, setZoom] = useState(0),
    [fit, setFit] = useState(1);
  const [stack, setStack] = useState<Edits[]>([{}]),
    [index, seek] = useState(0);
  const edits = stack[index]!,
    dirty = index > 0;
  const screens = (doc?.screens ?? []).map((s) => ({
    ...s,
    elements: s.elements.map((e) => ({
      ...e,
      ...edits[e.id]?.attributes,
      variant: edits[e.id]?.variant ?? e.variant,
    })),
  }));
  const screen = screens.find((s) => s.id === page) ?? screens[0],
    nodes = screens.flatMap((s) => s.elements);
  const node = screen?.elements.find((e) => e.id === selected);
  const [values, setValues] = useState<Record<string, string>>({}),
    [notice, message] = useState('');
  const [pins, setPins] = useState<WorkbenchPinDto[]>([]),
    [anchor, pin] = useState<{ xPct: number; yPct: number; layerId: string; layerLabel: string }>(),
    [body, write] = useState('');
  const screenId = 'fig/' + doc?.revision + '/' + screen?.id;
  const stage = useRef<HTMLDivElement>(null);
  const scale = zoom || fit;
  const fail = (e: unknown) => setError(String(e));
  async function request(body?: FigMutation) {
    setBusy(true);
    setError('');
    try {
      const res = await fetch(
        url + (review !== null ? '?revision=' + encodeURIComponent(review) : ''),
        body
          ? {
              method: 'POST',
              headers: { ...headers, 'content-type': 'application/json' },
              body: JSON.stringify(body),
            }
          : { cache: 'no-store', headers },
      );
      const json = await res.json();
      if (!res.ok) throw Error(json.error?.message || res.statusText);
      setData(json);
      setStack([{}]);
      seek(0);
      setValues({});
      pin(undefined);
      write('');
      message(body ? '已保存 v' + json.document.revision : '');
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    void request();
  }, [url, review]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    const ro = new ResizeObserver(() =>
      setFit(Math.max(0.1, Math.min((el.clientWidth - 48) / 1040, (el.clientHeight - 100) / 652, 1.25))),
    );
    ro.observe(el);
    return () => ro.disconnect();
  }, [!!doc]);
  useEffect(() => {
    if (!comments) return;
    const c = new AbortController();
    const refresh = () =>
      loadWorkbenchPins(project, c.signal, headers)
        .then(setPins)
        .catch((e) => {
          if (!c.signal.aborted) fail(e);
        });
    void refresh();
    const t = setInterval(refresh, 5000);
    return () => {
      clearInterval(t);
      c.abort();
    };
  }, [comments, project]);
  function change(changes: FigChange[]) {
    const next = { ...edits };
    for (const c of changes)
      next[c.id] = { ...next[c.id], ...c, attributes: { ...next[c.id]?.attributes, ...c.attributes } };
    const history = [...stack.slice(0, index + 1), next].slice(-100);
    setStack(history);
    seek(history.length - 1);
  }
  function go(id: string) {
    setPage(id);
    select('');
    setTree(false);
    pin(undefined);
    write('');
    message('');
    stage.current?.scrollTo(0, 0);
  }
  function play(e: FigElement) {
    if (e.action === 'submit' && screen?.elements.some((n) => n.kind === 'input' && !values[n.id]?.trim())) {
      message('请填写所有输入项');
      return;
    }
    if (e.target) go(e.target);
    if (e.action === 'submit') message('已提交 · 模拟操作');
  }
  function drag(ev: React.PointerEvent, el: FigElement, resize = false) {
    if (mode !== '设计' || busy || ev.button !== 0) return;
    ev.stopPropagation();
    select(el.id);
    const target = (ev.currentTarget as HTMLElement).closest<HTMLElement>('.fs-element')!;
    const delta = (p: PointerEvent) => {
      const dx = Math.round((p.clientX - ev.clientX) / scale),
        dy = Math.round((p.clientY - ev.clientY) / scale);
      return resize
        ? {
            width: Math.max(8, Math.min(1040 - el.x, el.width + dx)),
            height: Math.max(8, Math.min(652 - el.y, el.height + dy)),
          }
        : {
            x: Math.max(0, Math.min(1040 - el.width, el.x + dx)),
            y: Math.max(0, Math.min(652 - el.height, el.y + dy)),
          };
    };
    function move(p: PointerEvent) {
      const d = delta(p);
      Object.assign(
        target.style,
        resize ? { width: d.width + 'px', height: d.height + 'px' } : { left: d.x + 'px', top: d.y + 'px' },
      );
    }
    function end(p: PointerEvent) {
      window.removeEventListener('pointermove', move);
      if (Math.abs(p.clientX - ev.clientX) + Math.abs(p.clientY - ev.clientY) > 1)
        change([{ id: el.id, attributes: delta(p) }]);
      else move(ev.nativeEvent);
    }
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end, { once: true });
  }
  const generate = (source: 'draft' | 'feishu') =>
    request({ action: 'generate', source, expected: doc?.revision ?? 0 });
  const sources = (
    <>
      {data?.linked && (
        <button disabled={busy || dirty} onClick={() => generate('feishu')}>
          从飞书生成 FIG
        </button>
      )}
      <button disabled={busy || dirty} onClick={() => generate('draft')}>
        从需求草稿生成 FIG
      </button>
    </>
  );
  const reviewUrl = new URL(location.href);
  reviewUrl.searchParams.set('figReview', String(doc?.revision));
  const preview = mode === '预览';
  const filter = values[screen?.id + '/filter']?.toLowerCase();
  return (
    <div className="fig-studio">
      <header>
        {review === null && (
          <a href={'/projects/' + encodeURIComponent(project)} aria-label="返回项目">
            <ArrowLeft size={17} />
          </a>
        )}
        <b>{DESIGN_LOOM_PRODUCT.name}</b>
        {doc && screen && (
          <>
            <button onClick={() => setTree(!tree)}>
              <Layers size={14} />
              {screen.name}
              <ChevronDown size={14} />
            </button>
            <small>
              v{doc.revision}
              {dirty ? ' •' : ''}
            </small>
            <small>{doc.source === 'feishu' ? '飞书' : '草稿'}</small>
            <div className="fs-spacer" />
            {review === null && (
              <>
                {mode === '设计' && (
                  <>
                    <button aria-label="撤销" disabled={!dirty} onClick={() => seek(index - 1)}>
                      <Undo2 size={16} />
                    </button>
                    <button
                      aria-label="重做"
                      disabled={index === stack.length - 1}
                      onClick={() => seek(index + 1)}
                    >
                      <Redo2 size={16} />
                    </button>
                  </>
                )}
                <details>
                  <summary>文件</summary>
                  <nav>
                    {sources}
                    <button
                      disabled={dirty}
                      onClick={() =>
                        download('data:application/octet-stream;base64,' + doc.fileBase64, req + '.fig')
                      }
                    >
                      下载 FIG
                    </button>
                    <a href={reviewUrl.href} target="_blank" rel="noopener">
                      打开团队评审 v{doc.revision}
                    </a>
                    {doc.history.slice(1).map((v) => (
                      <div key={v}>
                        <a
                          target="_blank"
                          rel="noopener"
                          href={reviewUrl.href.replace(/figReview=\d+/, 'figReview=' + v)}
                        >
                          查看 v{v} 与评论
                        </a>
                        <button
                          disabled={busy || dirty}
                          onClick={() => request({ action: 'restore', expected: doc.revision, revision: v })}
                        >
                          恢复 v{v}
                        </button>
                      </div>
                    ))}
                  </nav>
                </details>
                <button
                  disabled={!dirty || busy}
                  onClick={() =>
                    request({ action: 'edit', expected: doc.revision, changes: Object.values(edits) })
                  }
                >
                  保存
                </button>
                {(['设计', '交付', '预览'] as const).map((m) => (
                  <button
                    key={m}
                    className={mode === m ? 'on' : ''}
                    onClick={() => {
                      setMode(m);
                      setComments(false);
                      setTree(false);
                    }}
                  >
                    {m === '预览' && <Play size={13} />}
                    {m}
                  </button>
                ))}
              </>
            )}
            {preview && (
              <button
                className={comments ? 'on' : ''}
                disabled={dirty}
                title={dirty ? '保存后可评论' : '定位评论'}
                onClick={() => {
                  setComments(!comments);
                  pin(undefined);
                }}
              >
                <MessageSquare size={14} />
                评论
              </button>
            )}
          </>
        )}
      </header>
      {tree && doc && (
        <nav className="fs-tree">
          <details open>
            <summary>{doc.title}</summary>
            {screens.map((s) => (
              <button key={s.id} className={screen === s ? 'active' : ''} onClick={() => go(s.id)}>
                ↳ {s.name}
              </button>
            ))}
          </details>
        </nav>
      )}
      {error && (
        <button role="alert" onClick={() => setError('')}>
          {error} ×
        </button>
      )}
      {!doc || !screen ? (
        <article>
          <h2>{!data ? '正在读取需求…' : '生成交互原型'}</h2>
          {data && (
            <>
              <p>生成的 FIG 版本将对项目成员可见。</p>
              {sources}
            </>
          )}
        </article>
      ) : (
        <>
          {!preview && (
            <aside>
              <h4>页面</h4>
              {screens.map((s) => (
                <button key={s.id} className={screen === s ? 'active' : ''} onClick={() => go(s.id)}>
                  {s.name}
                </button>
              ))}
              <h4>图层</h4>
              {screen.elements
                .filter((e) => mode === '设计' || e.component)
                .map((e) => (
                  <button key={e.id} className={e === node ? 'active' : ''} onClick={() => select(e.id)}>
                    {e.component ? '◇ ' : e.kind === 'text' ? 'T ' : '▢ '}
                    {e.text || e.name}
                  </button>
                ))}
            </aside>
          )}
          <main ref={stage}>
            <div style={{ width: 1040 * scale, height: 652 * scale, margin: 'auto', position: 'relative' }}>
              <div
                className="fs-frame"
                style={{ transform: 'scale(' + scale + ')' }}
                onClick={(ev) => {
                  if (!comments) return;
                  const rect = ev.currentTarget.getBoundingClientRect();
                  const el = (ev.target as HTMLElement).closest<HTMLElement>('[data-layer]')?.dataset.layer;
                  pin({
                    xPct: ((ev.clientX - rect.left) / rect.width) * 100,
                    yPct: ((ev.clientY - rect.top) / rect.height) * 100,
                    layerId: el || screen.id,
                    layerLabel: screen.elements.find((n) => n.id === el)?.name || screen.name,
                  });
                }}
              >
                {screen.elements.map((e) => {
                  const row = e.id.match(/\/(?:row|status|open)(\d+)$/);
                  if (
                    preview &&
                    filter &&
                    row &&
                    !screen.elements
                      .find((n) => n.id === screen.id + '/row' + row[1])
                      ?.text.toLowerCase()
                      .includes(filter)
                  )
                    return null;
                  const props = {
                    value: values[e.id] ?? (e.kind === 'select' ? e.options?.[0] : ''),
                    onChange: (ev: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
                      setValues({ ...values, [e.id]: ev.target.value }),
                  };
                  return (
                    <div
                      key={e.id}
                      data-layer={e.id}
                      className={'fs-element' + (!preview && node === e ? ' selected' : '')}
                      style={{
                        left: e.x,
                        top: e.y,
                        width: e.width,
                        height: e.height,
                        background: e.fill,
                        color: e.color,
                        borderRadius: e.radius,
                        fontSize: e.fontSize,
                        fontWeight: e.fontWeight,
                        justifyContent: e.kind === 'button' ? 'center' : 'start',
                        cursor: comments ? 'crosshair' : preview ? 'default' : 'pointer',
                      }}
                      onPointerDown={(ev) => drag(ev, e)}
                      onClick={() => {
                        if (!preview) select(e.id);
                      }}
                      onDoubleClick={() => {
                        if (mode === '设计' && e.text) {
                          const text = prompt('编辑文本', e.text);
                          if (text) change([{ id: e.id, attributes: { text } }]);
                        }
                      }}
                    >
                      {preview && !comments && e.kind === 'button' ? (
                        <button onClick={() => play(e)}>{e.text}</button>
                      ) : preview && !comments && e.kind === 'input' ? (
                        <input placeholder={e.text} {...props} />
                      ) : preview && !comments && e.kind === 'select' ? (
                        <WorkbenchDropdown
                          value={props.value ?? ''}
                          ariaLabel={e.name}
                          options={(e.options ?? []).map((value) => ({ value, label: value }))}
                          onChange={(value) => setValues({ ...values, [e.id]: value })}
                        />
                      ) : (
                        <span>{e.text}</span>
                      )}
                      {mode === '设计' && node === e && <i onPointerDown={(ev) => drag(ev, e, true)} />}
                    </div>
                  );
                })}
                {comments &&
                  pins
                    .filter((p) => p.reqId === req && p.screenId === screenId)
                    .map((p) => (
                      <em key={p.id} title={p.body} style={{ left: p.xPct + '%', top: p.yPct + '%' }}>
                        {p.pinNumber}
                      </em>
                    ))}
                {comments && anchor && <em style={{ left: anchor.xPct + '%', top: anchor.yPct + '%' }}>+</em>}
              </div>
            </div>
          </main>
          <footer>
            <button onClick={() => setZoom(Math.max(0.2, scale - 0.1))}>−</button>
            {Math.round(scale * 100)}%<button onClick={() => setZoom(Math.min(3, scale + 0.1))}>＋</button>
            <button onClick={() => setZoom(0)}>适配</button>
            {notice}
            {doc.conflicts.length > 0 && (
              <span title={doc.conflicts.join(', ')}>{doc.conflicts.length} 个图层待核对</span>
            )}
          </footer>
          {!preview && (
            <aside className="fs-right">
              <h4>{mode === '设计' ? '设计' : '组件交付'}</h4>
              {mode === '交付' && (
                <button
                  onClick={() =>
                    download(
                      'data:application/json;charset=utf-8,' +
                        encodeURIComponent(JSON.stringify(nodes.filter((e) => e.component).map(spec), null, 2)),
                      req + '.json',
                    )
                  }
                >
                  下载组件规格
                </button>
              )}
              {mode === '设计' && node ? (
                <LayerPanel key={node.id} node={node} nodes={nodes} change={change} />
              ) : mode === '交付' && node?.component ? (
                <pre>{JSON.stringify(spec(node), null, 2)}</pre>
              ) : (
                <p>
                  {mode === '设计' ? '点选图层调整属性，拖动移动，拖右下角缩放。' : '点选组件查看属性与事件。'}
                </p>
              )}
            </aside>
          )}
          {comments && (
            <aside className="fs-right">
              <h4>评论 · v{doc.revision}</h4>
              {anchor ? (
                <>
                  <p>{anchor.layerLabel}</p>
                  <textarea
                    autoFocus
                    value={body}
                    placeholder="添加评论"
                    onChange={(e) => write(e.target.value)}
                  />
                  <button
                    className="on"
                    disabled={!body.trim() || busy}
                    onClick={async () => {
                      setBusy(true);
                      try {
                        const result = await createWorkbenchPin(
                          project,
                          {
                            reqId: req,
                            screenId,
                            ...anchor,
                            body,
                          },
                          headers,
                        );
                        setPins([...pins, result.pin]);
                        write('');
                        pin(undefined);
                      } catch (e) {
                        fail(e);
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    发送评论
                  </button>
                </>
              ) : (
                <p>点击画板标记位置</p>
              )}
              {pins
                .filter((p) => p.reqId === req && p.screenId === screenId)
                .map((p) => (
                  <section key={p.id}>
                    <strong>
                      #{p.pinNumber} {p.author}
                    </strong>
                    <p>{p.body}</p>
                    {p.replies.map((r) => (
                      <p key={r.id}>{r.body}</p>
                    ))}
                    {review === null && (
                      <button
                        onClick={() =>
                          patchWorkbenchPin(project, p.id, { resolved: !p.resolved }, headers)
                            .then((r) => setPins(pins.map((n) => (n.id === p.id ? r.pin : n))))
                            .catch(fail)
                        }
                      >
                        {p.resolved ? '重新打开' : '解决'}
                      </button>
                    )}
                  </section>
                ))}
            </aside>
          )}
        </>
      )}
    </div>
  );
}
