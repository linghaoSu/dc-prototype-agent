import type {
  AutomationEvolutionProposalListResponse,
  AutomationEvolutionProposalResponse,
  CreateRoutineRequest,
  RoutineResponse,
  RoutineRunResponse,
  RoutinesResponse,
  UpdateRoutineRequest,
} from '@open-design/contracts';

const routinesPath = '/api/routines';
const proposalsPath = '/api/automation-proposals';

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, { cache: 'no-store', ...init });
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    const message = typeof data?.error === 'string' ? data.error : data?.error?.message;
    throw new Error(typeof message === 'string' ? message : `Automation request failed (${response.status})`);
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

function routinePath(id: string): string {
  return `${routinesPath}/${encodeURIComponent(id)}`;
}

export function loadWorkbenchRoutines(signal: AbortSignal): Promise<RoutinesResponse> {
  return request(routinesPath, { signal });
}

export function createWorkbenchRoutine(body: CreateRoutineRequest): Promise<RoutineResponse> {
  return request(routinesPath, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function updateWorkbenchRoutine(id: string, body: UpdateRoutineRequest): Promise<RoutineResponse> {
  return request(routinePath(id), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function runWorkbenchRoutine(id: string): Promise<RoutineRunResponse> {
  return request(`${routinePath(id)}/run`, { method: 'POST' });
}

export function deleteWorkbenchRoutine(id: string): Promise<void> {
  return request(routinePath(id), { method: 'DELETE' });
}

export function loadWorkbenchProposals(signal: AbortSignal): Promise<AutomationEvolutionProposalListResponse> {
  return request(`${proposalsPath}?status=pending-review`, { signal });
}

export function reviewWorkbenchProposal(id: string, action: 'apply' | 'reject'): Promise<AutomationEvolutionProposalResponse> {
  return request(`${proposalsPath}/${encodeURIComponent(id)}/${action}`, {
    method: 'POST',
  });
}
