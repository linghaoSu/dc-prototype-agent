import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { OutlineOp, ProjectFile, ProjectOutlineResponse, WorkspaceCollabContext } from '@open-design/contracts';
import { workspaceProjectHeaders, workspaceResourceUrl } from '../collab/workspace-identity';

/**
 * Project outline — the same `GET|POST /api/projects/:id/outline` routes
 * `od project outline …` uses, so the Design Files outline, the 文档 / 交互
 * mode lists and the CLI agree on what each file is for and what is archived.
 */

export class OutlineRequestError extends Error {
  constructor(readonly code: string, message: string, readonly status: number) {
    super(message);
  }
}

function headersFor(workspaceContext: WorkspaceCollabContext | null | undefined, json = false): Headers {
  const headers = new Headers(workspaceContext ? workspaceProjectHeaders(workspaceContext) : undefined);
  headers.set('accept', 'application/json');
  if (json) headers.set('content-type', 'application/json');
  return headers;
}

const url = (projectId: string) => `/api/projects/${encodeURIComponent(projectId)}/outline`;

/** Throws on a failed read (the view tells a failure from read-only access). */
export async function fetchProjectOutline(projectId: string, workspaceContext?: WorkspaceCollabContext | null, signal?: AbortSignal): Promise<ProjectOutlineResponse> {
  const resp = await fetch(workspaceResourceUrl(url(projectId), workspaceContext ?? null), { headers: headersFor(workspaceContext), ...(signal ? { signal } : {}) });
  const body = (await resp.json().catch(() => null)) as (Partial<ProjectOutlineResponse> & { error?: { code?: string; message?: string } }) | null;
  if (!resp.ok) throw new OutlineRequestError(body?.error?.code ?? `HTTP_${resp.status}`, body?.error?.message ?? `HTTP ${resp.status}`, resp.status);
  // Anything that is not an outline (an older daemon, a proxy page) is a failed read.
  if (!body || !Array.isArray(body.items) || !Array.isArray(body.sections)) throw new OutlineRequestError('OUTLINE_UNREADABLE', 'not an outline response', resp.status);
  return body as ProjectOutlineResponse;
}

export async function applyProjectOutlineOps(projectId: string, ops: OutlineOp[], workspaceContext?: WorkspaceCollabContext | null): Promise<ProjectOutlineResponse> {
  const resp = await fetch(workspaceResourceUrl(url(projectId), workspaceContext ?? null), {
    method: 'POST',
    headers: headersFor(workspaceContext, true),
    body: JSON.stringify({ ops }),
  });
  const body = (await resp.json().catch(() => null)) as (ProjectOutlineResponse & { error?: { code?: string; message?: string } }) | null;
  if (!resp.ok) throw new OutlineRequestError(body?.error?.code ?? `HTTP_${resp.status}`, body?.error?.message ?? `HTTP ${resp.status}`, resp.status);
  return body as ProjectOutlineResponse;
}

export type ProjectOutlineStatus = 'loading' | 'ready' | 'error';

export interface ProjectOutlineState {
  outline: ProjectOutlineResponse | null;
  status: ProjectOutlineStatus;
  /** Archived paths (empty until the first read). */
  archived: ReadonlySet<string>;
  apply: (ops: OutlineOp[]) => Promise<ProjectOutlineResponse>;
  retry: () => void;
  error: string | null;
}

const EMPTY: ReadonlySet<string> = new Set();
/** Bursts of listing changes (an agent writing many files) coalesce into one read. */
export const OUTLINE_REFRESH_DEBOUNCE_MS = 600;

/**
 * What the outline depends on in a listing: which files exist, their kind and
 * page ↔ document link, and when the requirements files changed. A listing
 * refresh that leaves this unchanged (a page's content saved again) does not
 * read the outline again.
 */
export function outlineListingSignature(files: readonly ProjectFile[]): string {
  const parts: string[] = [];
  for (const f of files) {
    if (f.type === 'dir') continue;
    const designedFrom = f.artifactManifest?.metadata?.designedFrom;
    const variantOf = f.artifactManifest?.metadata?.variantOf as { file?: unknown } | undefined;
    const requirements = f.name.startsWith('docs/requirements') ? `@${f.mtime}` : '';
    parts.push(`${f.name}|${f.kind}${requirements}|${designedFrom ? JSON.stringify(designedFrom) : ''}|${variantOf ? String(variantOf.file) : ''}`);
  }
  return parts.sort().join('\n');
}

/**
 * One outline read per project and per change of what the outline depends on
 * (`signature`), debounced; ops answer with the new outline, which replaces
 * the read at once. `enabled: false` reads nothing.
 */
export function useProjectOutline(projectId: string, workspaceContext: WorkspaceCollabContext | null | undefined, signature: string, enabled = true): ProjectOutlineState {
  const [outline, setOutline] = useState<ProjectOutlineResponse | null>(null);
  const [status, setStatus] = useState<ProjectOutlineStatus>('loading');
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const generation = useRef(0);
  const lastProject = useRef(projectId);
  useEffect(() => {
    if (!enabled) { setOutline(null); setStatus('loading'); return; }
    const projectChanged = lastProject.current !== projectId;
    lastProject.current = projectId;
    if (projectChanged) { setOutline(null); setStatus('loading'); }
    const controller = new AbortController();
    const mine = ++generation.current;
    const timer = setTimeout(() => {
      fetchProjectOutline(projectId, workspaceContext, controller.signal).then((next) => {
        if (mine !== generation.current) return;
        setOutline(next);
        setStatus('ready');
        setError(null);
      }, (err: unknown) => {
        if (mine !== generation.current || controller.signal.aborted) return;
        setStatus('error');
        setError(err instanceof Error ? err.message : String(err));
      });
    }, outline === null && !projectChanged ? 0 : OUTLINE_REFRESH_DEBOUNCE_MS);
    return () => { clearTimeout(timer); controller.abort(); };
    // `outline` only decides the first read's delay; it must not trigger reads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, workspaceContext, signature, enabled, attempt]);
  const apply = useCallback(async (ops: OutlineOp[]) => {
    const mine = ++generation.current;
    const next = await applyProjectOutlineOps(projectId, ops, workspaceContext);
    if (mine === generation.current) { setOutline(next); setStatus('ready'); setError(null); }
    return next;
  }, [projectId, workspaceContext]);
  const retry = useCallback(() => { setStatus('loading'); setAttempt((n) => n + 1); }, []);
  const archived = useMemo(() => (outline ? new Set(outline.items.filter((i) => i.archived).map((i) => i.path)) : EMPTY), [outline]);
  return useMemo(() => ({ outline, status, archived, apply, retry, error }), [outline, status, archived, apply, retry, error]);
}
