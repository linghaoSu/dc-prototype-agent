import { useEffect, useRef, useState } from 'react';
import { connectOpenPencil } from '@open-pencil/embed';
import { ArrowLeft } from 'lucide-react';
import type { FigLibraryFile, FigLibraryMaster } from '@open-design/contracts';
import { asFig, downloadLibrary } from './figLibraryApi';

type Props = {
  url: string;
  file: FigLibraryFile;
  selected: FigLibraryMaster;
  back: () => void;
  review: (file: File) => Promise<void>;
};

export function LibraryEditor(props: Props) {
  const frame = useRef<HTMLIFrameElement>(null);
  const initial = useRef(props);
  const [save, setSave] = useState<() => Promise<void>>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [unsaved, setUnsaved] = useState<File>();
  useEffect(() => {
    const iframe = frame.current!;
    const config = initial.current;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(() => controller.abort(), 30000);
    let editor: Awaited<ReturnType<typeof connectOpenPencil>> | undefined;
    let disposed = false,
      pending = false;
    async function stage(file?: File) {
      if (pending) throw Error('正在检查样式。');
      pending = true;
      setBusy(true);
      setError('');
      try {
        const archive = file ?? (await editor!.export());
        setUnsaved(archive);
        await config.review(archive);
        return {};
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : '检查失败，请下载文件后重试。');
        throw reason;
      } finally {
        setBusy(false);
        pending = false;
      }
    }
    async function open() {
      const src = new URL(config.url);
      src.searchParams.set('embedder', location.origin);
      iframe.src = src.href;
      editor = await connectOpenPencil(iframe, {
        signal,
        save: async ({ file }) => {
          await stage(file);
          return {};
        },
      });
      if (signal.aborted) {
        editor.close();
        return;
      }
      await editor.open(asFig(config.file.fileBase64), { save: true });
      if (signal.aborted) return;
      clearTimeout(timer);
      editor.on('edited', ({ edited }) => setDirty(edited));
      iframe.contentWindow?.postMessage({ type: 'loom-focus', screen: config.selected.id }, src.origin);
      setSave(() => async () => {
        try {
          await stage();
        } catch {
          /* The recovery file stays available. */
        }
      });
    }
    void open().catch((e) => {
      if (!disposed) setError(signal.aborted ? 'OpenPencil 连接超时。' : String(e));
    });
    return () => {
      disposed = true;
      clearTimeout(timer);
      controller.abort();
      editor?.close();
    };
  }, []);
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    if (busy || dirty || unsaved) window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [busy, dirty, unsaved]);
  return (
    <div className="fl-editor">
      <div className="fl-bar">
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            if ((!dirty && !unsaved) || confirm('放弃此次母版编辑并返回组件库？')) props.back();
          }}
        >
          <ArrowLeft size={15} /> 组件库
        </button>
        <strong>{props.selected.name}</strong>
        <span className="fl-mute">共享母版 · 尚未发布</span>
        <div className="fl-grow" />
        {error ? <span role="alert">{error}</span> : !save ? <span>正在打开原始 FIG…</span> : null}
        {error && unsaved && (
          <button type="button" onClick={() => downloadLibrary(unsaved)}>
            下载修改副本
          </button>
        )}
        <button type="button" className="fl-primary" disabled={!save || busy} onClick={save}>
          {busy ? '正在核对图层…' : '预览样式变更'}
        </button>
      </div>
      <iframe title="OpenPencil · 共享母版" ref={frame} style={{ pointerEvents: busy ? 'none' : 'auto' }} />
    </div>
  );
}
