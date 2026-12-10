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

async function mutation<T>(path: string, method: 'POST' | 'PATCH', body: unknown): Promise<T> {
  const response = await fetch(path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data?.error?.message ?? `HTTP ${response.status}`);
  return data as T;
}

export async function loadWorkbenchPins(projectId: string, signal: AbortSignal) {
  const response = await fetch(pinsPath(projectId), { cache: 'no-store', signal });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return (await response.json() as WorkbenchPinsListResponse).pins;
}

export function createWorkbenchPin(projectId: string, body: WorkbenchPinCreateRequest) {
  return mutation<WorkbenchPinResponse>(pinsPath(projectId), 'POST', body);
}

export function patchWorkbenchPin(projectId: string, id: string, body: WorkbenchPinUpdateRequest) {
  return mutation<WorkbenchPinResponse>(`${pinsPath(projectId)}/${encodeURIComponent(id)}`, 'PATCH', body);
}

export function replyWorkbenchPin(projectId: string, id: string, body: string) {
  return mutation<PinReplyResponse>(`${pinsPath(projectId)}/${encodeURIComponent(id)}/replies`, 'POST', { body });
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
