import type {
  VariantAxesResponse,
  VariantCheckRequest,
  VariantDomOp,
  VariantExpandRequest,
  VariantExpandResponse,
  VariantPlanRequest,
  VariantPlanResponse,
  VariantsIndexResponse,
  WorkspaceCollabContext,
} from '@open-design/contracts';
import type { DesignConformanceReport } from '@open-design/contracts';
import { workspaceProjectHeaders, workspaceResourceUrl } from '../collab/workspace-identity';

/** H5 variant expansion — the same `/variants*` routes `od page expand|variants` call. */

function encodeFilePath(file: string): string {
  return file.replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/');
}

function variantsUrl(projectId: string, file: string, tail: string, workspaceContext?: WorkspaceCollabContext | null): string {
  return workspaceResourceUrl(`/api/projects/${encodeURIComponent(projectId)}/files/${encodeFilePath(file)}/variants${tail}`, workspaceContext ?? null);
}

function headersFor(workspaceContext?: WorkspaceCollabContext | null, json = false): HeadersInit {
  return { accept: 'application/json', ...(json ? { 'content-type': 'application/json' } : {}), ...(workspaceContext ? workspaceProjectHeaders(workspaceContext) : {}) };
}

export async function fetchVariantAxes(projectId: string, file: string, workspaceContext?: WorkspaceCollabContext | null, signal?: AbortSignal): Promise<VariantAxesResponse | null> {
  try {
    const resp = await fetch(variantsUrl(projectId, file, '/axes', workspaceContext), { headers: headersFor(workspaceContext), ...(signal ? { signal } : {}) });
    if (!resp.ok) return null;
    return (await resp.json()) as VariantAxesResponse;
  } catch {
    return null;
  }
}

export async function fetchVariantPlan(projectId: string, file: string, request: VariantPlanRequest, workspaceContext?: WorkspaceCollabContext | null, signal?: AbortSignal): Promise<VariantPlanResponse | null> {
  try {
    const resp = await fetch(variantsUrl(projectId, file, '/plan', workspaceContext), { method: 'POST', headers: headersFor(workspaceContext, true), body: JSON.stringify(request), ...(signal ? { signal } : {}) });
    if (!resp.ok) return null;
    return (await resp.json()) as VariantPlanResponse;
  } catch {
    return null;
  }
}

export interface VariantCheckResult { state: string; report: DesignConformanceReport | null; reason?: string }

export async function checkVariant(projectId: string, file: string, request: VariantCheckRequest, workspaceContext?: WorkspaceCollabContext | null, signal?: AbortSignal): Promise<VariantCheckResult | null> {
  try {
    const resp = await fetch(variantsUrl(projectId, file, '/check', workspaceContext), { method: 'POST', headers: headersFor(workspaceContext, true), body: JSON.stringify(request), ...(signal ? { signal } : {}) });
    if (!resp.ok) return null;
    return (await resp.json()) as VariantCheckResult;
  } catch {
    return null;
  }
}

export async function fetchVariantsIndex(projectId: string, file: string, workspaceContext?: WorkspaceCollabContext | null, signal?: AbortSignal): Promise<VariantsIndexResponse | null> {
  try {
    const resp = await fetch(variantsUrl(projectId, file, '', workspaceContext), { headers: headersFor(workspaceContext), ...(signal ? { signal } : {}) });
    if (!resp.ok) return null;
    return (await resp.json()) as VariantsIndexResponse;
  } catch {
    return null;
  }
}

export type PromoteVariantsOutcome =
  | { ok: true; states: Array<{ state: string }> }
  | { ok: false; code: 'imported-folder' | 'busy' | 'failed' };

export async function promoteVariants(
  projectId: string,
  file: string,
  states: Array<{ state: string; label?: string; axes?: Record<string, string>; ops: VariantDomOp[] }>,
  workspaceContext?: WorkspaceCollabContext | null,
): Promise<PromoteVariantsOutcome> {
  try {
    const resp = await fetch(variantsUrl(projectId, file, '/promote', workspaceContext), { method: 'POST', headers: headersFor(workspaceContext, true), body: JSON.stringify({ states }) });
    if (resp.status === 409) {
      const body = (await resp.json().catch(() => ({}))) as { error?: { message?: string } };
      return { ok: false, code: /imported folder/i.test(body.error?.message ?? '') ? 'imported-folder' : 'busy' };
    }
    if (!resp.ok) return { ok: false, code: 'failed' };
    const body = (await resp.json()) as { states: Array<{ state: string }> };
    return { ok: true, states: body.states };
  } catch {
    return { ok: false, code: 'failed' };
  }
}

export type ExpandVariantsOutcome =
  | { ok: true; runId: string; conversationId: string }
  | { ok: false; code: 'imported-folder' | 'present' | 'busy' | 'failed' };

/** Start the agent run that builds states the page cannot show (`POST …/variants/expand`). */
export async function expandVariants(
  projectId: string,
  file: string,
  request: VariantExpandRequest,
  workspaceContext?: WorkspaceCollabContext | null,
): Promise<ExpandVariantsOutcome> {
  try {
    const resp = await fetch(variantsUrl(projectId, file, '/expand', workspaceContext), { method: 'POST', headers: headersFor(workspaceContext, true), body: JSON.stringify(request) });
    if (resp.status === 409) {
      const body = (await resp.json().catch(() => ({}))) as { error?: { code?: string } };
      return { ok: false, code: body.error?.code === 'VARIANT_MODE_UNSUPPORTED' ? 'imported-folder' : body.error?.code === 'VARIANT_STATES_PRESENT' ? 'present' : 'busy' };
    }
    if (!resp.ok) return { ok: false, code: 'failed' };
    const body = (await resp.json()) as VariantExpandResponse;
    return { ok: true, runId: body.runId, conversationId: body.conversationId };
  } catch {
    return { ok: false, code: 'failed' };
  }
}

export type AttachVariantSnapshotsOutcome =
  | { ok: true; attached: Array<{ stateId: string; pageState: string; snapshotId: string }> }
  | { ok: false; code: 'not-addressable' | 'no-spec' | 'failed' };

/** "Screenshot into the requirement spec": attach page states to their spec states (`POST …/variants/snapshots`). */
export async function attachVariantSnapshots(
  projectId: string,
  file: string,
  states: Array<{ state: string; specStateId?: string }>,
  viewport: { width: number; height: number } | null,
  workspaceContext?: WorkspaceCollabContext | null,
): Promise<AttachVariantSnapshotsOutcome> {
  try {
    const resp = await fetch(variantsUrl(projectId, file, '/snapshots', workspaceContext), { method: 'POST', headers: headersFor(workspaceContext, true), body: JSON.stringify({ states, ...(viewport ? { viewport } : {}) }) });
    if (resp.status === 409) return { ok: false, code: 'not-addressable' };
    if (resp.status === 404 || resp.status === 503) return { ok: false, code: 'no-spec' };
    if (!resp.ok) return { ok: false, code: 'failed' };
    const body = (await resp.json()) as { attached: Array<{ stateId: string; pageState: string; snapshotId: string }> };
    return { ok: true, attached: body.attached };
  } catch {
    return { ok: false, code: 'failed' };
  }
}
