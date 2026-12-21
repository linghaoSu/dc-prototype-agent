import type {
  PinReplyResponse,
  WorkbenchPinCreateRequest,
  WorkbenchPinResponse,
  WorkbenchPinsListResponse,
  WorkbenchPinUpdateRequest,
} from '@open-design/contracts';

function pinsPath(projectId: string) {
  return `/api/projects/${encodeURIComponent(projectId)}/pins`;
}

async function mutation<T>(path: string, method: 'POST' | 'PATCH', body: unknown, headers?: HeadersInit): Promise<T> {
  const response = await fetch(path, {
    method,
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data?.error?.message ?? `HTTP ${response.status}`);
  return data as T;
}

export async function loadWorkbenchPins(projectId: string, signal: AbortSignal, headers?: HeadersInit) {
  const response = await fetch(pinsPath(projectId), { cache: 'no-store', signal, headers });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return (await response.json() as WorkbenchPinsListResponse).pins;
}

export function createWorkbenchPin(projectId: string, body: WorkbenchPinCreateRequest, headers?: HeadersInit) {
  return mutation<WorkbenchPinResponse>(pinsPath(projectId), 'POST', body, headers);
}

export function patchWorkbenchPin(projectId: string, id: string, body: WorkbenchPinUpdateRequest, headers?: HeadersInit) {
  return mutation<WorkbenchPinResponse>(`${pinsPath(projectId)}/${encodeURIComponent(id)}`, 'PATCH', body, headers);
}

export function replyWorkbenchPin(projectId: string, id: string, body: string, headers?: HeadersInit) {
  return mutation<PinReplyResponse>(`${pinsPath(projectId)}/${encodeURIComponent(id)}/replies`, 'POST', { body }, headers);
}

export async function deleteWorkbenchPin(projectId: string, id: string): Promise<void> {
  const response = await fetch(`${pinsPath(projectId)}/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new Error(data?.error?.message ?? `HTTP ${response.status}`);
  }
}
