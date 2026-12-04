import type {
  WorkbenchMemoryCreateRequest,
  WorkbenchMemoryListResponse,
  WorkbenchMemoryResponse,
} from '@open-design/contracts';

const memoriesPath = (projectId: string) => `/api/projects/${encodeURIComponent(projectId)}/workbench-memories`;

async function read<T>(response: Response): Promise<T> {
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error?.message ?? `HTTP ${response.status}`);
  return data as T;
}

export async function loadWorkbenchMemories(projectId: string, signal: AbortSignal) {
  return read<WorkbenchMemoryListResponse>(await fetch(memoriesPath(projectId), { signal, cache: 'no-store' }));
}

export async function createWorkbenchMemory(projectId: string, input: WorkbenchMemoryCreateRequest) {
  return read<WorkbenchMemoryResponse>(await fetch(memoriesPath(projectId), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  }));
}

export async function deleteWorkbenchMemory(projectId: string, id: string) {
  await read(await fetch(`${memoriesPath(projectId)}/${encodeURIComponent(id)}`, { method: 'DELETE' }));
}
