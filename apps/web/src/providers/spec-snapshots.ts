// Spec-document snapshot providers — `/api/projects/:id/spec-snapshots*`.
// Same headers every other project read carries; status is never cached so a
// just-synced document never shows yesterday's stale badges.

import type {
  SpecSnapshotStatusResponse,
  SpecSnapshotSyncRequest,
  SpecSnapshotSyncResponse,
  WorkspaceCollabContext,
} from '@open-design/contracts';

import { workspaceProjectHeaders } from '../state/projects';
import { readApiErrorBody } from './registry';

export class SpecSnapshotRequestError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  constructor(status: number, code: string | undefined, message: string) {
    super(message);
    this.name = 'SpecSnapshotRequestError';
    this.status = status;
    this.code = code;
  }
}

function headersFor(workspaceContext?: WorkspaceCollabContext | null, extra: Record<string, string> = {}): Record<string, string> {
  const base: Record<string, string> = {};
  if (workspaceContext) {
    new Headers(workspaceProjectHeaders(workspaceContext)).forEach((value, key) => { base[key] = value; });
  }
  return { ...base, ...extra };
}

async function requestJson<T>(url: string, init: RequestInit): Promise<T> {
  const resp = await fetch(url, init);
  if (!resp.ok) {
    const body = await readApiErrorBody(resp);
    throw new SpecSnapshotRequestError(resp.status, body.code, body.message ?? `HTTP ${resp.status}`);
  }
  return (await resp.json()) as T;
}

export function fetchSpecSnapshotStatus(
  projectId: string,
  doc: string,
  options: { signal?: AbortSignal; workspaceContext?: WorkspaceCollabContext | null } = {},
): Promise<SpecSnapshotStatusResponse> {
  return requestJson(
    `/api/projects/${encodeURIComponent(projectId)}/spec-snapshots?doc=${encodeURIComponent(doc)}`,
    { cache: 'no-store', headers: headersFor(options.workspaceContext), ...(options.signal ? { signal: options.signal } : {}) },
  );
}

export function syncSpecSnapshots(
  projectId: string,
  request: SpecSnapshotSyncRequest,
  workspaceContext?: WorkspaceCollabContext | null,
): Promise<SpecSnapshotSyncResponse> {
  return requestJson(`/api/projects/${encodeURIComponent(projectId)}/spec-snapshots/sync`, {
    method: 'POST',
    headers: headersFor(workspaceContext, { 'Content-Type': 'application/json' }),
    body: JSON.stringify(request),
  });
}
