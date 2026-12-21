import type {
  ShareLinkCreateRequest,
  ShareLinkResolveResponse,
  ShareLinkResponse,
  ShareLinksListResponse,
} from '@open-design/contracts';
import { readApiErrorPayload } from './api-error';

const collectionPath = (projectId: string) => `/api/projects/${encodeURIComponent(projectId)}/share-links`;

export class WorkbenchShareError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
  }
}

async function read<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const error = await readApiErrorPayload(response);
    throw new WorkbenchShareError(response.status, error.message ?? `HTTP ${response.status}`, error.code);
  }
  return response.json() as Promise<T>;
}

export async function listWorkbenchShareLinks(projectId: string, signal: AbortSignal) {
  return read<ShareLinksListResponse>(await fetch(collectionPath(projectId), { signal, cache: 'no-store' }));
}

export async function createWorkbenchShareLink(projectId: string, body: ShareLinkCreateRequest) {
  return read<ShareLinkResponse>(await fetch(collectionPath(projectId), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }));
}

export async function revokeWorkbenchShareLink(projectId: string, id: string) {
  await read(await fetch(`${collectionPath(projectId)}/${encodeURIComponent(id)}`, { method: 'DELETE' }));
}

export async function resolveWorkbenchShareLink(token: string, signal: AbortSignal, page?: string, current?: ShareLinkResolveResponse) {
  const query = page === undefined ? '' : `?${new URLSearchParams({ screen: page })}`;
  const response = await fetch(`/api/share/${encodeURIComponent(token)}${query}`, {
    signal, cache: 'no-store', referrerPolicy: 'no-referrer',
    headers: current?.fig ? { 'If-None-Match': `W/"fig-${current.fig.revision}"` } : undefined,
  });
  if (response.status === 304 && current?.fig) return current;
  return read<ShareLinkResolveResponse>(response);
}
