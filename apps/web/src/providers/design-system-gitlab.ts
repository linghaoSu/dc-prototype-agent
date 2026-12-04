// F14h web providers — fetchers for `/api/design-systems/:id/{publish,publish/finish,versions,dependents,upgrades}`
// and `/api/design-systems/updates`. Same error shape as the project GitLab
// provider; `cache: 'no-store'` on reads so a just-published version is never
// served stale.

import type {
  DesignSystemCatalogueRefreshResponse,
  DesignSystemConnectRequest,
  DesignSystemDependentsResponse,
  DesignSystemGitLabConnectRequest,
  DesignSystemGitLabCopyRequest,
  DesignSystemGitLabMutationResponse,
  DesignSystemGitLabTransferRequest,
  DesignSystemPublishFinishRequest,
  DesignSystemPublishRequest,
  DesignSystemPublishResult,
  DesignSystemRepairCheckResponse,
  DesignSystemRepairResponse,
  DesignSystemUpdatesResponse,
  DesignSystemUpgradesRequest,
  DesignSystemUpgradesResponse,
  DesignSystemVersionsResponse,
  GitLabVisibility,
  WorkspaceCollabContext,
} from '@open-design/contracts';

import { workspaceProjectHeaders } from '../state/projects';
import { ProjectGitLabRequestError } from './project-gitlab';
import { readApiErrorPayload } from './api-error';

function headersFor(workspaceContext?: WorkspaceCollabContext | null, extra: Record<string, string> = {}): Record<string, string> {
  const base: Record<string, string> = {};
  if (workspaceContext) {
    const init = workspaceProjectHeaders(workspaceContext);
    new Headers(init).forEach((value, key) => { base[key] = value; });
  }
  return { ...base, ...extra };
}

async function requestJson<T>(url: string, init: RequestInit): Promise<T> {
  const resp = await fetch(url, init);
  if (!resp.ok) {
    const body = await readApiErrorPayload(resp);
    throw new ProjectGitLabRequestError(resp.status, body.code, body.message ?? `HTTP ${resp.status}`, body.details);
  }
  return (await resp.json()) as T;
}

const base = (designSystemId: string) => `/api/design-systems/${encodeURIComponent(designSystemId)}`;

export function proposeDesignSystemVersion(designSystemId: string, body: DesignSystemPublishRequest, workspaceContext?: WorkspaceCollabContext | null): Promise<DesignSystemPublishResult> {
  return requestJson(`${base(designSystemId)}/publish`, { method: 'POST', headers: headersFor(workspaceContext, { 'content-type': 'application/json' }), body: JSON.stringify(body) });
}

export function finishDesignSystemPublishing(designSystemId: string, body: DesignSystemPublishFinishRequest, workspaceContext?: WorkspaceCollabContext | null): Promise<{ version: string; adopted: boolean }> {
  return requestJson(`${base(designSystemId)}/publish/finish`, { method: 'POST', headers: headersFor(workspaceContext, { 'content-type': 'application/json' }), body: JSON.stringify(body) });
}

/** F16 — every version tag the daemon has seen, with its state (`current` / `retracted` / `invalid`). */
export function fetchDesignSystemVersions(designSystemId: string, workspaceContext?: WorkspaceCollabContext | null): Promise<DesignSystemVersionsResponse> {
  return requestJson(`${base(designSystemId)}/versions`, { headers: headersFor(workspaceContext), cache: 'no-store' });
}

export function fetchDesignSystemDependents(designSystemId: string, opts: { refresh?: boolean } = {}, workspaceContext?: WorkspaceCollabContext | null): Promise<DesignSystemDependentsResponse> {
  return requestJson(`${base(designSystemId)}/dependents${opts.refresh ? '?refresh=1' : ''}`, { headers: headersFor(workspaceContext), cache: 'no-store' });
}

export function runDesignSystemUpgrades(designSystemId: string, body: DesignSystemUpgradesRequest, workspaceContext?: WorkspaceCollabContext | null): Promise<DesignSystemUpgradesResponse> {
  return requestJson(`${base(designSystemId)}/upgrades`, { method: 'POST', headers: headersFor(workspaceContext, { 'content-type': 'application/json' }), body: JSON.stringify(body) });
}

export function connectDesignSystemTeamVersion(designSystemId: string, body: DesignSystemConnectRequest, workspaceContext?: WorkspaceCollabContext | null): Promise<{ revision: number }> {
  return requestJson(`${base(designSystemId)}/connect`, { method: 'POST', headers: headersFor(workspaceContext, { 'content-type': 'application/json' }), body: JSON.stringify(body) });
}

export function fetchDesignSystemUpdates(workspaceContext?: WorkspaceCollabContext | null): Promise<DesignSystemUpdatesResponse> {
  return requestJson('/api/design-systems/updates', { headers: headersFor(workspaceContext), cache: 'no-store' });
}

export function connectDesignSystemGitLab(designSystemId: string, body: DesignSystemGitLabConnectRequest, workspaceContext?: WorkspaceCollabContext | null): Promise<DesignSystemGitLabMutationResponse> {
  return requestJson(`${base(designSystemId)}/gitlab`, { method: 'POST', headers: headersFor(workspaceContext, { 'content-type': 'application/json' }), body: JSON.stringify(body) });
}

/**
 * Reads GitLab-owned fields (including visibility) through an immutable
 * project-id lookup. The daemon keeps Workspace/Group ownership local and
 * rejects a moved or otherwise stale namespace instead of returning cached
 * provider state.
 */
export function fetchDesignSystemGitLab(designSystemId: string, workspaceContext?: WorkspaceCollabContext | null): Promise<DesignSystemGitLabMutationResponse> {
  return requestJson(`${base(designSystemId)}/gitlab`, { method: 'GET', headers: headersFor(workspaceContext), cache: 'no-store' });
}

/** F16b — write the design system's repository visibility with the requester's own GitLab token (`od ds visibility`). */
export function updateDesignSystemGitLabVisibility(designSystemId: string, visibility: GitLabVisibility, workspaceContext?: WorkspaceCollabContext | null): Promise<DesignSystemGitLabMutationResponse> {
  return requestJson(`${base(designSystemId)}/gitlab/visibility`, { method: 'PUT', headers: headersFor(workspaceContext, { 'content-type': 'application/json' }), body: JSON.stringify({ visibility }) });
}

export function retryDesignSystemGitLabScaffold(designSystemId: string, workspaceContext?: WorkspaceCollabContext | null): Promise<DesignSystemGitLabMutationResponse> {
  return requestJson(`${base(designSystemId)}/gitlab/scaffold/retry`, { method: 'POST', headers: headersFor(workspaceContext) });
}

export function transferDesignSystemGitLab(designSystemId: string, body: DesignSystemGitLabTransferRequest, workspaceContext?: WorkspaceCollabContext | null): Promise<DesignSystemGitLabMutationResponse> {
  return requestJson(`${base(designSystemId)}/gitlab/transfer`, { method: 'POST', headers: headersFor(workspaceContext, { 'content-type': 'application/json' }), body: JSON.stringify(body) });
}

export function copyDesignSystemGitLab(designSystemId: string, body: DesignSystemGitLabCopyRequest, workspaceContext?: WorkspaceCollabContext | null): Promise<DesignSystemGitLabMutationResponse> {
  return requestJson(`${base(designSystemId)}/gitlab/copy`, { method: 'POST', headers: headersFor(workspaceContext, { 'content-type': 'application/json' }), body: JSON.stringify(body) });
}

/** "Refresh from team" — the daemon fetches the requester's copy and realigns the catalogue (`od ds refresh`). */
/** #65: damaged binary files of the team version, with `canRepair` for the requester. */
export function checkDesignSystemRepair(designSystemId: string, workspaceContext?: WorkspaceCollabContext | null): Promise<DesignSystemRepairCheckResponse> {
  return requestJson(`${base(designSystemId)}/repair`, { headers: headersFor(workspaceContext), cache: 'no-store' });
}

/** #65: write the originals back and publish them to the team version (Maintainer). */
export function repairDesignSystem(designSystemId: string, workspaceContext?: WorkspaceCollabContext | null): Promise<DesignSystemRepairResponse> {
  return requestJson(`${base(designSystemId)}/repair`, { method: 'POST', headers: headersFor(workspaceContext, { 'content-type': 'application/json' }), body: '{}' });
}

export function refreshDesignSystemCatalogue(designSystemId: string, workspaceContext?: WorkspaceCollabContext | null): Promise<DesignSystemCatalogueRefreshResponse> {
  return requestJson(`${base(designSystemId)}/gitlab/catalogue/refresh`, { method: 'POST', headers: headersFor(workspaceContext) });
}
