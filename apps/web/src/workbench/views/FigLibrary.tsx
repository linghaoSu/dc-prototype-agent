import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowLeft,
  Box,
  Component,
  Download,
  History,
  Layers3,
  PencilRuler,
  RefreshCw,
  Search,
  Undo2,
  X,
} from 'lucide-react';
import type {
  FigLibraryFile,
  FigLibraryIndex,
  FigLibraryMaster,
  FigLibraryPreview,
  FigLibraryReview,
  FigLibrarySelection,
  FigLibraryPublish,
  FigLibraryRelease,
} from '@open-design/contracts';
import { LibraryEditor } from './LibraryEditor';
import { LibraryProjects } from './LibraryProjects';
import {
  asFig,
  downloadLibrary,
  encodedFile,
  libraryRequest,
  libraryUrl,
  type LibraryProject,
} from './figLibraryApi';
import './fig-library.css';

type Props = {
  projects: LibraryProject[];
  headers: HeadersInit;
  defaultSource?: string | undefined;
  onClose: (changed: boolean) => void;
};
type ChangeSet = { review: FigLibraryReview; restore?: string };
const kinds = { symbol: 'Symbol', group: '场景组合', part: '依赖部件' };
const properties: Record<string, string> = {
  fontWeight: '字重',
  fontSize: '字号',
  fontStyle: '字形',
  fontFamily: '字体',
  lineHeight: '行高',
  letterSpacing: '字间距',
  fills: '填充',
  strokes: '边框',
  cornerRadius: '圆角',
  opacity: '不透明度',
  effects: '效果',
};
const label = (m: FigLibraryMaster) => m.name.replace(/^DCE6 \/ ([^/]+\/[^/]+) \/ /, '');
const keywords: Record<string, string> = {
  pagination: '分页',
  table: '表格 表头',
  nav: '导航 侧栏',
  steps: '步骤',
  button: '按钮',
  checkbox: '复选',
  switch: '开关',
  select: '选择器',
  input: '输入框',
  breadcrumb: '页标题 面包屑',
};
function match(master: FigLibraryMaster, search: string) {
  const tag = master.component?.replace(/^dao-/, '') ?? '';
  const content = [
    master.name,
    master.sourceId,
    master.component,
    master.package,
    master.designKey,
    master.exampleProps,
    master.id,
    ...master.scenes,
    keywords[tag],
  ]
    .join(' ')
    .toLowerCase();
  return search
    .toLowerCase()
    .trim()
    .split(/\s+/)
    .every((s) => content.includes(s));
}
function ArchiveImage({ preview, caption }: { preview: FigLibraryPreview; caption: string }) {
  const image = useRef<HTMLImageElement>(null);
  useEffect(() => {
    const url = URL.createObjectURL(new Blob([preview.svg], { type: 'image/svg+xml;charset=utf-8' }));
    if (image.current) image.current.src = url;
    return () => URL.revokeObjectURL(url);
  }, [preview]);
  return (
    <figure>
      <figcaption>{caption}</figcaption>
      <div>
        <img ref={image} alt={caption} />
      </div>
    </figure>
  );
}

export default function FigLibrary({ projects, headers, onClose, defaultSource }: Props) {
  const panel = useRef<HTMLDialogElement>(null);
  const [index, setIndex] = useState<FigLibraryIndex>();
  const [search, filter] = useState('');
  const [kind, choose] = useState<FigLibraryMaster['kind'] | 'all'>('all');
  const [id, select] = useState('');
  const [image, setImage] = useState<FigLibraryPreview>();
  const [error, report] = useState('');
  const [busy, working] = useState(false);
  const [notice, say] = useState('');
  const [scope, setScope] = useState(() => (projects.length === 1 ? projects.map((p) => p.id) : []));
  const [view, navigate] = useState<'catalog' | 'review' | 'history' | 'projects'>('catalog');
  const [draft, stage] = useState<ChangeSet>();
  const [editor, edit] = useState<FigLibraryFile>();
  const [changed, mark] = useState(false);
  const [scale, zoom] = useState(false);
  const current = index?.current;
  const selected = index?.masters.find((row) => row.id === id);
  const displayed =
    index?.masters.filter((m) => (kind === 'all' || m.kind === kind) && match(m, search)) ?? [];
  const editorUrl = index?.editorUrl === undefined ? process.env.NEXT_PUBLIC_OPENPENCIL_URL : index.editorUrl;
  const review = draft?.review;
  const previewing = !!draft && view === 'review';
  const action = async (fn: () => Promise<void>) => {
    if (busy) return;
    working(true);
    report('');
    say('');
    try {
      await fn();
    } catch (e) {
      report(e instanceof Error ? e.message : '无法完成操作。');
    } finally {
      working(false);
    }
  };
  async function load(signal?: AbortSignal) {
    const next = await libraryRequest<FigLibraryIndex>(libraryUrl, undefined, headers, signal);
    if (signal?.aborted) return;
    setIndex(next);
    select((prev) =>
      next.masters.some((m) => m.id === prev)
        ? prev
        : ((defaultSource ? next.masters.find((m) => m.sourceId === defaultSource)?.id : undefined) ??
          next.masters[0]?.id ??
          ''),
    );
  }
  useEffect(() => {
    const dialog = panel.current!;
    dialog.showModal();
    const controller = new AbortController();
    void load(controller.signal).catch((e) => {
      if (!controller.signal.aborted) report(e.message);
    });
    return () => {
      controller.abort();
      dialog.close();
    };
  }, []);
  useEffect(() => {
    if (!draft) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [draft]);
  useEffect(() => {
    if (!id || !current || view !== 'catalog') return;
    const controller = new AbortController();
    const url =
      libraryUrl + '/master/' + encodeURIComponent(id) + '?expected=' + encodeURIComponent(current.id);
    setImage(undefined);
    void libraryRequest<FigLibraryPreview>(url, undefined, headers, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setImage(data);
      })
      .catch((e) => {
        if (!controller.signal.aborted) report(e.message);
      });
    return () => controller.abort();
  }, [id, current?.id, view]);

  function close() {
    if (editor || busy) return;
    if (!draft || confirm('改动尚未发布，放弃本次草稿并关闭？')) onClose(changed);
  }
  function jump(master: string) {
    select(master);
    filter('');
    choose('all');
    navigate('catalog');
    report('');
    say('');
  }
  function payload(master?: string): FigLibrarySelection {
    return {
      expected: current!.id,
      ...(master ? { master } : {}),
      ...(draft?.restore ? { restore: draft.restore } : review ? { fileBase64: review.fileBase64 } : {}),
    };
  }
  async function openEditor() {
    if (!selected || !current) return;
    if (!editorUrl) throw Error('尚未配置自托管 OpenPencil。');
    edit(await libraryRequest<FigLibraryFile>(libraryUrl + '/open', payload(selected.id), headers));
  }
  async function preview(input: FigLibrarySelection) {
    const result = await libraryRequest<FigLibraryReview>(libraryUrl + '/preview', input, headers);
    stage({ review: result, ...(input.restore ? { restore: input.restore } : {}) });
    select(result.master!);
    navigate('review');
    edit(undefined);
    report('');
  }
  async function publish() {
    if (!review || !index?.writable || !current) return;
    if (!confirm('发布到设计资源仓库？新建的 FIG 将使用这一版，已有草稿仍需单独确认同步。')) return;
    const input: FigLibraryPublish = { ...payload(review.master), approvedSha256: review.sha256 };
    const release = await libraryRequest<FigLibraryRelease>(libraryUrl + '/publish', input, headers);
    // Publish only accepts visual changes. Keep the validated catalogue and
    // pin the first impact check to this receipt, even if a newer release
    // reaches the server while we switch tabs.
    setIndex({ ...index, current: release, releases: [release, ...index.releases] });
    mark(true);
    stage(undefined);
    navigate('projects');
    say('已发布 ' + release.revision + ' · 仓库回读通过。请选择需要同步的项目。');
  }
  function discard() {
    if (confirm('放弃本次样式变更？共享库和项目都不会改变。')) {
      stage(undefined);
      navigate('catalog');
      report('');
      say('');
    }
  }
  const actions = (
    <>
      {draft && (
        <button type="button" disabled={busy} onClick={discard}>
          <X size={14} />
          放弃草稿
        </button>
      )}
      {previewing ? (
        <button
          type="button"
          className="fl-primary"
          disabled={busy || !index?.writable}
          title={index?.reason}
          onClick={() => void action(publish)}
        >
          {draft.restore ? '发布回退版本' : '发布到 GitLab'}
        </button>
      ) : (
        view === 'catalog' && (
          <>
            <button
              type="button"
              disabled={busy || !index}
              onClick={() =>
                void action(async () => {
                  if (review) downloadLibrary(asFig(review.fileBase64));
                  else
                    downloadLibrary(
                      asFig(
                        (await libraryRequest<FigLibraryFile>(libraryUrl + '/open', payload(), headers))
                          .fileBase64,
                      ),
                    );
                })
              }
            >
              <Download size={14} />
              {draft ? '下载草稿' : '下载 FIG'}
            </button>
            <button
              type="button"
              disabled={busy || !selected || !editorUrl || !!draft?.restore}
              className="fl-primary"
              title={editorUrl ? '用 OpenPencil 修改共享母版' : '请先配置自托管 OpenPencil'}
              onClick={() => void action(openEditor)}
            >
              <PencilRuler size={14} />
              {draft ? '继续编辑' : '编辑母版'}
            </button>
          </>
        )
      )}
    </>
  );
  const compare = review?.changes.filter((c) => !c.inherited) ?? [];
  return createPortal(
    <dialog
      ref={panel}
      className="fig-library"
      aria-label="DCE6 共享组件库"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      {editor && editorUrl && selected ? (
        <LibraryEditor
          url={editorUrl}
          file={editor}
          selected={selected}
          back={() => edit(undefined)}
          review={async (file) =>
            preview({ expected: editor.current.id, master: selected.id, fileBase64: await encodedFile(file) })
          }
        />
      ) : (
        <div className="fl-shell">
          <div className="fl-bar">
            <button type="button" onClick={close} disabled={busy} aria-label="关闭组件库">
              <ArrowLeft size={17} />
            </button>
            <strong>DCE6 共享组件库</strong>
            <span className="fl-mute">{current?.revision}</span>
            <nav>
              <button
                type="button"
                aria-pressed={view === 'catalog'}
                disabled={busy}
                onClick={() => navigate('catalog')}
              >
                <Component size={14} />
                组件
              </button>
              {draft && (
                <button
                  type="button"
                  aria-pressed={previewing}
                  disabled={busy}
                  onClick={() => navigate('review')}
                >
                  待发布 · {compare.length}
                </button>
              )}
              <button
                type="button"
                aria-pressed={view === 'history'}
                disabled={busy}
                onClick={() => navigate('history')}
              >
                <History size={14} />
                版本
              </button>
              <button
                type="button"
                aria-pressed={view === 'projects'}
                disabled={busy}
                onClick={() => navigate('projects')}
              >
                <RefreshCw size={14} />
                同步项目
              </button>
            </nav>
            <div className="fl-grow" />
            {actions}
          </div>
          {(error || notice || busy || !index) && (
            <div className="fl-status" role={error ? 'alert' : 'status'}>
              {error || (busy ? '正在核对 FIG 与原始组件…' : notice || '正在读取共享组件库…')}
              {error && !draft && (
                <button type="button" disabled={busy} onClick={() => void action(() => load())}>
                  重新加载
                </button>
              )}
            </div>
          )}

          {index && selected && view === 'catalog' && (
            <div className="fl-catalog">
              <aside className="fl-list">
                <label className="fl-filter">
                  <Search size={14} />
                  <input
                    type="search"
                    aria-label="搜索母版"
                    placeholder="名称、组件、原稿 ID"
                    value={search}
                    onChange={(e) => filter(e.target.value)}
                  />
                </label>
                <nav>
                  {(['all', 'symbol', 'group', 'part'] as const).map((k) => (
                    <button type="button" key={k} aria-pressed={kind === k} onClick={() => choose(k)}>
                      {k === 'all' ? '全部' : kinds[k]}
                    </button>
                  ))}
                </nav>
                <div className="fl-count">{displayed.length} 个组件</div>
                <div className="fl-items" key={kind + search}>
                  {displayed.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      title={m.name}
                      disabled={busy}
                      aria-pressed={m.id === id}
                      onClick={() => {
                        select(m.id);
                        report('');
                        say('');
                      }}
                    >
                      {m.kind === 'symbol' ? (
                        <Component size={15} />
                      ) : m.kind === 'group' ? (
                        <Layers3 size={15} />
                      ) : (
                        <Box size={15} />
                      )}
                      <span>{label(m)}</span>
                    </button>
                  ))}
                  {!displayed.length && <p>未找到匹配的组件，请换一个关键词。</p>}
                </div>
              </aside>
              <div className={'fl-canvas' + (scale ? ' fl-zoom' : '')}>
                {image?.master === id ? (
                  <ArchiveImage
                    caption={draft ? '当前已发布 · ' + label(selected) : label(selected)}
                    preview={image}
                  />
                ) : (
                  <span>{error ? '预览不可用' : '正在打开母版…'}</span>
                )}
                <button type="button" onClick={() => zoom((s) => !s)}>
                  {scale ? '适应画布' : '原始尺寸'}
                </button>
              </div>
              <aside className="fl-inspector">
                <h3>{label(selected)}</h3>
                <p>
                  {kinds[selected.kind]} · {selected.width} × {selected.height}
                </p>
                <section>
                  <h4>前端组件</h4>
                  {selected.component ? (
                    <>
                      <code>{selected.component}</code>
                      <p>{selected.package}</p>
                      {selected.exampleProps && <code>{selected.exampleProps}</code>}
                    </>
                  ) : (
                    <p>依赖部件随所属组件一起交付。</p>
                  )}
                </section>
                <section>
                  <h4>原稿来源</h4>
                  <p>
                    {selected.sourceId
                      ? selected.kind === 'group'
                        ? 'Sketch 组合'
                        : 'Sketch Symbol'
                      : '嵌套母版'}
                  </p>
                  <code>{selected.sourceId ?? id}</code>
                  {selected.scenes.length > 0 && <p>样板位置 · {selected.scenes.join('、')}</p>}
                </section>
                {!!selected.owners.length && (
                  <section>
                    <h4>引用此母版 · {selected.owners.length}</h4>
                    {selected.owners.map((owner) => {
                      const m = index.masters.find((r) => r.id === owner);
                      return m ? (
                        <button type="button" disabled={busy} key={owner} onClick={() => jump(owner)}>
                          {label(m)}
                        </button>
                      ) : null;
                    })}
                  </section>
                )}
                <section>
                  <h4>共享范围</h4>
                  <p>发布后，新项目从这份库生成。需要单独调整实例或派生项目组件时，请返回项目的设计模式。</p>
                  {index.repository && (
                    <a href={index.repository} target="_blank" rel="noreferrer">
                      查看资源仓库 ↗
                    </a>
                  )}
                  {index.reason && <p>{index.reason}</p>}
                </section>
              </aside>
            </div>
          )}
          {index && previewing && review && (
            <div className="fl-review">
              <div className={'fl-canvas' + (scale ? ' fl-zoom' : '')}>
                {review.before && (
                  <ArchiveImage caption={'当前版本 · ' + current?.revision} preview={review.before} />
                )}
                {review.after && (
                  <ArchiveImage caption={'待发布 · ' + review.revision} preview={review.after} />
                )}
                <button type="button" onClick={() => zoom((s) => !s)}>
                  {scale ? '适应画布' : '原始尺寸'}
                </button>
              </div>
              <aside className="fl-inspector">
                <h3>{selected && label(selected)}</h3>
                <p>
                  {compare.length} 项直接变更 · {review.changes.length - compare.length} 项继承变化
                </p>
                {index.reason && <p>{index.reason}</p>}
                {compare.map((c, i) => (
                  <div key={i} className="fl-change">
                    <small title={c.layer}>{c.layer.split(' / ').slice(-2).join(' / ')}</small>
                    <strong>{properties[c.property] ?? c.property}</strong>
                    <code>
                      {c.before} → {c.after}
                    </code>
                  </div>
                ))}
                <details>
                  <summary>对比受影响的母版和组合 · {review.affected.length}</summary>
                  {review.affected.map((key) => {
                    const m = index.masters.find((row) => row.id === key);
                    return m ? (
                      <button
                        type="button"
                        key={key}
                        disabled={busy}
                        aria-pressed={key === review.master}
                        onClick={() => void action(() => preview(payload(key)))}
                      >
                        {label(m)}
                      </button>
                    ) : null;
                  })}
                </details>
                <LibraryProjects
                  projects={projects}
                  headers={headers}
                  scope={scope}
                  setScope={setScope}
                  expected={index.current.id}
                  affected={review.affected}
                  busy={busy}
                  working={working}
                  onUpdated={() => mark(true)}
                />
              </aside>
            </div>
          )}

          {index && view === 'history' && (
            <div className="fl-center">
              <section>
                <h2>发布记录</h2>
                <p>回退会发布一份新版本。历史 FIG、锁定分享和交付快照保持原样。</p>
                {index.releases.map((row) => (
                  <div className="fl-release" key={row.id}>
                    <div>
                      <strong>{row.revision}</strong>
                      {row.id === index.current.id && ' · 当前版本'}
                      {row.restoredFrom && ' · 回退'}
                      <p>
                        {row.createdAt
                          ? new Date(row.createdAt).toLocaleString() + ' · ' + row.author
                          : '初始 Sketch 组件库'}
                      </p>
                      <code>{row.sha256}</code>
                      {row.repositoryCommit && <p>GitLab · {row.repositoryCommit.slice(0, 12)}</p>}
                    </div>
                    <button
                      type="button"
                      disabled={busy || !!draft || index.current.sha256 === row.sha256}
                      onClick={() =>
                        void action(() => preview({ expected: index.current.id, restore: row.id }))
                      }
                    >
                      <Undo2 size={14} />
                      预览回退
                    </button>
                  </div>
                ))}
              </section>
            </div>
          )}
          {index && view === 'projects' && (
            <div className="fl-center">
              <section>
                <h2>将已发布样式应用到项目</h2>
                <p>更新未覆盖的属性，保留项目的实例覆盖、交互和评论。存在冲突的草稿会跳过。</p>
                {draft && <p className="fl-summary">待发布的样式暂不参与同步。</p>}
                <LibraryProjects
                  projects={projects}
                  headers={headers}
                  scope={scope}
                  setScope={setScope}
                  expected={index.current.id}
                  busy={busy}
                  working={working}
                  onUpdated={() => mark(true)}
                />
              </section>
            </div>
          )}
        </div>
      )}
    </dialog>,
    document.body,
  );
}
