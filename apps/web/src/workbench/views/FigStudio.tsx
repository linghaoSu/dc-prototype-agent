import { useProjectWorkspaceScope, projectWorkspaceContext } from '../../collab/useProjectWorkspaceScope';
import { WorkbenchDropdown } from '../components/WorkbenchDropdown';
import { useWorkspaceContext } from '../../collab/useWorkspaceContext';
import { workspaceIdentityCacheKey, workspaceProjectHeaders } from '../../collab/workspace-identity';
import { useEffect, useRef, useState } from 'react';
import {
  DESIGN_LOOM_PRODUCT,
  type FigElement,
  type FigMutation,
  type FigResponse,
  type WorkbenchPinDto,
} from '@open-design/contracts';
import { createWorkbenchPin, loadWorkbenchPins, patchWorkbenchPin } from '../../providers/workbench-pins';
import { ArrowLeft, ChevronDown, Play, Layers, MessageSquare } from 'lucide-react';
import { NativeEditor } from './NativeEditor';
import './fig-studio.css';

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
export default function FigStudio(props: Props) {
  const workspace = useWorkspaceContext();
  const scope = useProjectWorkspaceScope(props.project);
  if (
    workspace.identityChangePending ||
    (workspace.loading && !workspace.context) ||
    (scope.loading && !scope.scope)
  )
    return null;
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
  const params = new URLSearchParams(location.search);
  const design = review === null && params.get('figMode') === 'design';
  const [mode, setMode] = useState<'预览' | '设计' | '交付'>(design ? '设计' : '预览'),
    [tree, setTree] = useState(false),
    [comments, setComments] = useState(false);
  const [page, setPage] = useState(params.get('figScreen') ?? ''),
    [selected, select] = useState(''),
    [zoom, setZoom] = useState(0),
    [fit, setFit] = useState(1);
  const screens = doc?.screens ?? [];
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
    const el = stage.current;
    if (!el) return;
    const ro = new ResizeObserver(() =>
      setFit(Math.max(0.1, Math.min((el.clientWidth - 48) / 1040, (el.clientHeight - 100) / 652, 1.25))),
    );
    ro.observe(el);
    return () => ro.disconnect();
  }, [!!doc, mode]);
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
  const generate = (source: 'draft' | 'feishu') =>
    request({ action: 'generate', source, expected: doc?.revision ?? 0 });
  const sources = (
    <>
      {data?.linked && (
        <button disabled={busy} onClick={() => generate('feishu')}>
          从飞书生成 FIG
        </button>
      )}
      <button disabled={busy} onClick={() => generate('draft')}>
        从需求草稿生成 FIG
      </button>
    </>
  );
  const reviewUrl = new URL(location.href);
  reviewUrl.searchParams.delete('figMode');
  if (screen) reviewUrl.searchParams.set('figScreen', screen.id);
  reviewUrl.searchParams.set('figReview', String(doc?.revision));
  const preview = mode === '预览';
  const filter = values[screen?.id + '/filter']?.toLowerCase();
  if (mode === '设计' && doc && screen && review === null)
    return (
      <NativeEditor
        key={url}
        url={url}
        headers={headers}
        initial={doc}
        screen={screen.id}
        onSaved={(next) => {
          setData(next);
          setValues({});
          select('');
          message('已保存 v' + next.document?.revision);
        }}
        onExit={() => setMode('预览')}
      />
    );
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
            <small>v{doc.revision}</small>
            <small>{doc.source === 'feishu' ? '飞书' : '草稿'}</small>
            <div className="fs-spacer" />
            {review === null && (
              <>
                <details>
                  <summary>文件</summary>
                  <nav>
                    {sources}
                    <button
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
                          disabled={busy}
                          onClick={() => request({ action: 'restore', expected: doc.revision, revision: v })}
                        >
                          恢复 v{v}
                        </button>
                      </div>
                    ))}
                  </nav>
                </details>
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
                title="定位评论"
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
              <h4>组件</h4>
              {screen.elements
                .filter((e) => e.component)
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
                      onClick={() => {
                        if (!preview) select(e.id);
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
              <h4>组件交付</h4>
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
              {node?.component ? (
                <pre>{JSON.stringify(spec(node), null, 2)}</pre>
              ) : (
                <p>点选组件查看属性与事件。</p>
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
