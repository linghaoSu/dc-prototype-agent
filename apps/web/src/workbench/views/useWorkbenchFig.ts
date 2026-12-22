import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  FigAnchor,
  FigDiff,
  FigElement,
  FigLink,
  FigMutation,
  FigPrototype,
  FigResponse,
  FigSource,
  WorkspaceCollabContext,
} from '@open-design/contracts';
import { workspaceIdentityCacheKey, workspaceProjectHeaders } from '../../collab/workspace-identity';
import type { PrototypeScreen, RequirementItem } from '../types';
import { sectionsFromMarkdown } from '../requirement-draft';
import type { JourneyMemory } from './FigTasks';

export type FigFocus = { screen: string; node?: string };
export type FigIntent = { mode: '预览' | '设计' | '交付' | '分享' | '评论' | '关联'; focus?: FigFocus };
export type FigArrival = { target: NonNullable<FigElement['destination']>; payload?: Record<string, string> };
export type FigPane = {
  data: FigResponse;
  readonly: boolean;
  baseline?: number;
  confirmedDigest?: string;
  memory: JourneyMemory;
  intent?: FigIntent;
  selected?: FigFocus;
  onFocus: (focus: FigFocus) => void;
  onExit: () => void;
  onSaved: (next: FigResponse) => void;
  arrival?: FigArrival;
  onVisit: (req: string, screen: string, arrival: FigArrival) => void;
  onAnchor: (link: FigLink) => void;
  onClear: () => void;
  onCompare: () => void;
  anchor?: FigAnchor;
  compare: boolean;
  zh: boolean;
  diff: boolean;
  comparison: ReturnType<typeof useFigDiff>;
  stale: boolean;
  feishuDigest?: string;
  draftDigest?: string;
  loadingSource: boolean;
  hasDraft: boolean;
  refreshSource: () => void;
  onGroups?: (source:FigSource['source'])=>void;
  onDiff: () => void;
};

export const toFigUrl = (project: string, requirement: string) =>
  '/api/projects/' +
  encodeURIComponent(project) +
  '/requirements/' +
  encodeURIComponent(requirement) +
  '/fig';

export async function requestFig(
  url: string,
  headers: HeadersInit,
  mutation?: FigMutation,
  signal?: AbortSignal,
  known?: number | string,
): Promise<FigResponse | undefined> {
  const res = await fetch(url, {
    method: mutation ? 'POST' : 'GET',
    signal,
    cache: 'no-store',
    headers: {
      ...headers,
      ...(mutation ? { 'Content-Type': 'application/json' } : {}),
      ...(known ? { 'If-None-Match': 'W/"fig-' + known + '"' } : {}),
    },
    ...(mutation ? { body: JSON.stringify(mutation) } : {}),
  });
  if (res.status === 304) return;
  const value = await res.json();
  if (!res.ok) throw Error(value.error?.message || res.statusText);
  return value;
}

function useFigDiff(
  key: string,
  url: string,
  headers: HeadersInit,
  doc: FigPrototype | null | undefined,
  enabled: boolean,
) {
  const [choice, choose] = useState<{ scope: string; revision: number }>();
  const [cache, setCache] = useState<{ id: string; value?: FigDiff; error?: string }>();
  const scope = key + '#' + doc?.revision;
  const revisions = doc?.history.filter((v) => v < doc.revision) ?? [];
  const from = choice?.scope === scope ? choice.revision : revisions[0];
  const id = scope + '-' + from;
  const endpoint =
    enabled && url && doc && from ? url.split('?')[0] + '/diff?from=' + from + '&to=' + doc.revision : '';
  useEffect(() => {
    if (!endpoint) return;
    const c = new AbortController();
    void (async () => {
      try {
        const response = await fetch(endpoint, { headers, signal: c.signal, cache: 'no-store' });
        const value = await response.json();
        if (!response.ok) throw Error(value.error?.message || response.statusText);
        if (!c.signal.aborted) setCache({ id, value });
      } catch (err) {
        if (!c.signal.aborted) setCache({ id, error: String(err) });
      }
    })();
    return () => c.abort();
  }, [endpoint, id, headers]);
  const result = enabled && cache?.id === id ? cache : undefined;
  return {
    from,
    revisions,
    diff: result?.value,
    error: result?.error,
    select: (revision: number) => choose({ scope, revision }),
  };
}

export function figScreenList(doc: FigPrototype, item: RequirementItem, stale: boolean): PrototypeScreen[] {
  const title = (value: string) => ({ zh: value, en: value });
  return doc.screens.map((s) => ({
    id: s.id,
    projectId: item.projectId,
    reqId: item.id,
    name: title(s.name),
    description: title(doc.title),
    kind: 'screen',
    status: stale ? 'outdated' : 'aligned',
    dependencies: [
      {
        reqId: item.id,
        appliedVersion: null,
        sectionIds: [
          ...new Set(doc.requirement?.links.filter((l) => l.screen === s.id).map((l) => l.section) ?? []),
        ],
      },
    ],
    dataSchema: { columns: [title(''), title(''), title('')], rows: [] },
  }));
}

// Own the revision above both tabs. Simulation state is private to the
// authenticated project. Never mix a FIG revision with a document number.
export function useWorkbenchFig(input: {
  project?: string | null;
  requirement?: string;
  context?: WorkspaceCollabContext | null;
  hash?: string;
  currentBaseline?: boolean;
  verifiedSource?: FigSource | undefined;
  item: RequirementItem;
  ready: boolean;
  draft: boolean;
  screen?: string;
  diff: boolean;
}) {
  const { project, requirement, context, hash, item, ready, draft, screen } = input;
  const identity = workspaceIdentityCacheKey(context ?? null);
  const headers = useMemo(() => (context ? workspaceProjectHeaders(context) : {}), [identity]);
  const memory = useMemo<JourneyMemory>(() => new Map(), [identity, project]);
  const url =
    project && requirement && ready && (draft || hash)
      ? toFigUrl(project, requirement) + (draft ? '' : '?sourceHash=' + encodeURIComponent(hash!))
      : '';
  const key = identity + '\n' + url;
  const [transfer, setTransfer] = useState<{
    scope: string;
    requirement: string;
    screen: string;
    arrival: FigArrival;
  }>();
  const scope = JSON.stringify([project, identity]);
  const arrival =
    transfer?.scope === scope && transfer.requirement === requirement && draft && transfer.screen === screen
      ? transfer.arrival
      : undefined;
  const [current, setCurrent] = useState<{ key: string; data?: FigResponse; error?: string }>();
  const entry = current?.key === key ? current : undefined;
  const ref = useRef(current);
  const seq = useRef(0);
  const [selection, setSelection] = useState<{ key: string; focus: FigFocus }>();
  const [intent, setIntent] = useState<{ key: string; value: FigIntent }>();
  const [anchor, setAnchor] = useState<{ key: string; value: FigAnchor }>();
  const resetIntent = useCallback(() => setIntent(undefined), []);
  const update = useCallback(
    (data: FigResponse) => {
      const row = { key, data };
      ref.current = row;
      setCurrent(row);
    },
    [key],
  );
  const reload = useCallback(
    async (signal?: AbortSignal) => {
      if (!url) return;
      const ticket = ++seq.current;
      const cached = ref.current?.key === key ? ref.current.data?.document : undefined;
      const known = cached?.library ? cached.revision + '-' + cached.library.available : cached?.revision;
      try {
        const next = await requestFig(url, headers, undefined, signal, draft ? known : undefined);
        if (signal?.aborted || ticket !== seq.current) return;
        if (next) update(next);
      } catch (error) {
        if (signal?.aborted || ticket !== seq.current) return;
        const row = { key, error: String(error) };
        ref.current = row;
        setCurrent(row);
      }
    },
    [key, url, headers, draft, update],
  );
  useEffect(() => {
    const controller = new AbortController();
    setSelection(undefined);
    setAnchor(undefined);
    void reload(controller.signal);
    return () => {
      controller.abort();
      seq.current++;
    };
  }, [reload]);
  const data = entry?.data;
  const doc = data?.document;
  // A filtered GET can legitimately be empty even when an earlier version
  // already has a FIG. Only a new generation may build on that revision.
  const confirmedDigest = !draft && input.currentBaseline ? hash : undefined;
  const editable = draft || Boolean(confirmedDigest && (!doc || !data?.headRevision || data.headRevision === doc.revision));
  const selected = selection?.key === key ? selection.focus : undefined;
  const request = intent?.key === key ? intent.value : undefined;
  const focus = useCallback((value: FigFocus) => setSelection({ key, focus: value }), [key]);
  const open = useCallback(
    (mode: FigIntent['mode'], target?: FigFocus) => setIntent({ key, value: { mode, focus: target } }),
    [key],
  );
  const saved = useCallback(
    (next: FigResponse) => {
      seq.current++;
      update(next);
    },
    [update],
  );
  const save = useCallback(
    async (mutation: FigMutation, signal?: AbortSignal) => {
      if (!url || !editable) throw Error('请打开当前需求草稿或最新锁定版');
      const ticket = ++seq.current;
      const next = await requestFig(url, headers, mutation, signal);
      if (signal?.aborted || ticket !== seq.current) throw Error('本次操作已结束，请重新加载');
      if (!next?.document || next.document.revision !== mutation.expected + 1)
        throw Error('未能确认 FIG 修订版本');
      update(next);
      return next.document;
    },
    [url, headers, editable, update],
  );
  const comparison = useFigDiff(key, url, headers, doc, input.diff);
  const source = doc?.requirement;
  const [reloadCount, setReloadCount] = useState<{ key: string; attempt: number }>();
  const refreshSource = useCallback(
    () => setReloadCount((prev) => ({ key, attempt: (prev?.attempt ?? 0) + 1 })),
    [key],
  );
  const attempt = reloadCount?.key === key ? reloadCount.attempt : 0;
  const [live, setLive] = useState<{ id: string; source?: FigSource; error?: string }>();
  const hasDraft = !!item.draftSections.length;
  const verified = draft && !attempt ? input.verifiedSource : undefined;
  const readSource = Boolean(url && draft && data?.linked && !verified && ((!source && !hasDraft) || attempt));
  const sourceId = JSON.stringify([key, item.feishuDocToken, item.contentSha256, input.verifiedSource?.digest, attempt]);
  useEffect(() => {
    if (!readSource) return;
    const controller = new AbortController();
    const signal = controller.signal;
    void (async () => {
      try {
        const res = await fetch(url + '/source?source=feishu', { headers, signal, cache: 'no-store' });
        const result = await res.json();
        if (!res.ok || !result.markdown) throw Error(result.error?.message || '飞书文档读取失败');
        if (!signal.aborted) setLive({ id: sourceId, source: result });
      } catch (err) {
        if (!signal.aborted) setLive({ id: sourceId, error: String(err) });
      }
    })();
    return () => controller.abort();
  }, [readSource, url, sourceId, headers]);
  const linked = verified ? { id: sourceId, source: verified, error: undefined }
    : readSource && live?.id === sourceId ? live : undefined;
  const visible = linked?.source ?? (!hasDraft ? source : undefined);
  const digest = !draft ? hash : visible?.digest ?? item.contentSha256 ?? undefined;
  const stale = Boolean(draft && source && digest && digest !== source.digest);
  const screens = useMemo(() => (doc ? figScreenList(doc, item, stale) : []), [doc, item, stale]);
  const active = useMemo(
    () => (draft && visible ? { ...item, draftSections: sectionsFromMarkdown(visible.markdown) } : item),
    [visible, draft, item],
  );
  const selectAnchor = useCallback(
    (value?: FigAnchor) => setAnchor(value ? { key, value } : undefined),
    [key],
  );
  return {
    doc,
    editable,
    confirmedDigest,
    data,
    url,
    key,
    headers,
    memory,
    arrival,
    comparison,
    transfer: (requirement: string, screen: string, arrival: FigArrival) =>
      setTransfer({ scope, requirement, screen, arrival }),
    loading: !!url && !entry,
    error: entry?.error,
    reload,
    save,
    saved,
    active,
    screens,
    stale,
    selected,
    digest,
    hasDraft,
    refreshSource,
    loadingSource: readSource && !linked,
    resetSource: () => setReloadCount({ key, attempt: 0 }),
    draftDigest: item.contentSha256 ?? undefined,
    sourceError: linked?.error,
    live: linked?.source,
    visible,
    screen: selected?.screen || screen || doc?.screens[0]?.id,
    anchor: anchor?.key === key ? anchor.value : undefined,
    selectAnchor,
    request,
    open,
    resetIntent,
    focus,
  };
}
