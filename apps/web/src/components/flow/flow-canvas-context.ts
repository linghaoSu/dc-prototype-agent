import { createContext, useContext, useEffect, useRef, useState } from 'react';
import type { ProjectFlowNode, WorkspaceCollabContext } from '@open-design/contracts';
import { fetchProjectFlowPng, ProjectFlowRequestError } from '../../providers/project-flow';

/** Authorized PNG bytes become object URLs owned by one mounted canvas. A raw
 * image URL never reaches an <img>: every read carries the session headers. */
export class FlowImageCache {
  private urls = new Map<string, string>();
  private loading = new Map<string, Promise<string>>();
  constructor(private readonly options: { projectId: string; workspaceContext: WorkspaceCollabContext | null; isCurrent: () => boolean; onResourceFailure: (reason: unknown) => void }) {}
  peek(signature: string) { return this.urls.get(signature) ?? null; }
  load(signature: string, imageUrl: string): Promise<string> {
    const ready = this.urls.get(signature);
    if (ready) return Promise.resolve(ready);
    const existing = this.loading.get(signature);
    if (existing) return existing;
    const promise = fetchProjectFlowPng(this.options.projectId, imageUrl, { workspaceContext: this.options.workspaceContext }).then(blob => {
      // A session that lost authority or unmounted never adopts late bytes.
      if (!this.options.isCurrent()) throw new Error('Flow canvas closed.');
      const url = URL.createObjectURL(blob);
      this.urls.set(signature, url);
      return url;
    }).catch(reason => {
      if (reason instanceof ProjectFlowRequestError && [401, 403].includes(reason.status) && this.options.isCurrent()) this.options.onResourceFailure(reason);
      throw reason;
    }).finally(() => { this.loading.delete(signature); });
    this.loading.set(signature, promise);
    return promise;
  }
  /** Release images no current node shows any more. */
  retain(signatures: ReadonlySet<string>) {
    for (const [signature, url] of this.urls) if (!signatures.has(signature)) { URL.revokeObjectURL(url); this.urls.delete(signature); }
  }
  /** Releases every image. Not terminal: StrictMode remounts reuse the cache. */
  dispose() { this.retain(new Set()); }
}

export const flowImageSignature = (node: ProjectFlowNode) => `${node.capture.imageUrl ?? ''}:${node.capture.capturedDigest ?? ''}`;

export interface FlowCanvasActions {
  images: FlowImageCache;
  readonly: boolean;
  entryFile: string | null;
  /** Nodes at either end of the selected relation. */
  highlighted: ReadonlySet<string>;
  /** Thumbnails decode only at a readable zoom. */
  minimumImageZoom: number;
  open: (member: ProjectFlowNode) => void;
  toggleExpanded: (file: string) => void;
  defaultStateLabel: string;
}
export const FlowCanvasContext = createContext<FlowCanvasActions | null>(null);
export function useFlowCanvas(): FlowCanvasActions {
  const value = useContext(FlowCanvasContext);
  if (!value) throw new Error('Flow canvas nodes render only inside the Flow canvas.');
  return value;
}

/** The node's thumbnail, loaded when the node is on screen at a readable zoom. */
export function useFlowThumbnail(member: ProjectFlowNode, enabled: boolean): string | null {
  const { images } = useFlowCanvas();
  const signature = flowImageSignature(member), imageUrl = member.capture.imageUrl;
  const [url, setUrl] = useState<{ signature: string; url: string } | null>(() => {
    const ready = images.peek(signature);
    return ready ? { signature, url: ready } : null;
  });
  const active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  useEffect(() => {
    if (!enabled || !imageUrl || url?.signature === signature) return;
    void images.load(signature, imageUrl).then(next => { if (active.current) setUrl({ signature, url: next }); }).catch(() => undefined);
  }, [enabled, imageUrl, signature, images, url?.signature]);
  return url?.signature === signature ? url.url : null;
}
