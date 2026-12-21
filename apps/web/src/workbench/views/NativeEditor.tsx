import {FigComponents,type ComponentOperation} from './FigComponents';
import { useEffect, useRef, useState } from 'react';
import { connectOpenPencil } from '@open-pencil/embed';
import type { FigMutation, FigPrototype, FigResponse } from '@open-design/contracts';

type Props = {
  url: string;
  headers: HeadersInit;
  editorUrl?: string | null | undefined;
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
  const [cycle, reopen] = useState(0);
  const [layer,select] = useState<string>();
  const nodes = [...props.initial.screens, ...(props.initial.states ?? [])].flatMap(s=>s.elements);
  const selected = layer && nodes.find(n=>n.id===layer && n.component && n.hints?.nativeSymbol===true);
  const manage=useRef<(id:string,op:ComponentOperation,saveFirst:boolean)=>Promise<void>>();
  const [save, setSave] = useState<() => Promise<void>>();
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState<File>();
  const [failed, setFailed] = useState(false);
  const endpoint = props.editorUrl === undefined ? process.env.NEXT_PUBLIC_OPENPENCIL_URL : props.editorUrl;
  useEffect(() => {
    if (!dirty && !busy && !failed) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty, busy, failed]);
  useEffect(() => {
    if (!endpoint) {
      setError(endpoint === null ? 'OpenPencil 地址无效，请检查部署中的 OD_OPENPENCIL_URL。'
        : '未配置自托管 OpenPencil，请在部署中设置 OD_OPENPENCIL_URL。');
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
        const mutation: FigMutation = {
          action: 'native',
          expected: revision,
          fileBase64: await base64(file),
        };
        const res = await fetch(url, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify(mutation),
          signal,
        });
        const json = await res.json();
        if (res.status === 409) {
          setConflict(file);
          throw Error('已有新版本。当前修改未覆盖他人的设计，请下载本次保存的副本后再打开最新版。');
        }
        if (!res.ok) throw Error(json.error?.message || res.statusText);
        setConflict(undefined);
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
    function selection(event: MessageEvent) {
      if(event.source!==iframe.contentWindow||event.origin!==new URL(endpoint!).origin||event.data?.type!=='loom-selection')return;
      select(typeof event.data.layer==='string'?event.data.layer:undefined);
    }
    window.addEventListener('message',selection);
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
      manage.current=async (id,op,saveFirst)=>{
        if(saving)return;
        const owner=[...initial.screens, ...(initial.states ?? [])].find(s=>s.elements.some(e=>e.id===id&&e.hints?.nativeSymbol===true));
        if(!owner)return;
        setBusy(true);
        setError('');
        try{
          if(saveFirst)await persist(await editor!.export());
          setBusy(true);
          const mutation:FigMutation={action:'component',id,...op,expected:revision};
          const response=await fetch(url,{method:'POST',headers:{...headers,'content-type':'application/json'},body:JSON.stringify(mutation),signal});
          const json=await response.json();
          if(!response.ok)throw Error(json.error?.message||response.statusText);
          if(signal.aborted)return;
          onSaved(json);
          session.current={...session.current,initial:json.document,screen:owner.id};
          setDirty(false);select(undefined);setSave(undefined);
          reopen(value=>value+1);
        }catch(e){if(!signal.aborted)setError(String(e));}
        finally{setBusy(false);}
      };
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
      window.removeEventListener('message',selection);
      manage.current=undefined;
      controller.abort();
      editor?.close();
    };
  }, [endpoint,cycle]);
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
        <small className="fs-library-hint">组件库 · 左侧 Pages → DCE6</small>
        {selected && <FigComponents key={selected.id+'/'+props.initial.revision} node={selected} nodes={nodes}
          busy={busy||!save||failed} save={op=>void manage.current?.(selected.id,op,dirty)} />}
        <small>
          v{props.initial.revision}
          {dirty || failed ? ' •' : ''}
        </small>
        <div className="fs-spacer" />
        {error ? <span role="alert">{error}</span> : !save ? '正在打开 FIG…' : null}
        {conflict && (
          <button
            onClick={() => {
              const url = URL.createObjectURL(conflict);
              const link = document.createElement('a');
              link.href = url;
              link.download = props.initial.title + '-v' + props.initial.revision + '-本地副本.fig';
              link.click();
              setTimeout(() => URL.revokeObjectURL(url), 30000);
            }}
          >
            下载冲突副本
          </button>
        )}
        <button className="on" disabled={!save || busy} onClick={save}>
          {busy ? '正在保存…' : '保存并预览'}
        </button>
      </header>
      {endpoint && (
        <iframe key={cycle} title="OpenPencil" ref={frame} style={{pointerEvents:busy?'none':'auto', border: 0, width: '100%', height: '100%' }} />
      )}
    </div>
  );
}
