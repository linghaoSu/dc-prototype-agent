import { useEffect, useState, useRef } from 'react';
import { createPortal } from 'react-dom';
import type { FigPrototype, FigResponse, FigMutation } from '@open-design/contracts';
import type { useWorkbenchPinGeometry } from '../use-workbench-pin-geometry';
import { NativeEditor } from '../views/NativeEditor';
import '../views/fig-studio.css';

export type PageDesignOptions = { requirement: string; headers: HeadersInit; editing: boolean; close: () => void };
type Props = {
  options: PageDesignOptions;
  file: string;
  projectId: string;
  geometry: ReturnType<typeof useWorkbenchPinGeometry>;
};

export function PageDesign({ options, file, projectId, geometry }: Props) {
  const url =
    '/api/projects/' +
    encodeURIComponent(projectId) +
    '/requirements/' +
    encodeURIComponent(options.requirement) +
    '/fig?screen=' +
    encodeURIComponent(file);
  const [doc, setDoc] = useState<FigPrototype>();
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
      return (json as FigResponse).document;
    }
    async function run() {
      if (editing && !process.env.NEXT_PUBLIC_OPENPENCIL_URL) throw Error('未配置自托管 OpenPencil');
      let version = await request();
      if (editing) {
        const snapshot = await capture();
        if (snapshot.file !== file.split('/').pop()) throw Error('预览已跳转，请在工作台选中当前页面后再设计');
        if (!version) version = await request({ action: 'capture', expected: 0, screen: snapshot.screen });
        if (version && !signal.aborted) setDoc(version);
      } else if (version && !signal.aborted) project(version.previewChanges ?? []);
    }
    void run().catch((e) => {
      if (!signal.aborted && editing) setError(String(e));
    });
    return () => controller.abort();
  }, [ready, connection, editing, url, file, capture, project]);
  if (!editing) return null;
  return createPortal(
    doc ? (
      <NativeEditor
        url={url}
        headers={options.headers}
        initial={doc}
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
