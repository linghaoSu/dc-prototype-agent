import { useEffect, useState, useRef } from 'react';
import { createPortal } from 'react-dom';
import type { FigPrototype, FigResponse, FigMutation } from '@open-design/contracts';
import type { useWorkbenchPinGeometry } from '../use-workbench-pin-geometry';
import { NativeEditor } from '../views/NativeEditor';
import '../views/fig-studio.css';

export type PageDesignOptions = {
  requirement: string;
  headers: HeadersInit;
  editing: boolean;
  close: () => void;
};
type Props = {
  isZh: boolean;
  options: PageDesignOptions;
  file: string;
  projectId: string;
  geometry: ReturnType<typeof useWorkbenchPinGeometry>;
};

export function PageDesign({ options, file, projectId, geometry, isZh }: Props) {
  const url =
    '/api/projects/' +
    encodeURIComponent(projectId) +
    '/requirements/' +
    encodeURIComponent(options.requirement) +
    '/fig?screen=' +
    encodeURIComponent(file);
  const [inspect, setInspect] = useState(false);
  const [doc, setDoc] = useState<FigPrototype>();
  const [editorUrl, setEditorUrl] = useState<string | null>();
  const [error, setError] = useState('');
  const { ready, connection, capture, project } = geometry;
  const { editing, close } = options;
  const headers = useRef(options.headers);
  headers.current = options.headers;
  useEffect(() => {
    setError('');
    setDoc(undefined);
    if (!ready) {
      if (!editing) return;
      const timer = window.setTimeout(() => setError('页面未就绪，请返回并重新加载预览'), 10000);
      return () => window.clearTimeout(timer);
    }
    const controller = new AbortController();
    const { signal } = controller;
    async function request(body?: FigMutation) {
      const res = await fetch(url, {
        signal,
        cache: 'no-store',
        method: body ? 'POST' : 'GET',
        headers: { ...headers.current, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      const json = await res.json();
      if (!res.ok) throw Error(json.error?.message || res.statusText);
      return json as FigResponse;
    }
    async function run() {
      const result = await request();
      if (signal.aborted) return;
      let version = result.document;
      setEditorUrl(result.editorUrl);
      if (editing) {
        if (result.editorUrl === null) throw Error('OpenPencil 地址无效，请检查部署中的 OD_OPENPENCIL_URL');
        if (!result.editorUrl && !process.env.NEXT_PUBLIC_OPENPENCIL_URL) throw Error('未配置自托管 OpenPencil');
        const snapshot = await capture();
        if (snapshot.file !== file.split('/').pop())
          throw Error('预览已跳转，请在工作台选中当前页面后再设计');
        if (!version) version = (await request({ action: 'capture', expected: 0, screen: snapshot.screen })).document;
      }
      if (version && !signal.aborted) {
        setDoc(version);
        if (!editing) project(version.previewChanges ?? []);
      }
    }
    void run().catch((e) => {
      if (!signal.aborted) setError(e instanceof Error ? e.message : String(e));
    });
    return () => controller.abort();
  }, [ready, connection, editing, url, file, capture, project]);
  if (!editing) {
    if (error) return <span role="alert">{error}</span>;
    if (!doc) return null;
    return (
      <>
        <button type="button" className="wb-btn wb-btn-sm" onClick={() => setInspect(true)}>
          {isZh ? '组件属性' : 'Component props'} · {doc.handoff?.length ?? 0}
        </button>
        {inspect &&
          createPortal(
            <ComponentSpecs doc={doc} isZh={isZh} close={() => setInspect(false)} />,
            document.body,
          )}
      </>
    );
  }
  return createPortal(
    doc ? (
      <NativeEditor
        url={url}
        headers={options.headers}
        initial={doc}
        editorUrl={editorUrl}
        screen={file}
        onSaved={(next) => {
          if (next.document) {
            setDoc(next.document);
            project(next.document.previewChanges ?? []);
          }
        }}
        onExit={close}
      />
    ) : (
      <div className="fig-studio">
        <header>
          <button onClick={close}>返回预览</button>
          <b>{file}</b>
          {error ? <span role="alert">{error}</span> : <span>正在读取当前业务页面…</span>}
        </header>
      </div>
    ),
    document.body,
  );
}

function ComponentSpecs({ doc, isZh, close }: { doc: FigPrototype; isZh: boolean; close: () => void }) {
  const modal = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState('');
  useEffect(() => {
    modal.current?.showModal();
  }, []);
  const entries = doc.handoff ?? [];
  const shown = entries.filter((item) =>
    JSON.stringify(item).toLowerCase().includes(query.trim().toLowerCase()),
  );
  function download(json: boolean) {
    const data = json
      ? new Blob([JSON.stringify(entries, null, 2)], { type: 'application/json' })
      : new Blob([Uint8Array.from(atob(doc.fileBase64), (c) => c.charCodeAt(0))]);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(data);
    a.download = doc.title.replace(/\.html$/, '') + (json ? '.components.json' : '.fig');
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  return (
    <dialog
      className="wb-fig-specs"
      ref={modal}
      onClose={close}
      aria-label={isZh ? '组件属性' : 'Component props'}
    >
      <div>
        <strong>
          {doc.title} · FIG v{doc.revision}
        </strong>
        <button className="wb-btn wb-btn-sm" onClick={() => download(false)}>
          ↓ FIG
        </button>
        <button className="wb-btn wb-btn-sm" onClick={() => download(true)}>
          ↓ JSON
        </button>
        <button className="wb-btn wb-btn-sm" onClick={close}>
          {isZh ? '关闭' : 'Close'}
        </button>
      </div>
      <input
        type="search"
        placeholder={isZh ? '搜索组件、属性、文案' : 'Filter components, props or text'}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      <small>
        {isZh
          ? 'bindings 由前端绑定业务数据。相同配置已合并。'
          : 'Supply business data for bindings. Identical configurations are grouped.'}
      </small>
      <section>
        {shown.length === 0 && (isZh ? '没有匹配的组件' : 'No matching components')}
        {shown.map(({ component, package: pkg, designKey, ...spec }, i) => (
          <details key={designKey + i} open={i === 0 || !!query}>
            <summary>
              <b>{component}</b> ·{' '}
              {spec.slots?.default ??
                spec.attrs?.placeholder ??
                spec.props.title ??
                spec.props.type ??
                designKey}
            </summary>
            <small>{pkg}</small>
            <pre>{JSON.stringify(spec, null, 2)}</pre>
          </details>
        ))}
      </section>
    </dialog>
  );
}
