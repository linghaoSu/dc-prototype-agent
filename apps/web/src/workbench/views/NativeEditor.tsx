import { useEffect, useRef, useState } from 'react';
import { connectOpenPencil } from '@open-pencil/embed';
import type { FigMutation, FigPrototype, FigResponse } from '@open-design/contracts';

type Props = {
  url: string;
  headers: HeadersInit;
  initial: FigPrototype;
  screen: string;
  onSaved: (next: FigResponse) => void;
  onExit: () => void;
};

function base64(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(String(reader.result).split(',')[1]!);
    reader.readAsDataURL(file);
  });
}

// Only the deployment may choose the trusted editor. Never send project
// documents to a public editor or to an origin supplied by a project URL.
export function NativeEditor(props: Props) {
  const frame = useRef<HTMLIFrameElement>(null);
  const session = useRef(props);
  const [save, setSave] = useState<() => Promise<void>>();
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState('');
  const [failed, setFailed] = useState(false);
  const endpoint = process.env.NEXT_PUBLIC_OPENPENCIL_URL;
  useEffect(() => {
    if (!dirty && !busy && !failed) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty, busy, failed]);
  useEffect(() => {
    if (!endpoint) {
      setError('未配置自托管 OpenPencil，请先在部署中设置 NEXT_PUBLIC_OPENPENCIL_URL。');
      return;
    }
    const { initial, url, headers, screen, onSaved, onExit } = session.current;
    let revision = initial.revision;
    const iframe = frame.current!;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(() => controller.abort(), 30000);
    let editor: Awaited<ReturnType<typeof connectOpenPencil>> | undefined;
    let saving = false;
    async function persist(file: File) {
      if (saving) throw Error('正在保存');
      saving = true;
      setBusy(true);
      setError('');
      try {
        const mutation: FigMutation = { action: 'native', expected: revision, fileBase64: await base64(file) };
        const res = await fetch(url, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify(mutation),
          signal,
        });
        const json = await res.json();
        if (!res.ok) throw Error(json.error?.message || res.statusText);
        revision = json.document.revision;
        onSaved(json);
        setFailed(false);
        return {};
      } catch (e) {
        setError(String(e));
        setFailed(true);
        throw e;
      } finally {
        saving = false;
        setBusy(false);
      }
    }
    async function open() {
      const src = new URL(endpoint!);
      src.searchParams.set('embedder', location.origin);
      iframe.src = src.href;
      editor = await connectOpenPencil(iframe, { signal, save: ({ file }) => persist(file) });
      if (signal.aborted) {
        editor.close();
        return;
      }
      clearTimeout(timer);
      editor.on('edited', ({ edited }) => setDirty(edited));
      const bytes = Uint8Array.from(atob(initial.fileBase64), (c) => c.charCodeAt(0));
      await editor.open(new File([bytes], initial.title + '.fig'), { save: true });
      if (signal.aborted) return;
      iframe.contentWindow?.postMessage({ type: 'loom-focus', screen }, src.origin);
      setSave(() => async () => {
        setBusy(true);
        try {
          const file = await editor!.export();
          await persist(file);
          onExit();
        } catch (e) {
          setError(String(e));
          setBusy(false);
        }
      });
    }
    let disposed = false;
    void open().catch((e) => {
      if (!disposed) setError(signal.aborted ? 'OpenPencil 连接超时' : String(e));
    });
    return () => {
      disposed = true;
      clearTimeout(timer);
      controller.abort();
      editor?.close();
    };
  }, [endpoint]);
  return (
    <div className="fig-studio">
      <header>
        <button
          disabled={busy}
          onClick={() => {
            if (!(dirty || failed) || confirm('放弃未保存的修改并返回预览？')) props.onExit();
          }}
        >
          返回预览
        </button>
        <b>OpenPencil</b>
        <small>
          v{props.initial.revision}
          {dirty || failed ? ' •' : ''}
        </small>
        <div className="fs-spacer" />
        {error ? <span role="alert">{error}</span> : !save ? '正在打开 FIG…' : null}
        <button className="on" disabled={!save || busy} onClick={save}>
          {busy ? '正在保存…' : '保存并预览'}
        </button>
      </header>
      {endpoint && <iframe title="OpenPencil" ref={frame} style={{ border: 0, width: '100%', height: '100%' }} />}
    </div>
  );
}
