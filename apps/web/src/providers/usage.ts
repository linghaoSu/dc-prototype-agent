import { USAGE_PATH, USAGE_SUMMARY_PATH, usageWorkspaceBudgetPath, type UsageBucket, type UsageBudget, type UsageGroup, type UsagePriceQuote, type UsagePriceQuoteInput, type UsageResponse, type UsageSummaryResponse, type UsageWorkspaceBudget } from '@open-design/contracts';

export type UsageQuery = { scope: 'personal' } | { scope: 'project'; projectId: string };

export class UsageApiError extends Error {
  constructor(readonly status: number) { super('Usage request failed'); }
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { cache: 'no-store', ...init });
  if (!response.ok) throw new UsageApiError(response.status);
  return await response.json() as T;
}

export function fetchUsage(query: UsageQuery, signal?: AbortSignal): Promise<UsageResponse> {
  const params = new URLSearchParams({ scope: query.scope });
  if (query.scope === 'project') params.set('projectId', query.projectId);
  return request(`${USAGE_PATH}?${params}`, { signal });
}

export function saveUsageBudget(monthlyLimitUsd: number | null): Promise<UsageBudget> {
  return request(`${USAGE_PATH}/budget`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ monthlyLimitUsd }) });
}

/** P4 workspace daily token budget: members read it; `canEdit` says whether the caller may set it. */
export function fetchWorkspaceBudget(workspaceId: string, signal?: AbortSignal): Promise<UsageWorkspaceBudget> {
  return request(usageWorkspaceBudgetPath(workspaceId), { signal });
}

export function saveWorkspaceBudget(workspaceId: string, dailyTokenLimit: number | null): Promise<UsageWorkspaceBudget> {
  return request(usageWorkspaceBudgetPath(workspaceId), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dailyTokenLimit }) });
}

export function saveUsagePrice(input: UsagePriceQuoteInput): Promise<UsagePriceQuote> {
  return request(`${USAGE_PATH}/prices`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
}

export interface UsageSummaryRequest {
  group: UsageGroup;
  bucket: UsageBucket;
  from: string;
  scope?: 'all';
  projectId?: string;
}

/** P4 attribution: the daemon decides what the caller may read; the browser keeps no totals. */
export function fetchUsageSummary(query: UsageSummaryRequest, signal?: AbortSignal): Promise<UsageSummaryResponse> {
  const params = new URLSearchParams({ group: query.group, bucket: query.bucket, from: query.from });
  if (query.scope) params.set('scope', query.scope);
  if (query.projectId) params.set('projectId', query.projectId);
  return request(`${USAGE_SUMMARY_PATH}?${params}`, { signal });
}
